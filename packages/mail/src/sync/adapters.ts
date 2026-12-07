// SPDX-License-Identifier: AGPL-3.0-only

// Builds provider adapters for mailboxes and wraps every call: the mailbox's token bucket
// first (writes and user-facing fetches in its priority lane), then the call, with one forced
// token refresh when the provider rejects the access token (single-flight per mailbox, shared
// by sync and write-back). Credentials come from the CredentialProvider and stay in memory.
import type { Executor } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { eq } from 'drizzle-orm';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  COMPOSE_METHODS,
  ProviderError,
  type ComposeMethod,
  type ContactPhotoBytes,
  type ContactPhotoPage,
  type ContactPhotoRef,
  type CredentialSource,
  type MailAdapter,
  type OutgoingMessage,
  type ProviderAttachment,
  type ProviderRefusal,
  type WriteCost,
  type WriteOp,
  writeCost,
  writeStateCost,
} from '@cophrase/mail-providers';
import {
  CALENDAR_ADAPTER_METHODS,
  type CalendarAdapter,
  type CalendarAdapterMethod,
} from '@cophrase/mail-providers/calendar';
import { GRAPH_GATE_OPTIONS, RequestGate } from '@cophrase/mail-providers';
import { createGmailAdapter, type GmailAdapterOptions } from '@cophrase/mail-providers/gmail';
import { createGraphAdapter, type GraphAdapterOptions } from '@cophrase/mail-providers/graph';
import {
  createImapAdapter,
  type ImapAdapterOptions,
  type SmtpCredentials,
} from '@cophrase/mail-providers/imap';
import type { CredentialInvalidReason, CredentialProvider } from '../credentials.ts';
import type { MailboxRow } from '../mappers.ts';
import { mailboxes } from '../schema.ts';
import { isPerMinuteQuota } from './quota-window.ts';
import type { BucketLane, TokenBucket, TokenBucketOptions } from './token-bucket.ts';

export interface AdapterSettings {
  /** Injected for tests (fake servers); defaults to global fetch. */
  fetch?: typeof globalThis.fetch;
  gmail?: GmailAdapterOptions;
  graph?: GraphAdapterOptions;
  /** IMAP options, including the host policy (`allowPrivate: false` refuses internal addresses). */
  imap?: ImapAdapterOptions;
}

export type CreateAdapter = (
  mailbox: MailboxRow,
  context: {
    credentials: CredentialSource;
    fetch?: typeof globalThis.fetch;
    /** The OAuth grant's scope: adapters report `capabilities.write` from it. */
    scopes?: string | null;
    /** A read was throttled (even if retried inside the call): slow background pacing. */
    onRateLimited?: () => void;
    /**
     * Takes bucket tokens before each read request. When given (Gmail), reads are paced per
     * request and the instrumented calls do not charge them again.
     */
    beforeRequest?: (units: number) => Promise<void>;
    /** Gmail: every write, draft and send request with its quota units (the quota ledger). */
    onRequest?: (units: number) => void;
    /** Gmail: every rate refusal, with what the provider said. */
    onRefusal?: (refusal: ProviderRefusal) => void;
    /** IMAP: the current SMTP login (read at every send), null when SMTP is not set up. */
    smtp?: () => Promise<SmtpCredentials | null>;
    /**
     * The mailbox's request gate (`SyncEngine.requestGate(mailbox, 'mail')`), shared with its
     * calendar adapter on Graph. Kept across adapter rebuilds.
     */
    gate?: RequestGate;
  },
) => MailAdapter;

export function defaultCreateAdapter(settings: AdapterSettings): CreateAdapter {
  return (mailbox, context) => {
    const base = {
      credentials: context.credentials,
      ...(context.fetch ? { fetch: context.fetch } : {}),
    };
    switch (mailbox.provider) {
      case 'gmail':
        return createGmailAdapter(base, {
          ...settings.gmail,
          scopes: context.scopes ?? null,
          ...(context.onRateLimited ? { onRateLimited: context.onRateLimited } : {}),
          ...(context.beforeRequest ? { beforeRequest: context.beforeRequest } : {}),
          ...(context.onRequest ? { onRequest: context.onRequest } : {}),
          ...(context.onRefusal ? { onRefusal: context.onRefusal } : {}),
          // The engine's gate unless the settings bring their own (or turn it off).
          ...(context.gate && settings.gmail?.gate === undefined ? { gate: context.gate } : {}),
        });
      case 'microsoft':
        return createGraphAdapter(base, {
          ...settings.graph,
          scopes: context.scopes ?? null,
          ...(context.gate && settings.graph?.gate === undefined ? { gate: context.gate } : {}),
        });
      case 'imap':
        return createImapAdapter(base, {
          ...settings.imap,
          address: mailbox.address,
          displayName: mailbox.displayName,
          ...(context.smtp
            ? {
                smtp: {
                  credentials: context.smtp,
                  configured: mailbox.providerConfig.smtp !== undefined,
                },
              }
            : {}),
        });
    }
  };
}

/**
 * Adaptive sync pacing (AIMD): real accounts throttle below the documented limits. A backfill
 * starts at half its cap and ramps up 5% of the cap every 2 s; each 429 halves it (a throttled
 * write quarters it), down to 10%; it grows again after 15 s without a 429.
 */
/**
 * Sync's AIMD (see TokenBucketOptions.adaptive). Floor 5% (Gmail 1.1 requests/s): a live account
 * still refused at 10% (2.3/s). After a throttle episode the rate stays under 70% of where it
 * began, rising a quarter per 30 s without a throttle, so a backfill finds the account's real limit
 * instead of tripping it every minute.
 */
const ADAPTIVE = {
  start: 0.5,
  min: 0.05,
  step: 0.05,
  everyMs: 2000,
  quietMs: 15_000,
  ceiling: 0.7,
  ceilingStepMs: 30_000,
} as const;

/** Sync's rate while the user is acting (see `USER_ACTED`): half. */
const CALM_FACTOR = 0.5;

/**
 * Budget per mailbox and provider, in bucket tokens (Gmail: one ~5-unit request; Graph: one
 * request, batched sub-requests counted one by one; IMAP: one command). The whole budget stays
 * under the provider's limit, and sync (the background lane) gets only `backgroundShare` of it,
 * so a backfill never provokes throttling and the rest is free for writes and user fetches.
 *
 * - Gmail: the per-user limit is 250 quota units/s (moving average) = 50 tokens/s. Budget 45
 *   tokens/s (225 units/s, 90%); sync ≤ 22.5 tokens/s (112.5 units/s, 45% of the limit); at
 *   least 22.5 tokens/s (45%) always free for the priority lane.
 * - Graph: about 10,000 requests per 10 minutes per mailbox ≈ 16.7/s. Budget 12/s (72%); sync
 *   ≤ 6/s (36%); at least 6/s free for the priority lane.
 * - IMAP: no provider quota; the budget only keeps one connection fair (sync ≤ 10 commands/s).
 */
export const DEFAULT_BUCKETS: Record<
  MailboxRow['provider'],
  {
    capacity: number;
    refillPerSecond: number;
    backgroundShare?: number;
    adaptive?: TokenBucketOptions['adaptive'];
    calmFactor?: number;
  }
> = {
  gmail: {
    capacity: 45,
    refillPerSecond: 45,
    backgroundShare: 0.5,
    adaptive: ADAPTIVE,
    calmFactor: CALM_FACTOR,
  },
  microsoft: {
    capacity: 12,
    refillPerSecond: 12,
    backgroundShare: 0.5,
    adaptive: ADAPTIVE,
    calmFactor: CALM_FACTOR,
  },
  imap: { capacity: 40, refillPerSecond: 20, backgroundShare: 0.5 },
};

/** Bucket settings per provider and API, as `SyncEngine.bucket` takes them. */
export type BucketSettings = (typeof DEFAULT_BUCKETS)[MailboxRow['provider']];

/**
 * Calendar buckets where the calendar API has its own quota. Google Calendar: about 600 requests
 * per minute per user (10/s); budget 8/s, sync ≤ 4/s. Graph calendar shares the mailbox's mail
 * bucket (one Outlook limit per mailbox). CalDAV (IMAP mailboxes with a CalDAV calendar): a
 * separate server with no published limit; a few requests a second, as other clients make.
 */
export const DEFAULT_CALENDAR_BUCKETS: { gmail: BucketSettings; caldav: BucketSettings } = {
  gmail: { capacity: 8, refillPerSecond: 8, backgroundShare: 0.5, adaptive: ADAPTIVE },
  caldav: { capacity: 6, refillPerSecond: 3, backgroundShare: 0.5, adaptive: ADAPTIVE },
};

/** A new request gate for a provider's limit (Graph: four in flight, mail and calendar together). */
export function createRequestGate(provider: MailboxRow['provider']): RequestGate {
  return new RequestGate(provider === 'microsoft' ? GRAPH_GATE_OPTIONS : {});
}

/**
 * Gmail's per-user per-minute query cost quota, as the engine's ledger budgets it (see
 * `QuotaWindow`). Gmail documents 15,000 units per user per minute; a live account refused at
 * roughly 1,200–2,400 (our units, documented costs), since other clients of the same user and
 * OAuth project share it. So the estimate starts at 1,500 units, is learned from refusals, and
 * grows by a quarter per minute while sync uses it without one, up to 13,500 (90%). Sync fills
 * at most 60% of the estimate and always leaves 300 units (60 single-message writes, or a send
 * and its draft update) for writes, drafts and sends.
 */
export const GMAIL_QUOTA = {
  perMinute: 1500,
  minPerMinute: 600,
  maxPerMinute: 13_500,
  syncShare: 0.6,
  reserve: 300,
} as const;

/**
 * A triage command queued writes: sync pauses until they were sent (at most 4 s: the 2 s undo
 * window plus the first attempt; at most one such pause per 10 s, so continuous triage keeps
 * most of the backfill), and runs at half its rate for 20 s after the user's last command. The
 * earliest point a write's quota can be set aside is the keypress, 2 s before its first attempt.
 */
export const USER_ACTED = { yieldMs: 4000, yieldEveryMs: 10_000, calmMs: 20_000 } as const;

/** How long a lane pauses after a throttled call without `Retry-After`. */
export const THROTTLE_PAUSE_MS = { priority: 1_000, background: 10_000 } as const;

/**
 * A throttled write holds sync (the background lane) this long, at least: Gmail's per-user quota
 * is enforced over a moving window (per minute), so once a backfill has spent it, units come
 * free only as old requests leave the window, and sync's queued reads would take them before
 * the write's retry. Held, the window refills for the write within a second or two.
 */
export const WRITE_THROTTLE_SYNC_HOLD_MS = 10_000;

/**
 * A running hold is extended by every further rate-refused write, to at most this long; it ends
 * as soon as no write waits out a rate refusal (live, Gmail kept refusing writes for ~11 s after
 * the first refusal, and a fixed 10 s hold let sync back in before they landed).
 */
export const WRITE_THROTTLE_HOLD_MAX_MS = 20_000;

/**
 * A new hold starts at most this often, so continuous triage under a throttle sync did not cause
 * cannot hold a backfill indefinitely (sync runs at least 10 s of every 30).
 */
export const WRITE_THROTTLE_HOLD_EVERY_MS = 30_000;

/** The shortest pause after a throttled write, whatever its Retry-After says (0, a past date). */
const MIN_WRITE_PAUSE_MS = 500;

/**
 * A write (priority call) was throttled for its rate: pause both lanes (its Retry-After, else
 * 1 s), hold sync from this first refusal (or extend the running hold; a new one at most every
 * 30 s), and slow sync down. Returns whether a hold started (for the caller's log).
 */
export function throttledWrite(bucket: TokenBucket, retryAfterMs: number | null): boolean {
  const pause = Math.min(
    Math.max(MIN_WRITE_PAUSE_MS, retryAfterMs ?? THROTTLE_PAUSE_MS.priority),
    MAX_RETRY_AFTER_MS,
  );
  bucket.pause(pause, 'priority');
  const held = bucket.hold(
    Math.max(pause, WRITE_THROTTLE_SYNC_HOLD_MS),
    WRITE_THROTTLE_HOLD_EVERY_MS,
    Math.max(pause, WRITE_THROTTLE_HOLD_MAX_MS),
  );
  bucket.throttled('priority');
  return held;
}

type Method = Exclude<
  keyof MailAdapter,
  'provider' | 'capabilities' | 'autoReplySupport' | 'seedIdentities' | 'close'
>;

/** Gmail quota units one bucket token stands for (an ordinary request costs about five). */
const GMAIL_UNITS_PER_TOKEN = 5;

/** Bucket tokens for a write cost: Gmail by quota units, Graph and IMAP by requests. */
function tokensOf(provider: MailboxRow['provider'], cost: WriteCost): number {
  if (provider === 'gmail') return Math.max(1, Math.ceil(cost.units / GMAIL_UNITS_PER_TOKEN));
  // Graph throttles each batched sub-request (its `units`); IMAP counts commands.
  if (provider === 'microsoft') return Math.max(1, cost.units);
  return Math.max(1, cost.requests);
}

/** Approximate provider requests per call, for the token bucket. */
export function costOf(provider: MailboxRow['provider'], method: Method, args: unknown[]): number {
  if (isComposeMethod(method)) return composeCost(provider, method, args);
  const count = (index: number) => {
    const value = args[index];
    if (Array.isArray(value)) return value.length;
    return (value as { limit?: number } | undefined)?.limit ?? 50;
  };
  // Writes (Gmail batchModify 50 units per call, trash 5 per message; Graph `$batch` of 20).
  if (method === 'applyChanges')
    return tokensOf(provider, writeCost(provider, (args[0] ?? []) as WriteOp[]));
  if (method === 'getWriteState')
    return tokensOf(
      provider,
      writeStateCost(provider, (args[0] as unknown[] | undefined)?.length ?? 0),
    );
  if (provider === 'imap') return 1; // one connection, commands in sequence
  if (provider === 'microsoft') {
    // Lists are one request; metadata comes in JSON batches whose sub-requests Graph
    // throttles one by one.
    if (method === 'getMessages') return Math.max(1, count(0));
    if (method === 'sync') return 2;
    return 1;
  }
  // Gmail: a listing is one list call plus one messages.get per message.
  switch (method) {
    case 'listMessages':
    case 'search':
      return 1 + count(0);
    case 'getMessages':
      return Math.max(1, count(0));
    case 'sync':
      return 10;
    default:
      return 1;
  }
}

const COMPOSE = new Set<string>(COMPOSE_METHODS);
function isComposeMethod(method: string): method is ComposeMethod {
  return COMPOSE.has(method);
}

/** Graph and IMAP requests (or commands) an outgoing message's attachments add. */
function attachmentRequests(provider: MailboxRow['provider'], message: unknown): number {
  const attachments = (message as OutgoingMessage | undefined)?.attachments ?? [];
  if (provider !== 'microsoft') return 0;
  // Graph: under 3 MB one `fileAttachment` request; above, an upload session plus one request
  // per range (each under 4 MB).
  return attachments.reduce(
    (sum, attachment) =>
      sum +
      (attachment.size < 3 * 1024 * 1024 ? 1 : 1 + Math.ceil(attachment.size / (4 * 1024 * 1024))),
    0,
  );
}

/**
 * Compose calls. Gmail by quota units: `drafts.create` 10, `drafts.update` 15,
 * `drafts.get` 5, `drafts.delete` 10, `drafts.list` 5 per page, `drafts.send` 100 (after the
 * final `drafts.update`, or for an up-to-date draft after a `drafts.get` checking its version),
 * `messages.send` 100, Sent lookups
 * (`messages.list` 5 plus a few `messages.get`) and `sendAs.list` 1. Graph: one per request,
 * each upload-session range one. IMAP and SMTP: one per command.
 */
export function composeCost(
  provider: MailboxRow['provider'],
  method: ComposeMethod,
  args: unknown[],
): number {
  const hasRef = args[1] !== undefined;
  const sendOptions = args[1] as { draft?: unknown; upToDate?: boolean } | undefined;
  const draft = sendOptions?.draft !== undefined;
  const upToDate = sendOptions?.upToDate === true;
  if (provider === 'gmail') {
    const units: Record<ComposeMethod, number> = {
      saveDraft: hasRef ? 15 : 10,
      getDraft: 5,
      deleteDraft: 10,
      listDrafts: 5,
      send: draft ? (upToDate ? 105 : 115) : 100,
      findSent: 20,
      listIdentities: 1,
    };
    return tokensOf(provider, { units: units[method], requests: 1 });
  }
  if (provider === 'microsoft') {
    switch (method) {
      case 'saveDraft':
        // Create (or `createReply`) then `PATCH`, plus attachments.
        return 2 + attachmentRequests(provider, args[0]);
      case 'send':
        return upToDate ? 1 : 2;
      case 'findSent':
        return 2;
      default:
        return 1;
    }
  }
  // IMAP/SMTP: APPEND plus the old draft's removal; submission, the Sent search and APPEND.
  if (method === 'saveDraft' || method === 'send') return 3;
  if (method === 'findSent') return 2;
  return 1;
}

/**
 * Calls made inside `withPriority` (user-facing fetches) take the bucket's priority lane, like
 * every write-back call; the sync engine's own calls stay in the background lane.
 */
const priorityCalls = new AsyncLocalStorage<boolean>();

/** The bucket lane of the calling code (writes and user-facing fetches: priority). */
export function currentLane(): BucketLane {
  return priorityCalls.getStore() ? 'priority' : 'background';
}

export function withPriority<T>(fn: () => Promise<T>): Promise<T> {
  return priorityCalls.run(true, fn);
}

/** Write-back calls and sends always go first. */
const PRIORITY_METHODS = new Set<Method>([
  'createLabel',
  'renameLabel',
  'applyChanges',
  'getWriteState',
  'prepareWrites',
  'send',
  'findSent',
  // Account features: a user is waiting on each of these.
  'getAutoReply',
  'setAutoReply',
  'findContact',
  'createContact',
  'updateContact',
]);

/** Optional account-feature methods, wrapped where the adapter has them. */
const ACCOUNT_METHODS = [
  'getAutoReply',
  'setAutoReply',
  'findContact',
  'createContact',
  'updateContact',
] as const satisfies readonly Method[];

const METHODS: readonly Method[] = [
  'getProfile',
  'listFolders',
  'listMessages',
  'getMessages',
  'getBody',
  'getAttachment',
  'getStartCursor',
  'sync',
  'search',
  'applyChanges',
  'getWriteState',
];

/** Longest provider back-off honoured; a longer Retry-After is treated as this. */
export const MAX_RETRY_AFTER_MS = 30 * 60_000;

/**
 * The signal of the sync run a call belongs to (the job's lease). Adapters are shared between
 * runs and on-demand fetches, so the run's signal travels with the call, not the adapter.
 */
export const runSignal = new AsyncLocalStorage<AbortSignal>();

/** `base` combined with the calling run's signal, if any. */
export function currentSignal(base: AbortSignal): AbortSignal {
  const run = runSignal.getStore();
  return run ? AbortSignal.any([base, run]) : base;
}

export class CredentialFailure extends ProviderError {
  readonly reason: CredentialInvalidReason;
  /** The credential that failed, when the provider names them. */
  readonly generation: string | null;
  constructor(reason: CredentialInvalidReason, generation: string | null = null) {
    super(
      reason === 'auth_revoked' ? 'auth_revoked' : 'auth_expired',
      `Mailbox credential failed: ${reason}`,
    );
    this.reason = reason;
    this.generation = generation;
  }
}

/** Whether a job's credential failure is about a credential the mailbox no longer has. */
export async function credentialWasReplaced(
  db: Executor,
  mailboxId: Id<'mbx'>,
  error: unknown,
): Promise<boolean> {
  if (!(error instanceof CredentialFailure) || error.generation === null) return false;
  const [row] = await db
    .select({ credentialRef: mailboxes.credentialRef })
    .from(mailboxes)
    .where(eq(mailboxes.id, mailboxId));
  return credentialReplacedSince(error, row?.credentialRef ?? null);
}

/**
 * Whether `error` is about a credential a re-link replaced after the failure was recorded: the
 * mailbox's `credentialRef` no longer names it, so it must not stop the mailbox.
 */
export function credentialReplacedSince(error: unknown, credentialRef: string | null): boolean {
  return (
    error instanceof CredentialFailure &&
    error.generation !== null &&
    credentialRef !== null &&
    credentialRef !== error.generation
  );
}

export interface MailboxAdapter {
  adapter: MailAdapter;
  bucket: TokenBucket;
  abort: AbortController;
  close(): Promise<void>;
}

interface InstrumentOptions {
  mailboxId: Id<'mbx'>;
  bucket: TokenBucket;
  credentials: CredentialProvider;
  authKind: 'oauth' | 'password';
  signal: AbortSignal;
  /** Reads take their tokens per request inside the adapter (`beforeRequest`). */
  readsPaced?: boolean;
  /**
   * The credential the adapter was built on. Failures are bound to it without a database read:
   * a local re-link drops the adapter, and after another process's re-link the first failure
   * surfaces as `network`, which rebuilds it.
   */
  generation?: string | undefined;
}

/**
 * The call wrapper both `instrument` variants share: bucket tokens in the call's lane (priority
 * methods charged even when reads are paced inside the adapter), throttle handling per lane, and
 * one retry after a single-flight token refresh.
 */
function instrumentedCaller<M extends string>(
  target: object,
  options: InstrumentOptions & {
    /** Writes (and sends): always the priority lane, throttles left to the caller's job. */
    priority: ReadonlySet<M>;
    cost: (method: M, args: unknown[]) => number;
  },
): (method: M, args: unknown[]) => Promise<unknown> {
  const { bucket, credentials, mailboxId, signal } = options;
  const laneFor = (method: M): BucketLane =>
    options.priority.has(method) || priorityCalls.getStore() ? 'priority' : 'background';
  const invalid = async (
    reason: CredentialInvalidReason,
    generation: string | null,
  ): Promise<never> => {
    if ((await credentials.markInvalid(mailboxId, reason, generation)) === false) {
      // The failure was the old credential's: the next attempt uses the new one.
      throw new ProviderError('network', 'The credential was replaced during the call');
    }
    throw new CredentialFailure(reason, generation);
  };
  let current = options.generation ?? null;
  // Single-flight: sync and write-back share this adapter, and two calls rejected with the
  // same expired token must not each spend a refresh (a rotating refresh token would race).
  let refreshing: Promise<unknown> | null = null;
  const refreshOnce = () => {
    refreshing ??= credentials
      .refresh(mailboxId)
      .then((fresh) => {
        current = fresh.generation ?? current;
      })
      .finally(() => {
        refreshing = null;
      });
    return refreshing;
  };
  return async (method: M, args: unknown[]): Promise<unknown> => {
    const attempt = async () => {
      const active = currentSignal(signal);
      active.throwIfAborted();
      const lane = laneFor(method);
      if (!options.readsPaced || options.priority.has(method)) {
        await bucket.take(options.cost(method, args), active, lane);
      }
      try {
        const fn = (target as Record<string, (...a: unknown[]) => Promise<unknown>>)[method]!;
        return await fn.apply(target, args);
      } catch (error) {
        if (
          error instanceof ProviderError &&
          error.code === 'rate_limited' &&
          error.refusal?.throttle !== 'concurrency' &&
          !options.priority.has(method)
        ) {
          // (A concurrency refusal is not a rate signal: the adapter's request gate narrows the
          // requests in flight instead. Write-back calls are left to the job, which handles
          // throttled items and failed calls alike through its `onThrottled`.)
          // Only the throttled call's lane backs off: a backfill's 429 must not hold up a
          // user's fetch for its whole Retry-After (a throttled priority call pauses both lanes
          // and holds sync), and the sync lane slows down (AIMD), harder for a priority call.
          if (lane === 'priority') {
            throttledWrite(bucket, error.retryAfterMs);
          } else {
            // A per-minute quota refusal already paused sync until the ledger has room again.
            const ledgered =
              error.retryAfterMs === null && isPerMinuteQuota(error.refusal?.quotaLimit);
            if (!ledgered) {
              bucket.pause(
                Math.min(error.retryAfterMs ?? THROTTLE_PAUSE_MS.background, MAX_RETRY_AFTER_MS),
                lane,
              );
            }
            bucket.throttled(lane);
          }
        }
        throw error;
      }
    };
    // Taken first: an answer to this attempt speaks for the credential current now.
    let generation = current;
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof ProviderError) || error instanceof CredentialFailure) throw error;
      if (error.code === 'auth_revoked') return invalid('auth_revoked', generation);
      if (error.code !== 'auth_expired') throw error;
      if (options.authKind === 'password') return invalid('auth_failed', generation);
      try {
        await refreshOnce();
      } catch (refreshError) {
        if (
          refreshError instanceof ProviderError &&
          refreshError.code !== 'auth_revoked' &&
          refreshError.code !== 'auth_expired'
        ) {
          throw refreshError;
        }
        return invalid('auth_revoked', generation);
      }
      generation = current;
      try {
        return await attempt();
      } catch (retryError) {
        if (
          retryError instanceof ProviderError &&
          (retryError.code === 'auth_expired' || retryError.code === 'auth_revoked')
        ) {
          return invalid(retryError.code, generation);
        }
        throw retryError;
      }
    }
  };
}

/** Wraps `adapter` so each call takes bucket tokens and retries once after a token refresh. */
export function instrument(adapter: MailAdapter, options: InstrumentOptions): MailAdapter {
  const call = instrumentedCaller<Method>(adapter, {
    ...options,
    priority: PRIORITY_METHODS,
    cost: (method, args) => costOf(adapter.provider, method, args),
  });
  const wrapped: Partial<Record<Method, unknown>> = {};
  for (const method of METHODS) wrapped[method] = (...args: unknown[]) => call(method, args);
  return {
    provider: adapter.provider,
    // Live: IMAP knows write and move support only once it has connected (CAPABILITY).
    get capabilities() {
      return adapter.capabilities;
    },
    ...(wrapped as Pick<MailAdapter, Method>),
    ...(adapter.prepareWrites
      ? { prepareWrites: (ops: WriteOp[]) => call('prepareWrites', [ops]) as Promise<WriteOp[]> }
      : {}),
    ...(adapter.listAttachments
      ? {
          listAttachments: (id: string) =>
            call('listAttachments', [id]) as Promise<ProviderAttachment[] | null>,
        }
      : {}),
    // The raw source (IMAP), for our own DKIM check of an invitation (own-dkim.ts).
    ...(adapter.getRawMessage
      ? {
          getRawMessage: (id: string, rawOptions: { maxBytes: number }) =>
            call('getRawMessage', [id, rawOptions]) as Promise<Uint8Array | null>,
        }
      : {}),
    ...(adapter.seedIdentities ? { seedIdentities: adapter.seedIdentities.bind(adapter) } : {}),
    // Label management for mirrored app labels (Gmail), where the adapter has it.
    ...(adapter.createLabel
      ? {
          createLabel: (name: string) =>
            call('createLabel', [name]) as Promise<{ providerId: string }>,
        }
      : {}),
    ...(adapter.renameLabel
      ? {
          renameLabel: (providerId: string, name: string) =>
            call('renameLabel', [providerId, name]) as Promise<void>,
        }
      : {}),
    // Contact photos (avatars), where the adapter has them: one token per page or photo, and on
    // Graph one more per listed contact afterwards (a first listing fetches each contact's photo
    // metadata in `$batch` sub-requests the page size only shows once it is back).
    ...(adapter.listContactPhotos
      ? {
          listContactPhotos: async (cursor: string | null) => {
            const page = (await call('listContactPhotos', [cursor])) as ContactPhotoPage;
            if (
              adapter.provider === 'microsoft' &&
              !options.readsPaced &&
              page.entries.length > 0
            ) {
              await options.bucket.take(
                page.entries.length,
                currentSignal(options.signal),
                priorityCalls.getStore() ? 'priority' : 'background',
              );
            }
            return page;
          },
        }
      : {}),
    ...(adapter.getContactPhoto
      ? {
          getContactPhoto: (photo: ContactPhotoRef) =>
            call('getContactPhoto', [photo]) as Promise<ContactPhotoBytes | null>,
        }
      : {}),
    ...(adapter.getOwnPhoto
      ? { getOwnPhoto: () => call('getOwnPhoto', []) as Promise<ContactPhotoRef | null> }
      : {}),
    // Automatic replies and contacts, where the adapter has them.
    ...(adapter.autoReplySupport ? { autoReplySupport: adapter.autoReplySupport } : {}),
    ...Object.fromEntries(
      ACCOUNT_METHODS.filter((method) => typeof adapter[method] === 'function').map((method) => [
        method,
        (...args: unknown[]) => call(method, args),
      ]),
    ),
    // Compose methods, where the adapter has them (draft pushes take the lane they are called in).
    ...Object.fromEntries(
      COMPOSE_METHODS.filter((method) => typeof adapter[method] === 'function').map((method) => [
        method,
        (...args: unknown[]) => call(method, args),
      ]),
    ),
    close: () => adapter.close(),
  };
}

/** Calendar writes: the priority lane, throttles left to the write-back job. */
const CALENDAR_PRIORITY = new Set<CalendarAdapterMethod>([
  'insert',
  'patch',
  'delete',
  'cancel',
  'respond',
  'importIcs',
  'createCalendar',
  'renameCalendar',
  'deleteCalendar',
]);

/**
 * Provider requests per calendar call, for the token bucket (Google: per request; Graph: per
 * request, shared with mail). A sync call is one page; RSVP and import read first; a series is
 * the master plus its instances.
 */
export function calendarCostOf(method: CalendarAdapterMethod): number {
  switch (method) {
    case 'getSeries':
    case 'respond':
    case 'importIcs':
      return 2;
    default:
      return 1;
  }
}

/**
 * The calendar `instrument()` variant: every `CalendarAdapter` method takes the mailbox's
 * calendar bucket (`SyncEngine.bucket(mailbox, 'calendar')`: Graph shares the mail bucket,
 * Google Calendar has its own), writes in the priority lane, reads in the caller's lane
 * (`withPriority` for a user waiting), with the same throttle handling and single-flight token
 * refresh as mail. Pass `readsPaced` when the adapter takes a token per request itself
 * (`beforeRequest`, as Google Calendar does).
 */
export function instrumentCalendar(
  adapter: CalendarAdapter,
  options: InstrumentOptions,
): CalendarAdapter {
  const call = instrumentedCaller<CalendarAdapterMethod>(adapter, {
    ...options,
    priority: CALENDAR_PRIORITY,
    cost: (method) => calendarCostOf(method),
  });
  const wrapped: Partial<Record<CalendarAdapterMethod, unknown>> = {};
  for (const method of CALENDAR_ADAPTER_METHODS) {
    if (typeof adapter[method] !== 'function') continue;
    wrapped[method] = (...args: unknown[]) => call(method, args);
  }
  return {
    provider: adapter.provider,
    ...(wrapped as Pick<CalendarAdapter, CalendarAdapterMethod>),
    capabilities: (calendar) => adapter.capabilities(calendar),
    close: () => adapter.close(),
  };
}

/** A credential source that asks the provider on every use (it caches access tokens). */
export async function credentialSource(
  credentials: CredentialProvider,
  mailboxId: Id<'mbx'>,
): Promise<{
  source: CredentialSource;
  kind: 'oauth' | 'password';
  /** The credential the source starts on, for `InstrumentOptions.generation`. */
  generation?: string | undefined;
  scopes?: string | null;
  /** Password mailboxes: the SMTP login, read fresh at every use. */
  smtp?: () => Promise<SmtpCredentials | null>;
}> {
  const current = await credentials.getCredentials(mailboxId);
  if (current.kind === 'password') {
    return {
      kind: 'password',
      generation: current.generation,
      smtp: async () => {
        const fresh = await credentials.getCredentials(mailboxId);
        if (fresh.kind !== 'password')
          throw new ProviderError('auth_revoked', 'Credential kind changed');
        return fresh.smtp ?? null;
      },
      source: {
        kind: 'password',
        username: current.username,
        imap: current.imap,
        getPassword: async () => {
          const fresh = await credentials.getCredentials(mailboxId);
          if (fresh.kind !== 'password')
            throw new ProviderError('auth_revoked', 'Credential kind changed');
          return fresh.password;
        },
      },
    };
  }
  return {
    kind: 'oauth',
    generation: current.generation,
    ...(current.scope !== undefined ? { scopes: current.scope } : {}),
    source: {
      kind: 'oauth',
      ...(current.username ? { username: current.username } : {}),
      ...(current.imap ? { imap: current.imap } : {}),
      getAccessToken: async () => {
        const fresh = await credentials.getCredentials(mailboxId);
        if (fresh.kind !== 'oauth')
          throw new ProviderError('auth_revoked', 'Credential kind changed');
        return fresh.accessToken;
      },
    },
  };
}

/** A fetch whose requests also end when `signal` (mailbox removal) or the run's signal aborts. */
export function abortableFetch(
  base: typeof globalThis.fetch,
  signal: AbortSignal,
): typeof globalThis.fetch {
  return (input, init) => {
    const active = currentSignal(signal);
    return base(input, {
      ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, active]) : active,
    });
  };
}
