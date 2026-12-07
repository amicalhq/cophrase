// SPDX-License-Identifier: AGPL-3.0-only

// Push sync (optional, `sync.push`): providers announce changes to the server's public endpoints,
// and a notification makes the account's normal incremental sync run within seconds instead of at
// its next poll. A notification never carries data we use; polling keeps running (more slowly while
// a subscription is live), so correctness never depends on push.
//
// Subscriptions live in `mail.provider_subscriptions`, one per `(mailbox, resource, target)`:
// - mail: a Gmail `users.watch` on the configured Pub/Sub topic, or a Graph subscription on
//   `me/messages` (every folder);
// - calendar: a Google Calendar channel or a Graph subscription per calendar.
//
// The `mail.push:<mailboxId>` job reconciles a mailbox's subscriptions: it creates missing ones,
// renews those due, removes those no longer wanted (calendar turned off, a calendar gone) and
// schedules itself again (at the next renewal, at least every 30 minutes, with backoff after a
// failure). `mail.push-sweep` (every minute) marks subscriptions that expired without renewal
// as lapsed (logged; polling is back at its normal interval because only live subscriptions
// slow it down) and recreates a push job lost to a crash, which is also how a newly linked
// mailbox, or one linked before push was configured, gets its subscriptions. Removing a mailbox
// stops its subscriptions at the provider before the purge deletes its credentials.
import { organizationScope } from '@cophrase/db';
import type { PushCapability } from '@cophrase/contracts';
import type { Database, Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { ProviderError } from '@cophrase/mail-providers';
import {
  gmailPushClient,
  googleCalendarPushClient,
  graphSubscriptionClient,
  isUnrenewableSubscription,
  PushRequestError,
  type PushClientContext,
} from '@cophrase/mail-providers/push';
import type { JobDefinition, JobLogger } from '@cophrase/server';
import { and, eq, gt, inArray, lt, lte, sql } from 'drizzle-orm';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { MailboxRow } from '../mappers.ts';
import { mailboxes, providerSubscriptions, pushValidations, type PushKind } from '../schema.ts';
import { credentialSource, currentSignal } from '../sync/adapters.ts';
import type { SyncEngine } from '../sync/engine.ts';
import { loadMailbox, SYNCABLE } from '../sync/engine.ts';
import { CALENDAR_JOBS, ensureKeyedJobTx, noLiveJob, SYNC_JOB } from '../sync/schedule.ts';
import { OidcVerifier } from './oidc.ts';

export const PUSH_JOB = 'mail.push';
export const PUSH_SWEEP_JOB = 'mail.push-sweep';

/** The public endpoints, under the server's public URL. */

/** Validation tokens a Graph create may have echoed: its notification and lifecycle URLs. */
const GRAPH_VALIDATION_ECHOES = 2;
export const PUSH_PATHS = {
  graph: '/v1/push/graph',
  gmail: '/v1/push/gmail',
  googleCalendar: '/v1/push/google-calendar',
} as const;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** How long a Gmail watch lasts (fixed by Gmail). */
const GMAIL_WATCH_MS = 7 * DAY;

export interface PushSettings {
  /** The server's public origin (https): the providers post to it. */
  publicUrl: string;
  /** Gmail push through Pub/Sub; without it Gmail mail is polled only. */
  gmail?: { topic: string; audience: string; serviceAccount: string; jwksUrl: string };
  /** Graph subscriptions for Outlook mail and calendars. Default on. */
  graph?: boolean;
  /** Google Calendar channels. Default on. */
  googleCalendar?: boolean;
  /** Provider calls (tests: the fakes). Default global fetch. */
  fetch?: typeof globalThis.fetch;
  /** Pub/Sub key fetches (tests: a local key set). Default global fetch. */
  jwksFetch?: typeof globalThis.fetch;
  baseUrls?: { gmail?: string; graph?: string; googleCalendar?: string };
  /** A notification queues the sync this long after it (bursts collapse into one run). Default 2 s. */
  debounceMs?: number;
  /** Poll intervals while a subscription is live. Default 15 minutes (mail), 30 (calendar). */
  pushPollIntervalMs?: { mail?: number; calendar?: number };
  /** Lifetime asked for. Default Graph 2 days, Google Calendar 7 days (Gmail's is fixed at 7). */
  lifetimeMs?: { graph?: number; googleCalendar?: number };
  /** Renew when less than this is left. Default Graph 1 day, Gmail and Google 6 days (daily). */
  renewBeforeMs?: Partial<Record<PushKind, number>>;
  /** The reconcile job runs at least this often (new calendars). Default 30 minutes. */
  reconcileEveryMs?: number;
  now?: () => number;
}

/** What the provider's notification resolved to (for the routes). */
export interface PushReply {
  status: number;
  body?: string;
  contentType?: string;
}

/** The push capability as `GET /v1/capabilities` reports it. */
export type PushCapabilityValue = PushCapability;

type Row = typeof providerSubscriptions.$inferSelect;
type Resource = Row['resource'];
type Target = { resource: Resource; target: string; kind: PushKind };
type Log = Pick<JobLogger, 'warn' | 'info'>;

/** The calendars of a mailbox to watch (provider calendar ids), from the calendar module. */
export type CalendarPushTargets = (db: Database, mailbox: MailboxRow) => Promise<string[]>;

export function secretHash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Constant-time comparison of a presented secret with a stored hash. */
export function secretMatches(presented: string, storedHash: string | null): boolean {
  if (storedHash === null || !/^[0-9a-f]{64}$/.test(storedHash)) return false;
  return timingSafeEqual(Buffer.from(secretHash(presented), 'hex'), Buffer.from(storedHash, 'hex'));
}

const newSecret = () => randomBytes(32).toString('base64url');

function backoff(failures: number): number {
  return Math.min(6 * HOUR, 60_000 * 2 ** Math.min(Math.max(failures - 1, 0), 10));
}

/**
 * Error code stored for a calendar Google refuses to watch (`pushNotSupportedForRequestedResource`:
 * e.g. holidays or other read-only calendars). Polling covers it; push is tried again weekly.
 */
export const PUSH_NOT_SUPPORTED = 'push_not_supported';
const NOT_SUPPORTED_RETRY_MS = 7 * DAY;

function errorCode(error: unknown): string {
  if (
    error instanceof PushRequestError &&
    error.providerCode === 'pushNotSupportedForRequestedResource'
  ) {
    return PUSH_NOT_SUPPORTED;
  }
  return error instanceof ProviderError ? error.code : 'failed';
}

/**
 * What the provider said when it refused (HTTP status, its error code and a scrubbed message),
 * for the logs: never a token or the response body.
 */
function refusalFields(error: unknown): {
  status?: number;
  providerCode?: string;
  providerMessage?: string;
} {
  if (!(error instanceof PushRequestError)) return {};
  return {
    status: error.status,
    ...(error.providerCode ? { providerCode: error.providerCode } : {}),
    ...(error.providerMessage ? { providerMessage: error.providerMessage } : {}),
  };
}

/** A bounded set of recently seen notification fingerprints (replays inside an hour are ignored). */
class SeenSet {
  #seen = new Map<string, number>();
  readonly #ttlMs: number;
  readonly #max: number;
  constructor(ttlMs: number, max: number) {
    this.#ttlMs = ttlMs;
    this.#max = max;
  }
  /** True when `key` was recorded within the TTL. */
  has(key: string, now: number): boolean {
    const at = this.#seen.get(key);
    return at !== undefined && now - at < this.#ttlMs;
  }
  add(key: string, now: number): void {
    this.#seen.delete(key);
    this.#seen.set(key, now);
    while (this.#seen.size > this.#max) {
      const oldest = this.#seen.keys().next().value;
      if (oldest === undefined) break;
      this.#seen.delete(oldest);
    }
  }
}

/** Warnings a sender can provoke at will are logged at most once a minute per reason. */
class WarnSampler {
  #last = new Map<string, { at: number; suppressed: number }>();
  warn(log: Log, now: number, reason: string, message: string): void {
    const entry = this.#last.get(reason);
    if (entry && now - entry.at < 60_000) {
      entry.suppressed += 1;
      return;
    }
    log.warn({ reason, suppressed: entry?.suppressed ?? 0 }, message);
    this.#last.set(reason, { at: now, suppressed: 0 });
  }
}

export class PushSync {
  readonly settings: PushSettings;
  readonly #engine: SyncEngine;
  readonly #verifier: OidcVerifier | null;
  #calendarTargets: CalendarPushTargets | null = null;
  /** Graph creations in flight: their validation handshakes are answered while one is. */
  #refusals = new WarnSampler();
  /** Last time a sync was queued per `resource:mailbox` (the debounce). */
  #queued = new Map<string, number>();
  #seen = new SeenSet(HOUR, 10_000);

  constructor(engine: SyncEngine, settings: PushSettings) {
    this.#engine = engine;
    this.settings = { ...settings, publicUrl: settings.publicUrl.replace(/\/+$/, '') };
    this.#verifier = settings.gmail
      ? new OidcVerifier({
          jwksUrl: settings.gmail.jwksUrl,
          audience: settings.gmail.audience,
          email: settings.gmail.serviceAccount,
          ...(settings.jwksFetch ? { fetch: settings.jwksFetch } : {}),
          ...(settings.now ? { now: settings.now } : {}),
        })
      : null;
  }

  #now(): number {
    return (this.settings.now ?? Date.now)();
  }

  get gmailEnabled(): boolean {
    return this.settings.gmail !== undefined;
  }
  get graphEnabled(): boolean {
    return this.settings.graph !== false;
  }
  get googleCalendarEnabled(): boolean {
    return this.settings.googleCalendar !== false;
  }

  /** The calendar module supplies which calendars a mailbox has (composition, once). */
  setCalendarTargets(targets: CalendarPushTargets | null): void {
    this.#calendarTargets = targets;
  }

  // ---- Policy for the sync jobs -------------------------------------------------------------

  /**
   * The delay before a mailbox's next `resource` sync after a run that finished its work: soon
   * when a notification arrived during the run (the run may have polled before the change),
   * longer than `base` while every subscription is live and one of them has delivered (so the
   * endpoint is known to be reachable), `base` otherwise (none, failed, lapsed or silent). A
   * Gmail row outlives its watches, so its last delivery counts only within a watch's lifetime.
   */
  async nextPollDelay(
    db: Database,
    mailbox: { id: Id<'mbx'>; organizationId: Id<'org'> },
    resource: Resource,
    base: number,
    startedAt: number,
  ): Promise<number> {
    const found = await db
      .select({
        kind: providerSubscriptions.kind,
        status: providerSubscriptions.status,
        expiresAt: providerSubscriptions.expiresAt,
        lastNotifiedAt: providerSubscriptions.lastNotifiedAt,
        errorCode: providerSubscriptions.errorCode,
      })
      .from(providerSubscriptions)
      .where(
        organizationScope(mailbox.organizationId).where(
          providerSubscriptions,
          eq(providerSubscriptions.mailboxId, mailbox.id),
          eq(providerSubscriptions.resource, resource),
        ),
      );
    // A calendar the provider won't watch (holidays) doesn't hold the others to fast polling: it
    // changes rarely, and the slow interval still reads it.
    const rows = found.filter(
      (row) => !(row.status === 'failed' && row.errorCode === PUSH_NOT_SUPPORTED),
    );
    if (rows.some((row) => row.lastNotifiedAt && row.lastNotifiedAt.getTime() > startedAt)) {
      return Math.min(base, this.settings.debounceMs ?? 2000);
    }
    const now = this.#now();
    const live = (row: (typeof rows)[number]) =>
      row.status === 'active' && row.expiresAt !== null && row.expiresAt.getTime() > now;
    const delivered = (row: (typeof rows)[number]) =>
      row.lastNotifiedAt !== null &&
      (row.kind !== 'gmail_watch' || now - row.lastNotifiedAt.getTime() < GMAIL_WATCH_MS);
    if (rows.length === 0 || !rows.every(live) || !rows.some(delivered)) return base;
    const slow =
      resource === 'mail'
        ? (this.settings.pushPollIntervalMs?.mail ?? 15 * 60_000)
        : (this.settings.pushPollIntervalMs?.calendar ?? 30 * 60_000);
    return Math.max(base, slow);
  }

  // ---- What a mailbox should have -----------------------------------------------------------

  #mailKind(mailbox: MailboxRow): PushKind | null {
    if (mailbox.provider === 'gmail') return this.gmailEnabled ? 'gmail_watch' : null;
    if (mailbox.provider === 'microsoft') return this.graphEnabled ? 'graph' : null;
    return null;
  }

  #calendarKind(mailbox: MailboxRow): PushKind | null {
    if (!mailbox.services.includes('calendar')) return null;
    if (mailbox.provider === 'gmail') return this.googleCalendarEnabled ? 'google_channel' : null;
    if (mailbox.provider === 'microsoft') return this.graphEnabled ? 'graph' : null;
    return null;
  }

  /** Whether any subscription applies to a mailbox of this provider. */
  supports(provider: MailboxRow['provider']): boolean {
    if (provider === 'gmail') return this.gmailEnabled || this.googleCalendarEnabled;
    if (provider === 'microsoft') return this.graphEnabled;
    return false;
  }

  async #targets(db: Database, mailbox: MailboxRow): Promise<Target[]> {
    const targets: Target[] = [];
    const mailKind = this.#mailKind(mailbox);
    if (mailKind) targets.push({ resource: 'mail', target: '', kind: mailKind });
    const calendarKind = this.#calendarKind(mailbox);
    if (calendarKind && this.#calendarTargets) {
      for (const id of await this.#calendarTargets(db, mailbox)) {
        targets.push({ resource: 'calendar', target: id, kind: calendarKind });
      }
    }
    return targets;
  }

  async #client(mailbox: MailboxRow, signal: AbortSignal): Promise<PushClientContext> {
    const { source } = await credentialSource(this.#engine.credentials, mailbox.id);
    if (source.kind !== 'oauth') throw new ProviderError('not_supported', 'push needs OAuth');
    const fetch = this.settings.fetch ?? globalThis.fetch.bind(globalThis);
    return {
      fetch: (input, init) =>
        fetch(input, {
          ...init,
          signal: init?.signal
            ? AbortSignal.any([init.signal, currentSignal(signal)])
            : currentSignal(signal),
        }),
      getAccessToken: source.getAccessToken,
      signal,
    };
  }

  // ---- The reconcile job ---------------------------------------------------------------------

  /** `mail.push` and `mail.push-sweep`. */
  jobs(): Record<string, JobDefinition> {
    return {
      [PUSH_JOB]: {
        maxAttempts: 20,
        handle: async ({ db, job, signal, log }) => {
          const mailboxId = (job.payload as { mailboxId?: unknown } | null)?.mailboxId;
          if (typeof mailboxId !== 'string' || !mailboxId.startsWith('mbx_')) {
            throw new Error('mail.push job without a mailbox id');
          }
          const next = await this.reconcile(db, mailboxId as Id<'mbx'>, { signal, log });
          if (next) {
            await db.transaction((tx) =>
              ensureKeyedJobTx(
                tx,
                PUSH_JOB,
                { field: 'mailboxId', value: next.mailbox.id },
                next.mailbox.organizationId,
                { runAt: next.at, exceptJobId: job.id },
              ),
            );
          }
        },
      },
      [PUSH_SWEEP_JOB]: {
        schedule: { everyMs: 60_000 },
        handle: async ({ db, log }) => {
          await this.sweep(db, log);
        },
      },
    };
  }

  /**
   * Brings a mailbox's subscriptions in line with what it should have. Returns when to look
   * again, or null when the mailbox no longer needs a push job.
   */
  async reconcile(
    db: Database,
    mailboxId: Id<'mbx'>,
    options: { signal?: AbortSignal; log: Log },
  ): Promise<{ mailbox: MailboxRow; at: Date } | null> {
    const signal = options.signal ?? new AbortController().signal;
    const mailbox = await loadMailbox(db, mailboxId);
    if (!mailbox) return null;
    if (mailbox.status === 'removing') {
      await this.removeAll(db, mailbox, options.log, signal);
      return null;
    }
    // A grant to re-link: nothing works until it is; the sweep picks the mailbox up again.
    if (!SYNCABLE.has(mailbox.status) || !this.supports(mailbox.provider)) {
      return null;
    }
    const rows = await this.#rows(db, mailbox);
    const targets = await this.#targets(db, mailbox);
    const wanted = new Set(targets.map((t) => `${t.resource}\u0000${t.target}`));
    const now = this.#now();
    let failures = 0;
    const failed = new Set<string>();
    for (const row of rows) {
      if (wanted.has(`${row.resource}\u0000${row.target}`)) continue;
      await this.#remove(db, mailbox, row, options.log, signal);
    }
    let client: PushClientContext | null = null;
    for (const target of targets) {
      const row = rows.find((r) => r.resource === target.resource && r.target === target.target);
      if (row && row.kind === target.kind && !this.#due(row, now)) continue;
      try {
        client ??= await this.#client(mailbox, signal);
        await this.#establish(db, mailbox, target, row, client, options.log);
      } catch (error) {
        if (signal.aborted) throw error;
        failures = Math.max(failures, (row?.failureCount ?? 0) + 1);
        failed.add(`${target.resource}\u0000${target.target}`);
        await this.#recordFailure(db, mailbox, target, row, error);
        options.log.warn(
          {
            event: 'push_subscription_failed',
            mailboxId: mailbox.id,
            provider: mailbox.provider,
            resource: target.resource,
            kind: target.kind,
            code: errorCode(error),
            ...refusalFields(error),
            failures,
          },
          'push subscription failed; polling at the normal interval',
        );
      }
    }
    const after = await this.#rows(db, mailbox);
    let at = now + (this.settings.reconcileEveryMs ?? 30 * 60_000);
    for (const row of after) {
      // A row whose renewal just failed is retried on the backoff below, not at its renewal time
      // (already past, which would re-run this job every second while the provider refuses).
      if (failed.has(`${row.resource}\u0000${row.target}`)) continue;
      if (row.status === 'active' && row.expiresAt) {
        at = Math.min(at, row.expiresAt.getTime() - this.#renewBefore(row.kind));
      }
    }
    if (failures > 0) at = Math.min(at, now + backoff(failures));
    return { mailbox, at: new Date(Math.max(at, now + 1000)) };
  }

  #renewBefore(kind: PushKind): number {
    const configured = this.settings.renewBeforeMs?.[kind];
    if (configured !== undefined) return configured;
    return kind === 'graph' ? DAY : 6 * DAY;
  }

  #due(row: Row, now: number): boolean {
    // A resource the provider won't watch: not before its retry time (in `expires_at`).
    if (row.status === 'failed' && row.errorCode === PUSH_NOT_SUPPORTED) {
      return !row.expiresAt || row.expiresAt.getTime() <= now;
    }
    if (row.status !== 'active' || !row.expiresAt) return true;
    if (row.errorCode === 'reauthorization_required') return true;
    return row.expiresAt.getTime() - now <= this.#renewBefore(row.kind);
  }

  #rows(db: Database | Transaction, mailbox: { id: Id<'mbx'>; organizationId: Id<'org'> }) {
    return db
      .select()
      .from(providerSubscriptions)
      .where(
        organizationScope(mailbox.organizationId).where(
          providerSubscriptions,
          eq(providerSubscriptions.mailboxId, mailbox.id),
        ),
      );
  }

  /** Creates or renews one subscription and stores it as active. */
  async #establish(
    db: Database,
    mailbox: MailboxRow,
    target: Target,
    row: Row | undefined,
    client: PushClientContext,
    log: Log,
  ): Promise<void> {
    const now = this.#now();
    const base = this.settings.baseUrls ?? {};
    const sameKind = row && row.kind === target.kind ? row : undefined;
    let values: Partial<typeof providerSubscriptions.$inferInsert>;
    let retire: (() => Promise<void>) | null = null;
    if (target.kind === 'gmail_watch') {
      const gmail = this.settings.gmail!;
      const watch = await gmailPushClient(client, base.gmail).watch(gmail.topic);
      values = {
        externalId: mailbox.address.toLowerCase(),
        secretHash: null,
        providerResourceId: null,
        expiresAt: watch.expiration,
        // The watch starts at the mailbox's current history id: only later changes count.
        lastSequence: String(BigInt(watch.historyId)),
        // A new watch (not a renewal of a live one) has delivered nothing yet.
        ...(sameKind?.status === 'active' ? {} : { lastNotifiedAt: null }),
      };
    } else if (target.kind === 'graph') {
      const graph = graphSubscriptionClient(client, base.graph);
      const expiration = new Date(now + (this.settings.lifetimeMs?.graph ?? 2 * DAY));
      let renewed: { id: string; expiration: Date } | null = null;
      if (sameKind?.externalId && sameKind.status === 'active') {
        try {
          // Graph runs the validation handshake on a renewal too, not only on a create.
          const externalId = sameKind.externalId;
          renewed = await this.#withGraphValidation(db, () => graph.renew(externalId, expiration));
        } catch (error) {
          // Gone at Graph (expired, removed) or refused as no longer renewable: create a new one
          // below (the old one is removed after), instead of retrying the renewal forever.
          if (!isUnrenewableSubscription(error)) throw error;
          if (!(error instanceof ProviderError && error.code === 'not_found')) {
            log.warn(
              {
                mailboxId: mailbox.id,
                resource: target.resource,
                kind: target.kind,
                ...refusalFields(error),
              },
              'push subscription not renewable; creating a new one',
            );
          }
        }
      }
      if (renewed) {
        values = { expiresAt: renewed.expiration };
      } else {
        const clientState = newSecret();
        const url = `${this.settings.publicUrl}${PUSH_PATHS.graph}`;
        const created = await this.#withGraphValidation(db, () =>
          graph.create({
            resource:
              target.resource === 'mail' ? 'me/messages' : `me/calendars/${target.target}/events`,
            notificationUrl: url,
            lifecycleNotificationUrl: url,
            clientState,
            expiration,
          }),
        );
        values = {
          externalId: created.id,
          secretHash: secretHash(clientState),
          providerResourceId: null,
          expiresAt: created.expiration,
          lastSequence: null,
          lastNotifiedAt: null,
        };
        const old = sameKind?.externalId;
        if (old) retire = () => graph.remove(old);
      }
    } else {
      const google = googleCalendarPushClient(client, base.googleCalendar);
      const token = newSecret();
      const channel = await google.watchEvents(target.target, {
        id: `psb-${randomBytes(18).toString('base64url')}`,
        address: `${this.settings.publicUrl}${PUSH_PATHS.googleCalendar}`,
        token,
        expiration: new Date(now + (this.settings.lifetimeMs?.googleCalendar ?? 7 * DAY)),
      });
      values = {
        externalId: channel.id,
        secretHash: secretHash(token),
        providerResourceId: channel.resourceId,
        expiresAt: channel.expiration,
        lastSequence: null,
        lastNotifiedAt: null,
      };
      const old = sameKind;
      if (old?.externalId && old.providerResourceId) {
        const stop = { id: old.externalId, resourceId: old.providerResourceId };
        retire = () => google.stop(stop);
      }
    }
    const active = {
      kind: target.kind,
      ...values,
      status: 'active' as const,
      errorCode: null,
      failureCount: 0,
    };
    if (row) {
      // A renewal carries only the new expiry: update the row in place.
      await db
        .update(providerSubscriptions)
        .set({ ...active, updatedAt: sql`now()` })
        .where(
          organizationScope(row.organizationId).where(
            providerSubscriptions,
            eq(providerSubscriptions.id, row.id),
          ),
        );
    } else {
      await db.insert(providerSubscriptions).values(
        organizationScope(mailbox.organizationId).values({
          mailboxId: mailbox.id,
          resource: target.resource,
          target: target.target,
          ...active,
        }),
      );
    }
    if (retire) {
      // The replaced subscription stops sending; if this fails it expires on its own, and its
      // notifications no longer match a row.
      await retire().catch((error: unknown) =>
        log.warn(
          { mailboxId: mailbox.id, code: errorCode(error) },
          'old push subscription not stopped',
        ),
      );
    }
    if (!sameKind || sameKind.status !== 'active') {
      log.info(
        { mailboxId: mailbox.id, resource: target.resource, kind: target.kind },
        'push subscription active',
      );
    }
  }

  /**
   * Opens a validation window for a Graph create or renewal: any instance answers the handshake
   * while it is open (`graphNotification`). Graph validates within the call, so a minute is plenty.
   */
  async #withGraphValidation<T>(db: Database, create: () => Promise<T>): Promise<T> {
    const now = this.#now();
    const id = randomUUID();
    await db.delete(pushValidations).where(lt(pushValidations.expiresAt, new Date(now)));
    await db
      .insert(pushValidations)
      .values({ id, echoes: GRAPH_VALIDATION_ECHOES, expiresAt: new Date(now + 60_000) });
    try {
      return await create();
    } finally {
      // A failed cleanup must not hide a create that worked: the row expires in a minute anyway.
      await db
        .delete(pushValidations)
        .where(eq(pushValidations.id, id))
        .catch(() => undefined);
    }
  }

  async #recordFailure(
    db: Database,
    mailbox: MailboxRow,
    target: Target,
    row: Row | undefined,
    error: unknown,
  ): Promise<void> {
    const code = errorCode(error);
    // A live subscription that failed to renew keeps working until it expires.
    const keepActive =
      row?.kind === target.kind &&
      row.status === 'active' &&
      row.expiresAt !== null &&
      row.expiresAt.getTime() > this.#now() &&
      row.errorCode !== 'reauthorization_required';
    // Not watchable: retried after a week, its `expires_at` holding when (a failed row has no
    // subscription to expire).
    const retryAt =
      code === PUSH_NOT_SUPPORTED ? new Date(this.#now() + NOT_SUPPORTED_RETRY_MS) : undefined;
    await db
      .insert(providerSubscriptions)
      .values(
        organizationScope(mailbox.organizationId).values({
          mailboxId: mailbox.id,
          resource: target.resource,
          target: target.target,
          kind: target.kind,
          status: 'failed',
          errorCode: code,
          failureCount: 1,
          ...(retryAt ? { expiresAt: retryAt } : {}),
        }),
      )
      .onConflictDoUpdate({
        target: [
          providerSubscriptions.mailboxId,
          providerSubscriptions.resource,
          providerSubscriptions.target,
        ],
        set: {
          ...(keepActive ? {} : { status: 'failed' as const }),
          ...(retryAt && !keepActive ? { expiresAt: retryAt } : {}),
          errorCode: code,
          failureCount: sql`${providerSubscriptions.failureCount} + 1`,
          updatedAt: sql`now()`,
        },
      });
  }

  /** Stops one subscription at the provider (best effort) and deletes its row. */
  async #remove(
    db: Database,
    mailbox: MailboxRow,
    row: Row,
    log: Log,
    signal: AbortSignal,
  ): Promise<void> {
    // A failed row may still name a live subscription (a renewal that failed): stop it too.
    if (row.externalId) {
      try {
        const client = await this.#client(mailbox, signal);
        const base = this.settings.baseUrls ?? {};
        if (row.kind === 'gmail_watch') {
          // One watch per Gmail account: another workspace that linked the same account keeps it.
          const shared = (await this.#byExternalId(db, 'gmail_watch', row.externalId)).some(
            (other) => other.id !== row.id,
          );
          if (!shared) await gmailPushClient(client, base.gmail).stop();
        } else if (row.kind === 'graph') {
          await graphSubscriptionClient(client, base.graph).remove(row.externalId);
        } else if (row.providerResourceId) {
          await googleCalendarPushClient(client, base.googleCalendar).stop({
            id: row.externalId,
            resourceId: row.providerResourceId,
          });
        }
      } catch (error) {
        if (signal.aborted) throw error;
        // It expires on its own; its notifications no longer match a row.
        log.warn(
          { mailboxId: mailbox.id, kind: row.kind, code: errorCode(error) },
          'push subscription not stopped at the provider',
        );
      }
    }
    await db
      .delete(providerSubscriptions)
      .where(
        organizationScope(row.organizationId).where(
          providerSubscriptions,
          eq(providerSubscriptions.id, row.id),
        ),
      );
  }

  /** Stops and deletes every subscription of a mailbox (removal, before its credential goes). */
  async removeAll(
    db: Database,
    mailbox: MailboxRow,
    log: Log,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<void> {
    for (const row of await this.#rows(db, mailbox)) {
      await this.#remove(db, mailbox, row, log, signal);
    }
  }

  /** Marks expired subscriptions lapsed and queues push jobs mailboxes lost. */
  async sweep(db: Database, log: Log): Promise<void> {
    const now = new Date(this.#now());
    const lapsed = await db
      .update(providerSubscriptions)
      .set({ status: 'lapsed', errorCode: 'expired', updatedAt: sql`now()` })
      .where(
        and(eq(providerSubscriptions.status, 'active'), lte(providerSubscriptions.expiresAt, now)),
      )
      .returning({
        mailboxId: providerSubscriptions.mailboxId,
        resource: providerSubscriptions.resource,
        kind: providerSubscriptions.kind,
      });
    for (const row of lapsed) {
      log.warn(
        { event: 'push_subscription_lapsed', ...row },
        'push subscription lapsed; polling at the normal interval',
      );
    }
    const providers: Array<MailboxRow['provider']> = (['gmail', 'microsoft'] as const).filter(
      (provider) => this.supports(provider),
    );
    if (providers.length === 0) return;
    const orphans = await db
      .select({ id: mailboxes.id, organizationId: mailboxes.organizationId })
      .from(mailboxes)
      .where(
        and(
          inArray(mailboxes.status, [...SYNCABLE]),
          inArray(mailboxes.provider, providers),
          noLiveJob(PUSH_JOB, 'mailboxId', sql`${mailboxes.id}`),
        ),
      );
    for (const mailbox of orphans) {
      await db.transaction((tx) =>
        ensureKeyedJobTx(
          tx,
          PUSH_JOB,
          { field: 'mailboxId', value: mailbox.id },
          mailbox.organizationId,
        ),
      );
    }
  }

  // ---- Notifications -------------------------------------------------------------------------

  /**
   * Accepts one authenticated notification, in one transaction: a sequence (Gmail history id,
   * Google message number) must be newer than the row's, else it is a replay and nothing changes;
   * the row's `last_notified_at` is set; and, unless `queue` is false (Google's `sync` message),
   * the mailbox's `resource` sync is queued `debounceMs` ahead (an earlier queued run is kept).
   * Within the debounce window later notifications only mark the time, so a run already in
   * progress schedules its successor at once. Resolves false when nothing was accepted.
   */
  async #accept(
    db: Database,
    row: Row,
    options: { sequence?: string; queue?: boolean } = {},
  ): Promise<boolean> {
    const now = this.#now();
    const debounce = this.settings.debounceMs ?? 2000;
    const key = `${row.resource}:${row.mailboxId}`;
    const last = this.#queued.get(key);
    const queue = options.queue !== false && (last === undefined || now - last >= debounce);
    const accepted = await db.transaction(async (tx) => {
      const [mailbox] = await tx
        .select({ status: mailboxes.status, services: mailboxes.services })
        .from(mailboxes)
        .where(
          organizationScope(row.organizationId).where(mailboxes, eq(mailboxes.id, row.mailboxId)),
        );
      if (!mailbox || !SYNCABLE.has(mailbox.status)) return false;
      if (row.resource === 'calendar' && !mailbox.services.includes('calendar')) return false;
      const sequence = options.sequence;
      const updated = await tx
        .update(providerSubscriptions)
        .set({
          // Google's `sync` message proves nothing was delivered yet: only the sequence moves.
          ...(options.queue !== false ? { lastNotifiedAt: new Date(now) } : {}),
          ...(sequence !== undefined ? { lastSequence: sequence } : {}),
        })
        .where(
          organizationScope(row.organizationId).where(
            providerSubscriptions,
            eq(providerSubscriptions.id, row.id),
            sequence !== undefined
              ? sql`(${providerSubscriptions.lastSequence} is null or ${providerSubscriptions.lastSequence} < ${sequence}::numeric)`
              : undefined,
          ),
        )
        .returning({ id: providerSubscriptions.id });
      if (updated.length === 0) return false;
      if (queue) {
        await ensureKeyedJobTx(
          tx,
          row.resource === 'mail' ? SYNC_JOB : CALENDAR_JOBS.sync,
          { field: 'mailboxId', value: row.mailboxId },
          row.organizationId,
          { runAt: new Date(now + debounce) },
        );
      }
      return true;
    });
    // Recorded once committed: a failed transaction leaves the window open for a retry.
    if (accepted && queue) {
      this.#queued.set(key, now);
      if (this.#queued.size > 10_000) this.#queued.clear();
    }
    return accepted;
  }

  async #byExternalId(db: Database, kind: PushKind, externalId: string): Promise<Row[]> {
    // Notifications carry no organization: the provider's id is the only key. Every write that
    // follows is scoped by the row's own organization.
    return db
      .select()
      .from(providerSubscriptions)
      .where(
        and(eq(providerSubscriptions.kind, kind), eq(providerSubscriptions.externalId, externalId)),
      );
  }

  /** `POST /v1/push/graph`: the validation handshake, change and lifecycle notifications. */
  async graphNotification(
    db: Database,
    request: { query: URLSearchParams; body: Buffer | undefined },
    log: Log,
  ): Promise<PushReply> {
    const validationToken = request.query.get('validationToken');
    if (validationToken !== null) {
      // Answered only while a subscription is being created (the handshake comes during the
      // create call, on whichever instance Graph reaches), as plain text so it can never render
      // as a page. Each open window echoes at most `GRAPH_VALIDATION_ECHOES` tokens; two
      // handshakes of one create at once wait for each other (`for update`) rather than skip.
      if (validationToken.length > 1024 || /[\p{Cc}<>]/u.test(validationToken)) {
        return { status: 403 };
      }
      const claimed = await db.execute(sql`
        update ${pushValidations} set echoes = echoes - 1
        where id = (
          select id from ${pushValidations}
          where expires_at > ${new Date(this.#now())} and echoes > 0
          order by expires_at
          limit 1
          for update
        )
        returning id`);
      if ((claimed as { rows: unknown[] }).rows.length === 0) return { status: 403 };
      return { status: 200, body: validationToken, contentType: 'text/plain; charset=utf-8' };
    }
    let items: unknown[];
    try {
      const parsed = JSON.parse(request.body?.toString('utf8') ?? '') as { value?: unknown };
      if (!Array.isArray(parsed.value) || parsed.value.length === 0 || parsed.value.length > 1000) {
        return { status: 400 };
      }
      items = parsed.value;
    } catch {
      return { status: 400 };
    }
    const ids = [
      ...new Set(
        items.flatMap((raw) => {
          const id = (raw as { subscriptionId?: unknown } | null)?.subscriptionId;
          return typeof id === 'string' && id.length <= 256 ? [id] : [];
        }),
      ),
    ];
    // A batch names a handful of our subscriptions at most.
    if (ids.length > 100) return { status: 400 };
    const rows =
      ids.length === 0
        ? []
        : await db
            .select()
            .from(providerSubscriptions)
            .where(
              and(
                eq(providerSubscriptions.kind, 'graph'),
                inArray(providerSubscriptions.externalId, ids),
              ),
            );
    const byId = new Map(rows.map((row) => [row.externalId, row]));
    let authenticated = 0;
    for (const raw of items) {
      const item = (raw ?? {}) as Record<string, unknown>;
      const { subscriptionId, clientState } = item;
      if (typeof subscriptionId !== 'string' || typeof clientState !== 'string') continue;
      if (subscriptionId.length > 256 || clientState.length > 256) continue;
      const row = byId.get(subscriptionId);
      if (!row || !secretMatches(clientState, row.secretHash)) continue;
      authenticated += 1;
      const resourceData = (item.resourceData ?? {}) as Record<string, unknown>;
      const fingerprint = JSON.stringify([
        subscriptionId,
        item.changeType,
        item.lifecycleEvent,
        item.resource,
        resourceData['@odata.etag'],
        item.subscriptionExpirationDateTime,
      ]);
      if (this.#seen.has(fingerprint, this.#now())) continue;
      const lifecycle = item.lifecycleEvent;
      if (lifecycle === 'reauthorizationRequired' || lifecycle === 'subscriptionRemoved') {
        await this.#lifecycle(db, row, lifecycle, log);
      }
      if (lifecycle !== 'reauthorizationRequired') await this.#accept(db, row);
      this.#seen.add(fingerprint, this.#now());
    }
    // Nothing authenticated: refused (and nothing happened).
    if (authenticated === 0) return { status: 403 };
    return { status: 202 };
  }

  async #lifecycle(
    db: Database,
    row: Row,
    event: 'reauthorizationRequired' | 'subscriptionRemoved',
    log: Log,
  ): Promise<void> {
    log.info({ mailboxId: row.mailboxId, resource: row.resource, event }, 'push lifecycle event');
    await db.transaction(async (tx) => {
      await tx
        .update(providerSubscriptions)
        .set(
          event === 'subscriptionRemoved'
            ? { status: 'lapsed', errorCode: 'removed', updatedAt: sql`now()` }
            : { errorCode: 'reauthorization_required', updatedAt: sql`now()` },
        )
        .where(
          organizationScope(row.organizationId).where(
            providerSubscriptions,
            eq(providerSubscriptions.id, row.id),
          ),
        );
      await ensureKeyedJobTx(
        tx,
        PUSH_JOB,
        { field: 'mailboxId', value: row.mailboxId },
        row.organizationId,
      );
    });
  }

  /** `POST /v1/push/gmail`: a Pub/Sub push of Gmail's `{emailAddress, historyId}`. */
  async gmailNotification(
    db: Database,
    request: { authorization: string | undefined; body: Buffer | undefined },
    log: Log,
  ): Promise<PushReply> {
    if (!this.#verifier) return { status: 404 };
    const bearer = /^Bearer ([^\s]+)$/i.exec(request.authorization ?? '')?.[1];
    if (!bearer) return { status: 401 };
    const verified = await this.#verifier.verify(bearer);
    if (!verified.ok) {
      this.#refusals.warn(log, this.#now(), verified.reason, 'Gmail push refused');
      return { status: 401 };
    }
    let emailAddress: string;
    let historyId: bigint;
    try {
      const envelope = JSON.parse(request.body?.toString('utf8') ?? '') as {
        message?: { data?: unknown };
      };
      const data = envelope.message?.data;
      if (typeof data !== 'string' || data.length > 4096) return { status: 400 };
      const payload = JSON.parse(Buffer.from(data, 'base64').toString('utf8')) as {
        emailAddress?: unknown;
        historyId?: unknown;
      };
      if (typeof payload.emailAddress !== 'string' || payload.emailAddress.length > 320) {
        return { status: 400 };
      }
      const raw = payload.historyId;
      const id = typeof raw === 'string' || typeof raw === 'number' ? String(raw) : '';
      if (!/^\d{1,30}$/.test(id)) return { status: 400 };
      emailAddress = payload.emailAddress.toLowerCase();
      historyId = BigInt(id);
    } catch {
      return { status: 400 };
    }
    // An address without a subscription here (unlinked since): acknowledged, nothing happens,
    // so Pub/Sub stops retrying it.
    // Only a newer history id counts: a replayed or out-of-order message changes nothing.
    for (const row of await this.#byExternalId(db, 'gmail_watch', emailAddress)) {
      await this.#accept(db, row, { sequence: historyId.toString() });
    }
    return { status: 204 };
  }

  /** `POST /v1/push/google-calendar`: a Google Calendar channel notification (headers only). */
  async googleCalendarNotification(
    db: Database,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<PushReply> {
    const header = (name: string) => {
      const value = headers[name];
      return typeof value === 'string' ? value : undefined;
    };
    const channelId = header('x-goog-channel-id');
    const token = header('x-goog-channel-token');
    const resourceId = header('x-goog-resource-id');
    const state = header('x-goog-resource-state');
    const number = header('x-goog-message-number');
    if (!channelId || !token || channelId.length > 128 || token.length > 256) {
      return { status: 403 };
    }
    if (!resourceId || !state || !number || !/^\d{1,30}$/.test(number)) return { status: 400 };
    const row = (await this.#byExternalId(db, 'google_channel', channelId))[0];
    if (!row || !secretMatches(token, row.secretHash) || row.providerResourceId !== resourceId) {
      return { status: 403 };
    }
    // A replay changes nothing; the `sync` message only announces the channel.
    await this.#accept(db, row, { sequence: number, queue: state !== 'sync' });
    return { status: 200 };
  }

  // ---- Capability ----------------------------------------------------------------------------

  async capability(
    db: Database,
    mailboxIds: readonly Id<'mbx'>[],
    organizationId: Id<'org'>,
  ): Promise<PushCapabilityValue> {
    const counts = { mail: 0, calendar: 0 };
    if (mailboxIds.length > 0) {
      const rows = await db
        .select({
          resource: providerSubscriptions.resource,
          mailboxId: providerSubscriptions.mailboxId,
        })
        .from(providerSubscriptions)
        .where(
          organizationScope(organizationId).where(
            providerSubscriptions,
            inArray(providerSubscriptions.mailboxId, [...mailboxIds]),
            eq(providerSubscriptions.status, 'active'),
            gt(providerSubscriptions.expiresAt, new Date(this.#now())),
          ),
        );
      for (const resource of ['mail', 'calendar'] as const) {
        counts[resource] = new Set(
          rows.filter((row) => row.resource === resource).map((row) => row.mailboxId),
        ).size;
      }
    }
    return {
      version: 1,
      mail: { gmail: this.gmailEnabled, microsoft: this.graphEnabled },
      calendar: { google: this.googleCalendarEnabled, microsoft: this.graphEnabled },
      active: counts,
    };
  }
}
