// SPDX-License-Identifier: AGPL-3.0-only

// The sync engine: one job per mailbox (`mail.sync`, key `mail.sync:<mailboxId>`) that runs a
// bounded slice of work and schedules its successor.
//
// A mailbox goes through these phases (kept in the mailbox-level sync state's backfill_state):
//
// 1. init: folders, and the change cursor taken *before* any listing (Gmail historyId; IMAP
//    UIDNEXT/HIGHESTMODSEQ per folder). Graph takes its per-folder delta links after first paint.
// 2. first paint: the newest 50 Inbox threads (a few Inbox pages at most), committed and emitted
//    before any other folder or body work.
// 3. listing: a newest-first metadata listing over the lookback window (Gmail mailbox-wide, Graph
//    and IMAP per folder), one page per small transaction, resumable from its page token. Each
//    page also walks the local messages in its time range, newest first by (time, id), a bounded
//    page at a time from a stored position, and collects "sweep candidates": those the listing
//    did not return. Candidates are re-fetched in batches, at the latest when the listing ends;
//    whatever the provider no longer has (in that folder) is removed. The same listing is the
//    reconcile pass after a cursor expires, so bodies and app data survive an expiry.
// 4. incremental: polling from the cursors (default every 60 s), then body prefetch for the
//    newest 30 days as the lowest-priority step.
//
// A run has a time budget and every kind of work gets a turn in it, so none can starve another.
// Inbox is polled first in every run, so its mail stays the freshest. The other folders are
// polled in passes: the position of the pass is stored before each folder, so the next run
// continues behind it after a budget that ran out, a failing folder or a restart. Polling holds
// a share of the budget; listings and bodies get what is left. However little is left, a run
// polls one more folder, takes one listing step and fetches one body: a run can overrun its
// budget by those few requests, and a provider slow enough to use it all up still sees progress.
// A folder that fails is one folder's problem: the run finishes its other work and then counts
// as failed. Errors about the whole mailbox (credentials, throttling, network) end it at once.
//
// Every write goes through `writeBatch` (one provider page or about ten bodies per transaction)
// and is followed by an event-hub notification, so clients pull changes per batch.
import type { Database, Transaction } from '@cophrase/db';
import { latestSeq, writeBatch } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import {
  ProviderError,
  type MailAdapter,
  type ProviderAttachment,
  type ProviderChange,
  type ProviderFolder,
  type ProviderMessage,
  type ProviderRefusal,
} from '@cophrase/mail-providers';
import { and, desc, eq, gte, isNull, notInArray, sql } from 'drizzle-orm';
import type { BlobCache } from '../blob-cache.ts';
import type { CredentialProvider } from '../credentials.ts';
import type { MailboxRow } from '../mappers.ts';
import {
  applyFlagUpdates,
  attachmentsByContentId,
  chunk,
  clearFolderMemberships,
  deleteMessages,
  deleteUnplacedMessages,
  getSyncState,
  listIdentities,
  mailboxSyncState,
  recomputeLabelThreads,
  removeFolders,
  removePlacements,
  removePlacementsByUid,
  saveSyncState,
  setAttachmentBlobKeys,
  setFolderUidValidity,
  setMailboxStatus,
  storeListedAttachments,
  updateCoverage,
  upsertBodies,
  upsertFolders,
  upsertMessages,
  type UpsertMessagesResult,
  type MailboxRef,
  type SyncStatePatch,
} from '../repository.ts';
import { missingInlineParts } from '../inline-parts.ts';
import { labels, mailboxes, messageBodies, messages, syncStates } from '../schema.ts';
import { archiveBlocked } from '../senders/block.ts';
import { afterMessagesStored, type BlockedThreads } from '../senders/ingest.ts';
import { onDraftMessage, type DomainEventSink } from '../hooks.ts';
import {
  abortableFetch,
  credentialSource,
  currentLane,
  currentSignal,
  MAX_RETRY_AFTER_MS,
  runSignal,
  CredentialFailure,
  credentialReplacedSince,
  DEFAULT_BUCKETS,
  DEFAULT_CALENDAR_BUCKETS,
  createRequestGate,
  defaultCreateAdapter,
  GMAIL_QUOTA,
  instrument,
  type AdapterSettings,
  type CreateAdapter,
} from './adapters.ts';
import { isPerMinuteQuota, QuotaWindow, type QuotaWindowOptions } from './quota-window.ts';
import { TokenBucket } from './token-bucket.ts';
import type { RequestGate } from '@cophrase/mail-providers';

/** The provider API a bucket or gate paces: mail, or the same account's calendar. */
export type SyncApi = 'mail' | 'calendar';

const DAY_MS = 86_400_000;
/** The share of the run budget Inbox polling gets, and then the other folders. */
const POLL_SHARE = 0.25;
/** Most rounds of one folder's changes in a turn. */
const MAX_POLL_ROUNDS = 50;
/** Local messages a listing reads per query when it walks them. */
const LOCAL_PAGE_SIZE = 500;
/** Sweep candidates are re-fetched from this many on, so a listing's state stays small. */
const MAX_CANDIDATES = 500;
/** Candidates per re-fetch and transaction. */
const SWEEP_BATCH_SIZE = 100;
/** First-paint pages at most (a mailbox of long threads stops short of the thread target). */
const FIRST_PAINT_MAX_PAGES = 4;

export interface SyncEngineOptions {
  credentials: CredentialProvider;
  /** Adapter settings (fetch, base URLs, the IMAP host policy). */
  adapters?: AdapterSettings;
  /** Replaces adapter construction entirely (tests). */
  createAdapter?: CreateAdapter;
  /** Incremental poll interval. Default 60 s. */
  pollIntervalMs?: number;
  /** Bodies are prefetched for messages newer than this. Default 30 days. */
  bodyPrefetchDays?: number;
  /** Messages per listing page and transaction (max 100). Default 100. */
  pageSize?: number;
  /** Inbox messages in the first-paint page. Default 50. */
  firstPaintSize?: number;
  /** Bodies per transaction. Default 10. */
  bodyBatchSize?: number;
  /** Work per job run before it yields to other jobs. Default 20 s. */
  runBudgetMs?: number;
  /** Per-provider token buckets. */
  buckets?: Partial<typeof DEFAULT_BUCKETS>;
  /** Calendar buckets where the calendar API has its own quota (Google Calendar). */
  calendarBuckets?: Partial<typeof DEFAULT_CALENDAR_BUCKETS>;
  /** Gmail's per-minute quota ledger per mailbox (see `GMAIL_QUOTA`); `false` turns it off. */
  gmailQuota?: Partial<QuotaWindowOptions> | false;
  /** Inline parts that come with prefetched bodies are cached here. */
  blobCache?: BlobCache;
  /** Consecutive failed runs before the mailbox shows `error`. Default 5. */
  errorThreshold?: number;
  now?: () => number;
}

/** Called after each committed batch with the organization's latest change seq. */
export type NotifyChanges = (organizationId: Id<'org'>, seq: string) => void;

export interface RunOptions {
  signal?: AbortSignal;
  notify?: NotifyChanges;
  log?: {
    warn: (obj: object, message?: string) => void;
    debug?: (obj: object, message?: string) => void;
  };
}

/** What a run leaves to do: `delayMs` until the next run, or null for none. */
export interface RunResult {
  delayMs: number | null;
  /** The run finished its work: `delayMs` is the poll interval (push may lengthen it). */
  idle?: boolean;
}

/** A local message in the listing's walk order: newest first, by time and then ID. */
interface LocalPosition {
  /** The database's own text for the time, so comparing it again loses no precision. */
  date: string;
  id: string;
}

interface ListingState {
  mode: 'backfill' | 'reconcile';
  pageToken: string | null;
  /** Upper bound (inclusive) of the next page's time range; null before the first page. */
  upper: string | null;
  /** Local provider IDs the listing has not returned so far; re-checked in batches. */
  candidates: string[];
  pages: number;
  /** The last local message walked. Independent of the provider's page token. */
  position?: LocalPosition | null;
  /** The local walk the last page still owes: down to `lower`, leaving out what it listed. */
  walk?: { lower: string; listed: string[] } | null;
}

type Phase = 'init' | 'cursors' | 'first_paint' | 'listing' | 'incremental';

interface MailboxProgress {
  phase: Phase;
  /** Gmail only: the mailbox-wide listing. */
  listing?: ListingState | null;
  /**
   * Bumped by `mail.mailbox.resync`. A run that started under an older generation may not
   * write anything, so it cannot put back the cursor or listing a resync cleared.
   */
  generation?: number;
  /** Bodies the provider failed to return: provider ID → earliest retry (ISO time). */
  bodySkips?: Record<string, string>;
  /** Folder providers: the last folder the polling pass got to; absent between passes. */
  pollAfter?: Id<'lbl'> | null;
}

/** The next run after a failure of a credential a re-link has already replaced. */
const REPLACED_CREDENTIAL_DELAY_MS = 2000;

/** How long a body that failed to fetch is skipped by prefetch. */
const BODY_RETRY_MS = 6 * 3_600_000;
/** Most remembered body failures; the oldest are forgotten (and retried) first. */
const MAX_BODY_SKIPS = 1000;

interface FolderProgress {
  listing: ListingState | null;
}

interface FolderLabel {
  id: Id<'lbl'>;
  providerId: string;
  systemId: string | null;
  uidvalidity: string | null;
}

interface Run {
  db: Database;
  mailbox: MailboxRow;
  ref: MailboxRef;
  adapter: MailAdapter;
  /** Graph and IMAP sync per folder; Gmail per mailbox. */
  folderModel: boolean;
  target: Date;
  deadline: number;
  signal: AbortSignal;
  notify: NotifyChanges | undefined;
  /** The resync generation the run started under. */
  generation: number;
  /** Threads blocked senders started, archived once their batch committed (senders/). */
  blocked: BlockedThreads[];
  poll: PollProgress;
  log: RunOptions['log'];
}

/** How far a run's incremental polling got. */
interface PollProgress {
  foldersRefreshed: boolean;
  /** Inbox (Gmail: the mailbox) has no more changes for now. */
  caughtUp: boolean;
  /** The pass over the other folders reached its end. */
  passDone: boolean;
  /** Work polling found for the next run: a folder with more changes, an expired cursor. */
  backlog: boolean;
  /** The first folder's failure: the run's result once its other work is done. */
  failure: Error | null;
}

function newListing(mode: ListingState['mode']): ListingState {
  return { mode, pageToken: null, upper: null, candidates: [], pages: 0 };
}

function asProgress(value: unknown): MailboxProgress {
  if (value && typeof value === 'object' && 'phase' in value) return value as MailboxProgress;
  return { phase: 'init' };
}

function asFolderProgress(value: unknown): FolderProgress {
  if (value && typeof value === 'object' && 'listing' in value) return value as FolderProgress;
  return { listing: null };
}

function rowsOf<T>(result: unknown): T[] {
  return (result as { rows: T[] }).rows;
}

/** Thrown inside a run when the mailbox was removed (or the engine closed) meanwhile. */
class MailboxGone extends Error {}

/** Thrown inside a run when a resync started a new generation: the successor starts over. */
class RunSuperseded extends Error {}

interface CachedAdapter {
  adapter: MailAdapter;
  abort: AbortController;
}

export class SyncEngine {
  readonly #options: SyncEngineOptions;
  readonly #createAdapter: CreateAdapter;
  readonly #adapters = new Map<Id<'mbx'>, Promise<CachedAdapter>>();
  readonly #buckets = new Map<string, TokenBucket>();
  readonly #gates = new Map<string, RequestGate>();
  /**
   * Gmail's per-minute quota ledgers (mail only: Google Calendar has its own quota), one per
   * Google account (`gmail:<account key>`): Gmail's per-user quota is the account's, so every
   * mailbox linked to the same account (several people, or older copies in other workspaces)
   * shares one budget.
   */
  readonly #quotas = new Map<string, QuotaWindow>();
  /** Which ledger each mailbox reports into. */
  readonly #quotaKeys = new Map<Id<'mbx'>, string>();
  readonly #running = new Set<Id<'mbx'>>();
  readonly #now: () => number;
  #closed = false;
  /** The mail module's domain-event sink (per server instance), set when it attaches. */
  #domainEvents: DomainEventSink | undefined;

  constructor(options: SyncEngineOptions) {
    this.#options = options;
    this.#createAdapter = options.createAdapter ?? defaultCreateAdapter(options.adapters ?? {});
    this.#now = options.now ?? Date.now;
  }

  /** Where ingest writes domain events; none: no events (a server without a consumer). */
  setDomainEvents(sink: DomainEventSink | undefined): void {
    this.#domainEvents = sink;
  }

  get credentials(): CredentialProvider {
    return this.#options.credentials;
  }

  /** Whether a sync run for the mailbox is in progress in this process. */
  isRunning(mailboxId: Id<'mbx'>): boolean {
    return this.#running.has(mailboxId);
  }

  /** The mailbox's (mail) token bucket if one exists already (sync or a fetch has used it). */
  existingBucket(mailboxId: Id<'mbx'>): TokenBucket | undefined {
    return this.#buckets.get(mailboxId);
  }

  /** The mailbox's quota ledger if one exists already (Gmail). */
  existingQuota(mailboxId: Id<'mbx'>): QuotaWindow | undefined {
    const key = this.#quotaKeys.get(mailboxId);
    return key === undefined ? undefined : this.#quotas.get(key);
  }

  /**
   * The mailbox's per-minute quota ledger for Gmail's mail API (null for other providers or when
   * turned off). Google Calendar requests never report into it: a separate API and quota.
   */
  quota(
    mailbox: Pick<MailboxRow, 'id' | 'provider'> & Partial<Pick<MailboxRow, 'accountKey'>>,
  ): QuotaWindow | null {
    if (mailbox.provider !== 'gmail' || this.#options.gmailQuota === false) return null;
    const key = `gmail:${mailbox.accountKey ?? mailbox.id}`;
    this.#quotaKeys.set(mailbox.id, key);
    let quota = this.#quotas.get(key);
    if (!quota) {
      quota = new QuotaWindow({ ...GMAIL_QUOTA, ...this.#options.gmailQuota, now: this.#now });
      this.#quotas.set(key, quota);
    }
    return quota;
  }

  /**
   * The mailbox's token bucket for an API. `calendar`: Google Calendar has its own quota, so a
   * Gmail mailbox gets a second bucket; Graph calendar shares the mail bucket (one Outlook limit
   * per mailbox). An IMAP mailbox's calendar is a CalDAV server: its own bucket.
   */
  bucket(mailbox: Pick<MailboxRow, 'id' | 'provider'>, api: SyncApi = 'mail'): TokenBucket {
    const own = api === 'calendar' && mailbox.provider !== 'microsoft';
    const key = own ? `${mailbox.id}:calendar` : mailbox.id;
    let bucket = this.#buckets.get(key);
    if (!bucket) {
      const calendarBuckets = { ...DEFAULT_CALENDAR_BUCKETS, ...this.#options.calendarBuckets };
      const settings = own
        ? mailbox.provider === 'gmail'
          ? calendarBuckets.gmail
          : calendarBuckets.caldav
        : { ...DEFAULT_BUCKETS, ...this.#options.buckets }[mailbox.provider];
      bucket = new TokenBucket(settings);
      this.#buckets.set(key, bucket);
    }
    return bucket;
  }

  /**
   * The mailbox's request gate for an API, kept across adapter rebuilds. Graph: one gate for
   * mail and calendar (four requests in flight per app and mailbox); Gmail and Google Calendar
   * have separate limits, so separate gates. IMAP mail has none (one connection); an IMAP
   * mailbox's CalDAV calendar has its own.
   */
  requestGate(mailbox: Pick<MailboxRow, 'id' | 'provider'>, api: SyncApi = 'mail'): RequestGate {
    if (mailbox.provider === 'imap' && api !== 'calendar') {
      throw new Error('IMAP mailboxes have no request gate');
    }
    const key =
      api === 'calendar' && mailbox.provider !== 'microsoft'
        ? `${mailbox.id}:calendar`
        : mailbox.id;
    let gate = this.#gates.get(key);
    if (!gate) {
      gate = createRequestGate(mailbox.provider);
      this.#gates.set(key, gate);
    }
    return gate;
  }

  /** The mailbox's adapter (cached; IMAP keeps its connection between runs). */
  async adapterFor(db: Database, mailbox: MailboxRow): Promise<MailAdapter> {
    if (this.#closed) throw new MailboxGone('engine closed');
    let entry = this.#adapters.get(mailbox.id);
    if (!entry) {
      entry = this.#buildAdapter(db, mailbox);
      this.#adapters.set(mailbox.id, entry);
      entry.catch(() => this.#adapters.delete(mailbox.id));
    }
    return (await entry).adapter;
  }

  async #buildAdapter(db: Database, mailbox: MailboxRow): Promise<CachedAdapter> {
    const abort = new AbortController();
    const { source, kind, scopes, smtp, generation } = await credentialSource(
      this.#options.credentials,
      mailbox.id,
    );
    const baseFetch = this.#options.adapters?.fetch ?? globalThis.fetch.bind(globalThis);
    const raw = this.#createAdapter(mailbox, {
      credentials: source,
      fetch: abortableFetch(baseFetch, abort.signal),
      ...(scopes !== undefined ? { scopes } : {}),
      ...(smtp ? { smtp } : {}),
      // Graph: the gate its calendar adapter shares; Gmail: kept across rebuilds.
      ...(mailbox.provider !== 'imap' ? { gate: this.requestGate(mailbox) } : {}),
      // Every throttled read (sync's, mostly) slows the mailbox's sync lane (AIMD).
      onRateLimited: () => this.bucket(mailbox).throttled('background'),
      // Gmail reads take a token per HTTP request: a listing's fan-out of `messages.get` is
      // paced by the bucket instead of bursting. Every request's quota units go into the
      // mailbox's per-minute ledger; sync's reads wait there while the window is at sync's limit
      // (the reserve stays free for writes, drafts and sends, which never wait on it).
      ...(mailbox.provider === 'gmail'
        ? {
            beforeRequest: async (units: number) => {
              const signal = currentSignal(abort.signal);
              const lane = currentLane();
              await this.bucket(mailbox).take(1, signal, lane);
              const quota = this.quota(mailbox);
              if (quota && lane === 'background') await quota.takeSync(units, signal);
              else quota?.record(units);
            },
            onRequest: (units: number) => this.quota(mailbox)?.record(units),
            onRefusal: (refusal: ProviderRefusal) => {
              const quota = this.quota(mailbox);
              if (!quota || !isPerMinuteQuota(refusal.quotaLimit)) return;
              // The estimate comes down to what the window held, and sync waits until old
              // requests have left it (the ledger knows when), not a fixed time.
              const wait = quota.refused(refusal.quotaLimitValue);
              if (wait > 0) this.bucket(mailbox).pause(wait, 'background');
            },
          }
        : {}),
    });
    if (raw.seedIdentities) {
      // IMAP: the engine's stored Message-ID ↔ (folder, UID) map keeps identities stable.
      let cursor: string | null = null;
      do {
        const page = await listIdentities(db, mailbox.id, cursor);
        raw.seedIdentities(
          page.entries.map((entry) => ({
            providerMessageId: entry.providerMessageId,
            folderProviderId: entry.folderProviderId,
            ...(entry.uidValidity ? { uidValidity: entry.uidValidity } : {}),
            ...(entry.uid !== null ? { uid: String(entry.uid) } : {}),
          })),
        );
        cursor = page.next;
      } while (cursor);
    }
    const adapter = instrument(raw, {
      mailboxId: mailbox.id,
      bucket: this.bucket(mailbox),
      credentials: this.#options.credentials,
      authKind: kind,
      generation,
      signal: abort.signal,
      readsPaced: mailbox.provider === 'gmail',
    });
    return { adapter, abort };
  }

  /** Aborts in-flight provider calls of a mailbox and drops its adapter (removal, re-link). */
  async dropAdapter(mailboxId: Id<'mbx'>): Promise<void> {
    const entry = this.#adapters.get(mailboxId);
    this.#adapters.delete(mailboxId);
    if (!entry) return;
    const cached = await entry.catch(() => null);
    if (!cached) return;
    cached.abort.abort(new MailboxGone('mailbox adapter dropped'));
    await cached.adapter.close().catch(() => undefined);
  }

  /** Forgets a purged mailbox's buckets and gates (mail and calendar) after its adapter. */
  async forgetMailbox(mailboxId: Id<'mbx'>): Promise<void> {
    await this.dropAdapter(mailboxId);
    for (const key of [mailboxId, `${mailboxId}:calendar`]) {
      this.#buckets.delete(key);
      this.#gates.delete(key);
    }
    // The account's ledger stays while another mailbox of the same account reports into it.
    const quotaKey = this.#quotaKeys.get(mailboxId);
    this.#quotaKeys.delete(mailboxId);
    if (quotaKey !== undefined && ![...this.#quotaKeys.values()].includes(quotaKey)) {
      this.#quotas.delete(quotaKey);
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    await Promise.all([...this.#adapters.keys()].map((id) => this.dropAdapter(id)));
  }

  // ---------------------------------------------------------------------------------------
  // One run

  /** Runs one bounded slice of a mailbox's sync. */
  async syncMailbox(
    db: Database,
    mailboxId: Id<'mbx'>,
    options: RunOptions = {},
  ): Promise<RunResult> {
    if (this.#running.has(mailboxId)) return { delayMs: null };
    this.#running.add(mailboxId);
    const signal = options.signal ?? new AbortController().signal;
    try {
      return await runSignal.run(signal, () =>
        this.#syncMailbox(db, mailboxId, { ...options, signal }),
      );
    } finally {
      this.#running.delete(mailboxId);
    }
  }

  async #syncMailbox(db: Database, mailboxId: Id<'mbx'>, options: RunOptions): Promise<RunResult> {
    const mailbox = await loadMailbox(db, mailboxId);
    if (!mailbox || !SYNCABLE.has(mailbox.status)) return { delayMs: null };
    const ref: MailboxRef = { id: mailbox.id, organizationId: mailbox.organizationId };
    const signal = options.signal ?? new AbortController().signal;
    const poll = this.#options.pollIntervalMs ?? 60_000;
    let run: Run | undefined;
    try {
      const adapter = await this.adapterFor(db, mailbox);
      const state = await mailboxSyncState(db, ref);
      run = {
        db,
        mailbox,
        ref,
        adapter,
        folderModel: mailbox.provider !== 'gmail',
        target: mailbox.syncTargetSince,
        deadline: this.#now() + (this.#options.runBudgetMs ?? 20_000),
        signal,
        notify: options.notify,
        generation: asProgress(state?.backfillState).generation ?? 0,
        blocked: [],
        poll: {
          foldersRefreshed: false,
          caughtUp: false,
          passDone: false,
          backlog: false,
          failure: null,
        },
        log: options.log,
      };
      if (mailbox.status === 'connecting')
        await this.#write(run, (tx) => setStatusUnlessHeld(tx, ref, 'syncing'));
      const more = await this.#runPhases(run);
      if (run.poll.failure) throw run.poll.failure;
      await this.#recordSuccess(run, more);
      return more ? { delayMs: 0 } : { delayMs: poll, idle: true };
    } catch (error) {
      if (signal.aborted && !(error instanceof MailboxGone)) throw error; // runner stopping
      if (error instanceof RunSuperseded) return { delayMs: 0 };
      if (error instanceof MailboxGone || (await isRemoving(db, mailboxId)))
        return { delayMs: null };
      return this.#recordFailure(db, ref, error, options);
    }
  }

  async #runPhases(run: Run): Promise<boolean> {
    let progress = asProgress((await mailboxSyncState(run.db, run.ref))?.backfillState);
    const save = async (next: MailboxProgress, patch: SyncStatePatch = {}) => {
      progress = next;
      await this.#write(run, (tx) => this.#saveProgress(tx, run, next, patch));
    };

    if (progress.phase === 'init') {
      await this.#refreshFolders(run);
      if (run.folderModel) {
        await save(
          { phase: run.mailbox.provider === 'imap' ? 'cursors' : 'first_paint' },
          { status: 'backfilling' },
        );
      } else {
        const cursor = await run.adapter.getStartCursor();
        await save({ phase: 'first_paint' }, { cursor, status: 'backfilling' });
      }
    }
    if (progress.phase === 'cursors' && run.mailbox.provider === 'imap') {
      await this.#ensureFolderStates(run);
      await save({ phase: 'first_paint' });
    }
    if (progress.phase === 'first_paint') {
      await this.#firstPaint(run);
      if (run.mailbox.provider === 'microsoft') await save({ phase: 'cursors' });
      else
        await save({ phase: 'listing', listing: run.folderModel ? null : newListing('backfill') });
    }
    if (progress.phase === 'cursors') {
      // Graph: delta links per folder, after the first paint.
      if (!(await this.#ensureFolderStates(run))) return true;
      await save({ phase: 'listing' });
    }

    // Incremental changes first, so new mail shows up while a long listing is still running.
    // Polling gets a share of the budget here; what it did not finish goes on after the bodies.
    await this.#incremental(run);
    // An expired cursor turned into a reconcile listing.
    progress = asProgress((await mailboxSyncState(run.db, run.ref))?.backfillState);

    // Listings (initial backfill or reconcile after a cursor expired).
    if (!run.folderModel) {
      let listing = progress.listing ?? null;
      let steps = 0;
      while (listing && (steps++ === 0 || !this.#outOfTime(run))) {
        listing = await this.#listingStep(run, null, listing, async (next) => {
          await save({ ...progress, listing: next });
        });
      }
      if (listing) return true;
    } else {
      let steps = 0;
      for (const folder of await this.#foldersInOrder(run)) {
        const state = await getSyncState(run.db, run.ref, { folderId: folder.id });
        let listing = asFolderProgress(state?.backfillState).listing;
        while (listing && (steps++ === 0 || !this.#outOfTime(run))) {
          listing = await this.#listingStep(run, folder, listing, async (next, done) => {
            await this.#write(run, (tx) =>
              saveSyncState(
                tx,
                run.ref,
                { folderId: folder.id },
                {
                  backfillState: { listing: next } satisfies FolderProgress,
                  ...(done ? { status: 'incremental' } : {}),
                },
              ),
            );
          });
        }
        if (listing) return true;
      }
    }
    if (progress.phase !== 'incremental') {
      await save(
        { phase: 'incremental', listing: null },
        { status: 'incremental', metadataSince: run.target },
      );
    } else if (
      !run.folderModel &&
      (await mailboxSyncState(run.db, run.ref))?.status !== 'incremental'
    ) {
      await this.#write(run, (tx) => saveSyncState(tx, run.ref, {}, { status: 'incremental' }));
    }
    if (run.folderModel) await this.#updateFolderCoverage(run);

    // Lowest priority: bodies for the newest days.
    const bodiesLeft = await this.#prefetchBodies(run);
    while (!(run.poll.caughtUp && run.poll.passDone) && !this.#outOfTime(run)) {
      await this.#incremental(run);
    }
    return bodiesLeft || !run.poll.caughtUp || !run.poll.passDone || run.poll.backlog;
  }

  /** Writes the mailbox-level progress, keeping the generation and what other steps own. */
  async #saveProgress(
    tx: Transaction,
    run: Run,
    next: MailboxProgress,
    patch: SyncStatePatch = {},
  ): Promise<void> {
    const current = asProgress((await mailboxSyncState(tx, run.ref))?.backfillState);
    const { bodySkips: _ignored, pollAfter: _position, ...rest } = next;
    const value: MailboxProgress = {
      ...rest,
      generation: run.generation,
      ...(current.bodySkips ? { bodySkips: current.bodySkips } : {}),
      ...(current.pollAfter ? { pollAfter: current.pollAfter } : {}),
    };
    await saveSyncState(tx, run.ref, {}, { ...patch, backfillState: value });
  }

  /**
   * Inside every write: the run still owns the mailbox. Locks the mailbox-level sync state and
   * the mailbox, so a concurrent remove or resync is either fully before or fully after. The
   * mailbox lock is `no key update`: it still excludes status changes, but not the `key share`
   * locks that inserts referencing the mailbox take (a triage command's write-back ops), which
   * would otherwise deadlock with a command holding the message rows this write wants.
   */
  async #guard(tx: Transaction, run: Run): Promise<void> {
    const [row] = rowsOf<{ generation: string | null; status: string }>(
      await tx.execute(sql`
        select s.backfill_state->>'generation' as generation, m.status
        from mail.sync_states s join mail.mailboxes m on m.id = s.mailbox_id
        where s.mailbox_id = ${run.ref.id} and s.resource = 'mail' and s.folder_id is null
        for no key update of s, m`),
    );
    if (!row || row.status === 'removing') throw new MailboxGone('mailbox removed');
    if (Number(row.generation ?? 0) !== run.generation) throw new RunSuperseded('resync');
  }

  #outOfTime(run: Run, until: number = run.deadline): boolean {
    if (run.signal.aborted) throw run.signal.reason ?? new Error('aborted');
    return this.#now() >= until;
  }

  /** One small background write transaction, then a change notification. */
  async #write<T>(run: Run, fn: (tx: Transaction) => Promise<T>, label = 'mail.sync'): Promise<T> {
    // A run whose lease is gone writes nothing more: a new claim may already be running.
    if (run.signal.aborted) throw run.signal.reason ?? new Error('aborted');
    const result = await writeBatch(
      run.db,
      async (tx) => {
        await this.#guard(tx, run);
        return fn(tx);
      },
      { label },
    );
    if (run.notify)
      run.notify(run.ref.organizationId, await latestSeq(run.db, run.ref.organizationId));
    return result;
  }

  async #recordSuccess(run: Run, more: boolean): Promise<void> {
    const state = await mailboxSyncState(run.db, run.ref);
    const patch: SyncStatePatch = {};
    if (state?.errorCode) patch.errorCode = null;
    if (state?.failureCount) patch.failureCount = 0;
    if (!more || state?.lastSyncedAt === null || state?.lastSyncedAt === undefined) {
      patch.lastSyncedAt = new Date(this.#now());
    }
    const progress = asProgress(state?.backfillState);
    const nextStatus =
      progress.phase === 'incremental'
        ? 'ready'
        : run.mailbox.status === 'ready'
          ? 'ready'
          : 'syncing';
    await this.#write(run, async (tx) => {
      if (Object.keys(patch).length > 0) await saveSyncState(tx, run.ref, {}, patch);
      await setStatusUnlessHeld(tx, run.ref, nextStatus);
    });
  }

  async #recordFailure(
    db: Database,
    ref: MailboxRef,
    error: unknown,
    options: RunOptions,
  ): Promise<RunResult> {
    const notify = async () => {
      if (options.notify)
        options.notify(ref.organizationId, await latestSeq(db, ref.organizationId));
    };
    const code =
      error instanceof CredentialFailure
        ? error.reason
        : error instanceof ProviderError
          ? error.code
          : 'internal';
    if (code === 'rate_limited') {
      // Backfill throttling is pacing, not a failure: no warning, no failure count, and the
      // successor waits out the provider's Retry-After (or a short default).
      const rate = this.#buckets.get(ref.id)?.syncRate;
      options.log?.debug?.(
        {
          mailboxId: ref.id,
          code,
          ...(rate !== undefined ? { syncRate: Math.round(rate * 10) / 10 } : {}),
        },
        'mailbox sync throttled',
      );
      // A per-minute quota refusal: the successor waits until the ledger has room for sync.
      const quota = this.existingQuota(ref.id);
      const fallback =
        quota && error instanceof ProviderError && isPerMinuteQuota(error.refusal?.quotaLimit)
          ? Math.max(1000, quota.syncWaitMs())
          : 10_000;
      const retry = error instanceof ProviderError ? (error.retryAfterMs ?? fallback) : fallback;
      return { delayMs: Math.min(retry, MAX_RETRY_AFTER_MS) };
    }
    options.log?.warn(
      { event: 'mailbox_sync_failed', mailboxId: ref.id, code },
      'mailbox sync failed',
    );
    if (code === 'auth_expired' || code === 'auth_revoked' || code === 'auth_failed') {
      // The credential no longer works: nothing runs until the user links the mailbox again.
      const replaced = await writeBatch(db, async (tx) => {
        const [mailbox] = await tx
          .select({ credentialRef: mailboxes.credentialRef })
          .from(mailboxes)
          .where(eq(mailboxes.id, ref.id))
          .for('no key update');
        if (credentialReplacedSince(error, mailbox?.credentialRef ?? null)) return true;
        if (await setStatusUnlessHeld(tx, ref, 'reconnect_required')) {
          await saveSyncState(tx, ref, {}, { errorCode: code });
        }
        return false;
      });
      await this.dropAdapter(ref.id);
      await notify();
      return { delayMs: replaced ? REPLACED_CREDENTIAL_DELAY_MS : null };
    }
    const state = await mailboxSyncState(db, ref);
    const failures = (state?.failureCount ?? 0) + 1;
    const threshold = this.#options.errorThreshold ?? 5;
    await writeBatch(db, async (tx) => {
      const status = await lockedStatus(tx, ref.id);
      if (!status || status === 'removing') return;
      await saveSyncState(tx, ref, {}, { errorCode: code, failureCount: failures });
      if (failures >= threshold) await setStatusUnlessHeld(tx, ref, 'error');
    });
    // A broken connection is rebuilt on the next run.
    if (code === 'network' || code === 'internal') await this.dropAdapter(ref.id);
    await notify();
    return { delayMs: Math.min(3_600_000, 30_000 * 2 ** Math.min(7, failures - 1)) };
  }

  // ---------------------------------------------------------------------------------------
  // Folders

  async #storedFolders(run: Pick<Run, 'db' | 'ref'>): Promise<FolderLabel[]> {
    const rows = await run.db
      .select({
        id: labels.id,
        providerId: labels.providerId,
        systemId: labels.systemId,
        uidvalidity: labels.uidvalidity,
      })
      .from(labels)
      .where(and(eq(labels.mailboxId, run.ref.id), eq(labels.source, 'provider')))
      .orderBy(labels.id);
    return rows.map((row) => ({ ...row, providerId: row.providerId! }));
  }

  /** Inbox first (first paint and freshest mail), then the rest. */
  async #foldersInOrder(run: Run): Promise<FolderLabel[]> {
    const folders = await this.#storedFolders(run);
    return [
      ...folders.filter((folder) => folder.systemId === 'inbox'),
      ...folders.filter((folder) => folder.systemId !== 'inbox'),
    ];
  }

  /** Lists folders and applies them: new, renamed, re-roled, removed and UID-reset folders. */
  async #refreshFolders(run: Run): Promise<void> {
    // Database time before the listing: a label stored after it (the label mirror job creates
    // and stores one) is absent from this listing without being gone at the provider.
    const listedAfter = await databaseNow(run.db);
    const listed = await run.adapter.listFolders();
    await this.#refreshCapabilities(run);
    await this.#applyFolders(run, listed, listedAfter);
  }

  /**
   * IMAP reports write and move support from CAPABILITY once connected (write off for Gmail's
   * IMAP; move needs MOVE or UIDPLUS). Every adapter may report the compose capabilities (`send`
   * from the grant or a verified SMTP login, `draftSync`, `maxAttachmentBytes` from SMTP `SIZE`).
   * Mailboxes linked before these existed, or whose server changed, get the current values; the
   * mailbox upsert carries them to clients.
   */
  async #refreshCapabilities(run: Run): Promise<void> {
    const live = run.adapter.capabilities;
    const stored = run.mailbox.capabilities;
    const next = { ...stored };
    if (run.mailbox.provider === 'imap') {
      next.write = live.write;
      if (live.move !== undefined) next.move = live.move;
    }
    // Compose capabilities, where the adapter reports them (absent: keep what is stored).
    if (live.send !== undefined) next.send = live.send;
    if (live.draftSync !== undefined) next.draftSync = live.draftSync;
    if (live.maxAttachmentBytes !== undefined) next.maxAttachmentBytes = live.maxAttachmentBytes;
    // Contact photos (`contacts`), from the grant: a re-consent adds them.
    if (live.contacts !== undefined) next.contacts = live.contacts;
    // Automatic replies, contact writing and calendar management, from the grant.
    if (live.autoReplies !== undefined) next.autoReplies = live.autoReplies;
    if (live.contactsWrite !== undefined) next.contactsWrite = live.contactsWrite;
    if (live.calendarManage !== undefined) next.calendarManage = live.calendarManage;
    const changed = (
      [
        'write',
        'move',
        'send',
        'draftSync',
        'maxAttachmentBytes',
        'contacts',
        'autoReplies',
        'contactsWrite',
        'calendarManage',
      ] as const
    ).some((key) => next[key] !== stored[key]);
    if (!changed) return;
    const capabilities = next;
    await this.#write(run, async (tx) => {
      await tx.update(mailboxes).set({ capabilities }).where(eq(mailboxes.id, run.mailbox.id));
      await setMailboxStatus(tx, run.ref, run.mailbox.status);
    });
    run.mailbox = { ...run.mailbox, capabilities };
  }

  async #applyFolders(run: Run, listed: ProviderFolder[], listedAfter: Date): Promise<void> {
    const result = await this.#write(run, (tx) => upsertFolders(tx, run.ref, listed));
    for (const labelId of result.systemChanged) {
      let cursor: Id<'thr'> | null = null;
      do {
        cursor = (
          await this.#write(run, (tx) => recomputeLabelThreads(tx, run.ref, labelId, cursor))
        ).next;
      } while (cursor);
    }
    const byLabel = new Map(
      [...result.labelIds].map(([providerId, labelId]) => [labelId, providerId]),
    );
    for (const labelId of result.uidValidityChanged) {
      const providerId = byLabel.get(labelId)!;
      const folder = listed.find((entry) => entry.providerId === providerId);
      await this.#resetFolder(run, labelId, providerId, folder?.uidValidity ?? null);
    }
    const present = new Set(listed.map((folder) => folder.providerId));
    // Only rows that existed before the listing can be gone; newer ones wait for the next one.
    const newer = new Set(
      (
        await run.db
          .select({ providerId: labels.providerId })
          .from(labels)
          .where(
            and(
              eq(labels.mailboxId, run.ref.id),
              eq(labels.source, 'provider'),
              gte(labels.createdAt, listedAfter),
            ),
          )
      ).map((row) => row.providerId),
    );
    const gone = (await this.#storedFolders(run)).filter(
      (folder) => !present.has(folder.providerId) && !newer.has(folder.providerId),
    );
    for (const folder of gone) {
      await this.#emptyFolder(run, folder.id);
      await this.#write(run, (tx) => removeFolders(tx, run.ref, [folder.providerId]));
    }
    if (gone.length > 0 && run.folderModel) await this.#deleteAllUnplaced(run);
    if (
      run.folderModel &&
      asProgress((await mailboxSyncState(run.db, run.ref))?.backfillState).phase !== 'init'
    ) {
      // Folders that appeared later get their own cursor and listing.
      if (run.mailbox.provider === 'imap' || (await this.#graphCursorsTaken(run))) {
        await this.#ensureFolderStates(run);
      }
    }
  }

  async #graphCursorsTaken(run: Run): Promise<boolean> {
    const phase = asProgress((await mailboxSyncState(run.db, run.ref))?.backfillState).phase;
    return phase === 'listing' || phase === 'incremental';
  }

  async #emptyFolder(run: Run, labelId: Id<'lbl'>): Promise<void> {
    for (;;) {
      const { done } = await this.#write(run, (tx) => clearFolderMemberships(tx, run.ref, labelId));
      if (done) return;
    }
  }

  async #deleteAllUnplaced(run: Run): Promise<void> {
    for (;;) {
      const deleted = await this.#write(run, (tx) => deleteUnplacedMessages(tx, run.ref));
      if (deleted.length === 0) return;
    }
  }

  /** IMAP UIDVALIDITY changed: drop the folder's memberships, then re-list it. Messages survive. */
  async #resetFolder(
    run: Run,
    labelId: Id<'lbl'>,
    providerId: string,
    uidValidity: string | null,
  ): Promise<void> {
    await this.#emptyFolder(run, labelId);
    const cursor = await run.adapter.getStartCursor(providerId);
    await this.#write(run, async (tx) => {
      if (uidValidity) await setFolderUidValidity(tx, run.ref, labelId, uidValidity);
      await saveSyncState(
        tx,
        run.ref,
        { folderId: labelId },
        {
          cursor,
          status: 'reconciling',
          backfillState: { listing: newListing('reconcile') } satisfies FolderProgress,
        },
      );
    });
  }

  /**
   * Folder providers: every folder gets a cursor and a listing. Returns false when the run ran
   * out of time before all cursors were taken (Graph cursors take a delta round each).
   */
  async #ensureFolderStates(run: Run): Promise<boolean> {
    for (const folder of await this.#foldersInOrder(run)) {
      const state = await getSyncState(run.db, run.ref, { folderId: folder.id });
      if (state?.cursor) continue;
      if (this.#outOfTime(run)) return false;
      const cursor = await run.adapter.getStartCursor(folder.providerId);
      await this.#write(run, (tx) =>
        saveSyncState(
          tx,
          run.ref,
          { folderId: folder.id },
          {
            cursor,
            status: 'backfilling',
            backfillState: { listing: newListing('backfill') } satisfies FolderProgress,
          },
        ),
      );
    }
    return true;
  }

  // ---------------------------------------------------------------------------------------
  // First paint and listings

  async #firstPaint(run: Run): Promise<void> {
    const inbox = (await this.#storedFolders(run)).find((folder) => folder.systemId === 'inbox');
    if (!inbox) return;
    // The newest `firstPaintSize` Inbox *threads*: replies share threads, so a page of that
    // many messages can hold fewer; a few more pages complete it (each committed on its own).
    const want = this.#options.firstPaintSize ?? 50;
    const seen = new Set<string>();
    let pageToken: string | null = null;
    for (let page = 0; page < FIRST_PAINT_MAX_PAGES; page += 1) {
      const result = await run.adapter.listMessages(
        { limit: want, since: run.target, ...(pageToken ? { pageToken } : {}) },
        inbox.providerId,
      );
      await this.#upsert(run, result.messages, run.folderModel ? inbox : null);
      for (const message of result.messages) seen.add(message.providerThreadId);
      pageToken = result.nextPageToken;
      if (seen.size >= want || !pageToken) return;
    }
  }

  /** Upserts metadata (≤100 per transaction), refreshing folders once when some are unknown. */
  async #upsert(
    run: Run,
    batch: readonly ProviderMessage[],
    folder: FolderLabel | null,
    extra?: (tx: Transaction) => Promise<void>,
  ): Promise<void> {
    const pieces = batch.length === 0 ? [[]] : chunk(batch, 100);
    for (const [index, piece] of pieces.entries()) {
      const last = index === pieces.length - 1;
      const unknown = await this.#write(run, async (tx) => {
        const found = await this.#upsertTx(tx, run, piece, folder);
        if (last && extra) await extra(tx);
        return found;
      });
      if (unknown) {
        await this.#refreshFolders(run);
        await this.#write(run, (tx) => this.#upsertTx(tx, run, piece, folder));
      }
    }
    await this.#archiveBlocked(run);
  }

  /** Archives the threads of blocked senders that the last batches stored. */
  async #archiveBlocked(run: Run): Promise<void> {
    while (run.blocked.length > 0) {
      await archiveBlocked(run.db, run.blocked.shift()!, new Date(this.#now()));
      if (run.notify)
        run.notify(run.ref.organizationId, await latestSeq(run.db, run.ref.organizationId));
    }
  }

  async #upsertTx(
    tx: Transaction,
    run: Run,
    batch: readonly ProviderMessage[],
    folder: FolderLabel | null,
    incremental = false,
  ): Promise<boolean> {
    const covered = {
      ...(folder ? { coveredFolders: [folder.id] } : {}),
      // Incremental changes carry new mail (check-in hold); listings never do.
      ...(incremental ? { incremental } : {}),
    };
    const inside = batch.filter((message) => message.internalDate >= run.target);
    const outside = batch.filter((message) => message.internalDate < run.target);
    const unread = batch.filter((message) => message.attachmentCoverage === 'unread');
    if (unread.length > 0) {
      run.log?.warn(
        {
          mailboxId: run.ref.id,
          providerMessageIds: unread.slice(0, 5).map((message) => message.providerMessageId),
          count: unread.length,
        },
        'attachment list refused; stored attachments kept',
      );
    }
    let unknown = false;
    const stored = async (part: readonly ProviderMessage[], result: UpsertMessagesResult) => {
      // Sender ingest: list headers, sent-to contacts, screening, new-mail notifications.
      const blocked = await afterMessagesStored(
        tx,
        run.ref,
        {
          messages: part,
          messageIds: result.messageIds,
          insertedIds: result.insertedIds,
          incremental,
          ...(this.#domainEvents ? { domainEvents: this.#domainEvents } : {}),
        },
        new Date(this.#now()),
      );
      if (blocked) run.blocked.push(blocked);
      // Provider drafts: linked to local drafts (src/hooks.ts).
      const draftMessages = part.filter((message) => message.draft);
      if (draftMessages.length > 0) {
        await onDraftMessage(tx, {
          mailbox: run.ref,
          stored: draftMessages,
          messageIds: result.messageIds,
          removed: [],
        });
      }
      return result.unknownFolders.length > 0;
    };
    if (inside.length > 0) {
      unknown ||= await stored(inside, await upsertMessages(tx, run.ref, inside, covered));
    }
    if (outside.length > 0) {
      unknown ||= await stored(
        outside,
        await upsertMessages(tx, run.ref, outside, { ...covered, outsideWindow: true }),
      );
    }
    return unknown;
  }

  /**
   * The next local messages after `after`, newest first, down to `lower` (mailbox-wide, or with
   * a synced membership in `folder`). Deletions do not disturb the walk: the key is the position.
   */
  async #localPage(
    run: Run,
    folder: FolderLabel | null,
    lower: string,
    after: LocalPosition | null,
  ): Promise<{ id: string; date: string; provider_message_id: string }[]> {
    const position = after
      ? sql`and (m.internal_date, m.id) < (${after.date}::timestamptz, ${after.id}::text)`
      : sql``;
    return rowsOf(
      await run.db.execute(
        folder
          ? sql`select m.id, m.internal_date::text as date, m.provider_message_id
              from mail.messages m
              join mail.message_labels ml on ml.message_id = m.id
              where m.mailbox_id = ${run.ref.id} and ml.label_id = ${folder.id}
                and ml.provider_state = 'synced' and m.deleted_at is null
                and m.internal_date >= ${lower} ${position}
              order by m.internal_date desc, m.id desc
              limit ${LOCAL_PAGE_SIZE}`
          : sql`select m.id, m.internal_date::text as date, m.provider_message_id
              from mail.messages m
              where m.mailbox_id = ${run.ref.id} and m.deleted_at is null and not m.outside_window
                and m.internal_date >= ${lower} ${position}
              order by m.internal_date desc, m.id desc
              limit ${LOCAL_PAGE_SIZE}`,
      ),
    );
  }

  /**
   * One step of a listing: re-fetching candidates, walking local messages or the next provider
   * page, each saved on its own so a run can stop after any of them. Returns the next state, or
   * null once the listing and its sweep are done.
   */
  async #listingStep(
    run: Run,
    folder: FolderLabel | null,
    state: ListingState,
    save: (next: ListingState | null, done: boolean) => Promise<void>,
  ): Promise<ListingState | null> {
    const listed = state.pages > 0 && state.pageToken === null;
    let next = state;
    if (state.candidates.length >= MAX_CANDIDATES) next = await this.#sweep(run, folder, state);
    else if (state.walk) next = await this.#walkLocal(run, folder, state);
    else if (!listed) next = await this.#listingPage(run, folder, state);
    else if (state.candidates.length > 0) next = await this.#sweep(run, folder, state);
    const done = next.pages > 0 && next.pageToken === null;
    if (done && !next.walk && next.candidates.length === 0) {
      if (folder) await this.#deleteAllUnplaced(run);
      await save(null, true);
      return null;
    }
    await save(next, false);
    return next;
  }

  /** The next provider page; it starts the local walk over the page's time range. */
  async #listingPage(
    run: Run,
    folder: FolderLabel | null,
    state: ListingState,
  ): Promise<ListingState> {
    const pageSize = Math.min(100, this.#options.pageSize ?? 100);
    const page = await run.adapter.listMessages(
      {
        since: run.target,
        limit: pageSize,
        ...(state.pageToken ? { pageToken: state.pageToken } : {}),
      },
      folder?.providerId,
    );
    const next = page.nextPageToken;
    const upper = state.upper ? new Date(state.upper) : null;
    const oldest = page.messages.reduce<Date | null>(
      (min, message) => (!min || message.internalDate < min ? message.internalDate : min),
      null,
    );
    const lower = next ? (oldest ?? upper) : run.target;
    const listed = page.messages.map((message) => message.providerMessageId);
    const returned = new Set(listed);
    await this.#upsert(run, page.messages, folder);
    // Coverage moves with a backfill (a reconcile keeps the coverage it had).
    if (state.mode === 'backfill' && lower) {
      await this.#write(run, (tx) =>
        folder
          ? saveSyncState(tx, run.ref, { folderId: folder.id }, { metadataSince: lower })
          : updateCoverage(tx, run.ref, { metadataSince: lower }),
      );
      if (folder) await this.#updateFolderCoverage(run);
    }
    const nextState: ListingState = {
      ...state,
      pageToken: next,
      upper: lower ? lower.toISOString() : state.upper,
      candidates: state.candidates.filter((id) => !returned.has(id)),
      pages: state.pages + 1,
      walk: lower ? { lower: lower.toISOString(), listed } : null,
    };
    return nextState.walk ? this.#walkLocal(run, folder, nextState) : nextState;
  }

  /** One page of the local walk: what the listing did not return becomes a candidate. */
  async #walkLocal(
    run: Run,
    folder: FolderLabel | null,
    state: ListingState,
  ): Promise<ListingState> {
    const { lower, listed } = state.walk!;
    const rows = await this.#localPage(run, folder, lower, state.position ?? null);
    const returned = new Set(listed);
    const known = new Set(state.candidates);
    const fresh = rows
      .map((row) => row.provider_message_id)
      .filter((id) => !returned.has(id) && !known.has(id));
    const last = rows.at(-1);
    return {
      ...state,
      candidates: [...state.candidates, ...fresh],
      position: last ? { date: last.date, id: last.id } : (state.position ?? null),
      walk: rows.length < LOCAL_PAGE_SIZE ? null : state.walk!,
    };
  }

  /** Re-fetches a batch the listing did not return: still there is upserted, gone is removed. */
  async #sweep(run: Run, folder: FolderLabel | null, state: ListingState): Promise<ListingState> {
    const piece = state.candidates.slice(0, SWEEP_BATCH_SIZE);
    const found = await run.adapter.getMessages(piece);
    const present = new Set(found.map((message) => message.providerMessageId));
    const missing = piece.filter((id) => !present.has(id));
    await this.#upsert(run, found, folder, async (tx) => {
      if (missing.length === 0) return;
      if (folder) {
        const ids = await removePlacements(
          tx,
          run.ref,
          missing.map((providerMessageId) => ({
            providerMessageId,
            folderProviderId: folder.providerId,
          })),
        );
        await deleteUnplacedMessages(tx, run.ref, ids);
      } else {
        await deleteMessages(tx, run.ref, missing);
      }
    });
    return { ...state, candidates: state.candidates.slice(SWEEP_BATCH_SIZE) };
  }

  async #updateFolderCoverage(run: Run): Promise<void> {
    const states = await run.db
      .select({ metadataSince: syncStates.metadataSince, backfillState: syncStates.backfillState })
      .from(syncStates)
      .where(and(eq(syncStates.mailboxId, run.ref.id), sql`${syncStates.folderId} is not null`));
    if (states.length === 0) return;
    let since: Date | null = run.target;
    let complete = true;
    for (const state of states) {
      const listing = asFolderProgress(state.backfillState).listing;
      if (listing && listing.mode === 'backfill') complete = false;
      const reached = listing && listing.mode === 'backfill' ? state.metadataSince : run.target;
      if (!reached) {
        since = null;
        break;
      }
      if (since && reached > since) since = reached;
    }
    await this.#write(run, (tx) =>
      updateCoverage(tx, run.ref, { metadataSince: complete ? run.target : since }),
    );
  }

  // ---------------------------------------------------------------------------------------
  // Incremental

  /** A turn of polling: Inbox, then the folder pass where it stopped, each with its share. */
  async #incremental(run: Run): Promise<void> {
    const share = (this.#options.runBudgetMs ?? 20_000) * POLL_SHARE;
    if (!run.folderModel) {
      run.poll.caughtUp = await this.#pollMailbox(run, this.#now() + 2 * share);
      run.poll.passDone = true;
      return;
    }
    if (!run.poll.foldersRefreshed) {
      await this.#refreshFolders(run);
      run.poll.foldersRefreshed = true;
    }
    const folders = await this.#foldersInOrder(run);
    const inbox = folders.find((folder) => folder.systemId === 'inbox');
    if (!run.poll.caughtUp) {
      run.poll.caughtUp = !inbox || (await this.#tryFolder(run, inbox, this.#now() + share));
    }
    if (!run.poll.passDone) {
      const others = folders.filter((folder) => folder !== inbox);
      run.poll.passDone = await this.#pollPass(run, others, this.#now() + share);
    }
  }

  /** Gmail: polls the mailbox's history. Returns whether it has no more changes for now. */
  async #pollMailbox(run: Run, until: number): Promise<boolean> {
    const state = await mailboxSyncState(run.db, run.ref);
    if (!state?.cursor) return true;
    let cursor = state.cursor;
    for (let round = 0; round < MAX_POLL_ROUNDS; round += 1) {
      const result = await run.adapter.sync(cursor);
      if (result.status === 'expired') {
        await this.#gmailExpired(run);
        run.poll.backlog = true;
        return true;
      }
      await this.#applyChanges(run, result.changes, null);
      cursor = result.cursor;
      await this.#write(run, (tx) => saveSyncState(tx, run.ref, {}, { cursor: result.cursor }));
      if (!result.hasMore) return true;
      if (this.#outOfTime(run, until)) return false;
    }
    return false;
  }

  /** Polls a folder; a failure of its own is kept for the end of the run, and it gets no retry. */
  async #tryFolder(run: Run, folder: FolderLabel, until: number): Promise<boolean> {
    try {
      return await this.#pollFolder(run, folder, until);
    } catch (error) {
      if (run.signal.aborted || !folderError(error)) throw error;
      run.poll.failure ??= error;
      return true;
    }
  }

  /** Polls one folder until `until`. Returns whether it has no more changes for now. */
  async #pollFolder(run: Run, folder: FolderLabel, until: number): Promise<boolean> {
    const state = await getSyncState(run.db, run.ref, { folderId: folder.id });
    if (!state?.cursor) return true;
    let cursor = state.cursor;
    for (let round = 0; round < MAX_POLL_ROUNDS; round += 1) {
      const result = await run.adapter.sync(cursor, folder.providerId);
      if (result.status === 'expired') {
        await this.#folderExpired(run, folder);
        run.poll.backlog = true;
        return true;
      }
      await this.#applyChanges(run, result.changes, folder);
      cursor = result.cursor;
      await this.#write(run, (tx) =>
        saveSyncState(tx, run.ref, { folderId: folder.id }, { cursor: result.cursor }),
      );
      if (!result.hasMore) return true;
      if (this.#outOfTime(run, until)) return false;
    }
    return false;
  }

  /**
   * Goes on with the pass over `folders` (in label order) behind the stored position, at least
   * one folder. The position moves before a folder is polled: one that fails or never finishes
   * waits for the next pass instead of holding back those behind it. A folder with more changes
   * than its turn took continues in the next pass, which then starts right away. Returns whether
   * the pass reached its end.
   */
  async #pollPass(run: Run, folders: readonly FolderLabel[], until: number): Promise<boolean> {
    const state = await mailboxSyncState(run.db, run.ref);
    const position = asProgress(state?.backfillState).pollAfter ?? null;
    const ahead = position ? folders.filter((folder) => folder.id > position) : folders;
    // Nothing behind the position: the last folder failed before the pass could end.
    const pass = ahead.length > 0 ? ahead : folders;
    let polled = 0;
    for (const folder of pass) {
      if (polled > 0 && this.#outOfTime(run, until)) return false;
      polled += 1;
      await this.#savePollPosition(run, folder.id);
      if (!(await this.#tryFolder(run, folder, until))) run.poll.backlog = true;
    }
    if (polled > 0 || position) await this.#savePollPosition(run, null);
    return true;
  }

  async #savePollPosition(run: Run, pollAfter: Id<'lbl'> | null): Promise<void> {
    await this.#write(run, async (tx) => {
      const current = asProgress((await mailboxSyncState(tx, run.ref))?.backfillState);
      const { pollAfter: _previous, ...rest } = current;
      const backfillState: MailboxProgress = { ...rest, ...(pollAfter ? { pollAfter } : {}) };
      await saveSyncState(tx, run.ref, {}, { backfillState });
    });
  }

  /** Gmail history expired: new cursor first, then a reconcile listing (no purge). */
  async #gmailExpired(run: Run): Promise<void> {
    const cursor = await run.adapter.getStartCursor();
    await this.#write(run, (tx) =>
      this.#saveProgress(
        tx,
        run,
        { phase: 'listing', listing: newListing('reconcile') },
        { cursor, status: 'reconciling' },
      ),
    );
  }

  async #folderExpired(run: Run, folder: FolderLabel): Promise<void> {
    if (run.mailbox.provider === 'imap') {
      // A UIDVALIDITY change shows up in the folder list; applying it resets the folder.
      await this.#refreshFolders(run);
      const state = await getSyncState(run.db, run.ref, { folderId: folder.id });
      if (state?.status === 'reconciling') return;
    }
    const cursor = await run.adapter.getStartCursor(folder.providerId);
    await this.#write(run, (tx) =>
      saveSyncState(
        tx,
        run.ref,
        { folderId: folder.id },
        {
          cursor,
          status: 'reconciling',
          backfillState: { listing: newListing('reconcile') } satisfies FolderProgress,
        },
      ),
    );
  }

  async #applyChanges(
    run: Run,
    changes: readonly ProviderChange[],
    folder: FolderLabel | null,
  ): Promise<void> {
    if (changes.some((change) => change.type === 'folders_changed'))
      await this.#refreshFolders(run);
    const covered = folder ? { coveredFolders: [folder.id] } : {};
    const unplaced: Id<'msg'>[] = [];
    let staleUids = false;
    for (const batch of chunk(changes, 100)) {
      const upserts = batch.flatMap((change) => (change.type === 'upsert' ? [change.message] : []));
      const updates = batch.flatMap((change) =>
        change.type === 'update'
          ? [
              {
                providerMessageId: change.providerMessageId,
                ...(change.unread !== undefined ? { unread: change.unread } : {}),
                ...(change.starred !== undefined ? { starred: change.starred } : {}),
                ...(change.placements ? { placements: change.placements } : {}),
              },
            ]
          : [],
      );
      const placementDeletes = batch.flatMap((change) =>
        change.type === 'delete' && change.folderProviderId
          ? [
              {
                providerMessageId: change.providerMessageId,
                folderProviderId: change.folderProviderId,
              },
            ]
          : [],
      );
      const fullDeletes = batch.flatMap((change) =>
        change.type === 'delete' && !change.folderProviderId ? [change.providerMessageId] : [],
      );
      const expunges = batch.flatMap((change) => (change.type === 'expunge' ? [change] : []));
      let missing: string[] = [];
      let unknown = false;
      await this.#write(run, async (tx) => {
        unknown = await this.#upsertTx(tx, run, upserts, folder, true);
        if (updates.length > 0) {
          const applied = await applyFlagUpdates(tx, run.ref, updates, covered);
          missing = applied.missing;
          unknown ||= applied.unknownFolders.length > 0;
        }
        if (placementDeletes.length > 0)
          unplaced.push(...(await removePlacements(tx, run.ref, placementDeletes)));
        if (fullDeletes.length > 0) await deleteMessages(tx, run.ref, fullDeletes);
        // A deleted or moved draft message is a hint for draft linking to verify (src/hooks.ts).
        const removed = [
          ...fullDeletes,
          ...placementDeletes.map((deleted) => deleted.providerMessageId),
        ];
        if (removed.length > 0) {
          await onDraftMessage(tx, {
            mailbox: run.ref,
            stored: [],
            messageIds: new Map(),
            removed,
          });
        }
        const groups = new Map<
          string,
          { folderProviderId: string; uidValidity: string; uids: string[] }
        >();
        for (const expunge of expunges) {
          const key = `${expunge.folderProviderId}\u0000${expunge.uidValidity}`;
          const group = groups.get(key) ?? {
            folderProviderId: expunge.folderProviderId,
            uidValidity: expunge.uidValidity,
            uids: [],
          };
          group.uids.push(expunge.uid);
          groups.set(key, group);
        }
        for (const group of groups.values()) {
          const removed = await removePlacementsByUid(tx, run.ref, group);
          if (removed.stale) staleUids = true;
          unplaced.push(...removed.messageIds);
        }
      });
      if (unknown) {
        await this.#refreshFolders(run);
        await this.#write(run, async (tx) => {
          await this.#upsertTx(tx, run, upserts, folder, true);
          if (updates.length > 0) await applyFlagUpdates(tx, run.ref, updates, covered);
        });
      }
      if (missing.length > 0)
        await this.#upsert(run, await run.adapter.getMessages(missing), folder);
    }
    await this.#archiveBlocked(run);
    // Folder providers: a message is gone once no folder holds it.
    for (const ids of chunk([...new Set(unplaced)], 100)) {
      await this.#write(run, (tx) => deleteUnplacedMessages(tx, run.ref, ids));
    }
    if (staleUids) await this.#refreshFolders(run);
  }

  // ---------------------------------------------------------------------------------------
  // Bodies

  /** Prefetches bodies of the newest days, newest first. Returns true when some are left. */
  async #prefetchBodies(run: Run): Promise<boolean> {
    const days = this.#options.bodyPrefetchDays ?? 30;
    const since = new Date(this.#now() - days * DAY_MS);
    const batchSize = this.#options.bodyBatchSize ?? 10;
    let more = false;
    for (let batch = 0; ; batch += 1) {
      // A run out of time still fetches one body, so polling cannot starve them.
      const late = this.#outOfTime(run);
      if (late && batch > 0) {
        more = true;
        break;
      }
      const skips = await this.#activeBodySkips(run);
      const pending = await this.#bodiesMissing(run, since, late ? 1 : batchSize, skips);
      if (pending.length === 0) break;
      const bodies: {
        providerMessageId: string;
        messageId: Id<'msg'>;
        revision: number;
        body: Awaited<ReturnType<MailAdapter['getBody']>>;
      }[] = [];
      // One message the provider cannot serve must not stall prefetch or fail the run: it is
      // skipped for a while. Credential, rate-limit and abort errors still end the run, and
      // a network failure ends prefetch for this run without counting against the mailbox.
      const failed: string[] = [];
      let offline = false;
      for (const row of pending) {
        try {
          bodies.push({
            providerMessageId: row.providerMessageId,
            messageId: row.id,
            revision: row.revision,
            body: await run.adapter.getBody(row.providerMessageId),
          });
        } catch (error) {
          if (run.signal.aborted || !skippableBodyError(error)) throw error;
          if (error instanceof ProviderError && error.code === 'network') {
            offline = true;
            break;
          }
          failed.push(row.providerMessageId);
        }
      }
      // Metadata does not cover every inline part: a referencing body is where they show up. A
      // failed list leaves the body stored; opening the message asks again.
      const listed: { message: (typeof pending)[number]; attachments: ProviderAttachment[] }[] = [];
      const fetchAttachments = (ref: { providerMessageId: string }) =>
        run.adapter.listAttachments?.(ref.providerMessageId) ?? Promise.resolve(null);
      for (const entry of bodies) {
        const message = pending.find((row) => row.id === entry.messageId)!;
        try {
          const attachments = await missingInlineParts(
            run.db,
            { fetchAttachments },
            { ...message, mailboxId: run.ref.id, organizationId: run.ref.organizationId },
            entry.body.html,
          );
          if (attachments) listed.push({ message, attachments });
        } catch (error) {
          if (run.signal.aborted || !skippableBodyError(error)) throw error;
        }
      }
      const inline = await this.#cacheInline(bodies);
      await this.#write(
        run,
        async (tx) => {
          for (const { message, attachments } of listed) {
            await storeListedAttachments(tx, run.ref, message, attachments);
          }
          await upsertBodies(
            tx,
            run.ref,
            bodies.map((entry) => ({
              providerMessageId: entry.providerMessageId,
              html: entry.body.html,
              text: entry.body.text,
              messageRevision: entry.revision,
            })),
          );
          for (const entry of inline) {
            const rows = await attachmentsByContentId(tx, run.ref, entry.messageId, [
              entry.contentId,
            ]);
            await setAttachmentBlobKeys(
              tx,
              run.ref,
              rows.map((row) => ({ attachmentId: row.id, blobCacheKey: entry.key })),
            );
          }
          if (failed.length > 0) await this.#recordBodySkips(tx, run, failed);
        },
        'mail.sync.bodies',
      );
      if (offline) break;
    }
    // Bodies are stored for everything newer than the newest message still missing one.
    const [row] = await run.db
      .select({ newest: sql<string | null>`max(${messages.internalDate})` })
      .from(messages)
      .where(
        and(
          eq(messages.mailboxId, run.ref.id),
          isNull(messages.deletedAt),
          sql`${messages.internalDate} >= ${since.toISOString()}`,
          sql`not exists (select 1 from mail.message_bodies b where b.message_id = ${messages.id})`,
        ),
      );
    const newestMissing = row?.newest ? new Date(row.newest) : null;
    const bodiesSince = newestMissing ? new Date(newestMissing.getTime() + 1) : since;
    const stored = (await mailboxSyncState(run.db, run.ref))?.bodiesSince ?? null;
    // The window slides with the clock: once complete, only a lag of a day is worth a change.
    const lagging = newestMissing
      ? !stored || Math.abs(stored.getTime() - bodiesSince.getTime()) >= 60_000
      : !stored || stored.getTime() > since.getTime() + DAY_MS;
    if (lagging) await this.#write(run, (tx) => updateCoverage(tx, run.ref, { bodiesSince }));
    return more;
  }

  /** Provider IDs whose body fetch failed recently (skipped until their retry time). */
  async #activeBodySkips(run: Run): Promise<string[]> {
    const skips = asProgress((await mailboxSyncState(run.db, run.ref))?.backfillState).bodySkips;
    const now = this.#now();
    return Object.entries(skips ?? {})
      .filter(([, retryAt]) => Date.parse(retryAt) > now)
      .map(([id]) => id);
  }

  async #recordBodySkips(tx: Transaction, run: Run, failed: readonly string[]): Promise<void> {
    const progress = asProgress((await mailboxSyncState(tx, run.ref))?.backfillState);
    const now = this.#now();
    const retryAt = new Date(now + BODY_RETRY_MS).toISOString();
    const entries = Object.entries(progress.bodySkips ?? {}).filter(
      ([, at]) => Date.parse(at) > now,
    );
    for (const id of failed) entries.push([id, retryAt]);
    // Keep the most recent failures within the cap.
    const kept = entries
      .sort((a, b) => Date.parse(b[1]) - Date.parse(a[1]))
      .slice(0, MAX_BODY_SKIPS);
    await saveSyncState(
      tx,
      run.ref,
      {},
      {
        backfillState: { ...progress, bodySkips: Object.fromEntries(kept) },
      },
    );
  }

  async #bodiesMissing(run: Run, since: Date, limit: number, skip: readonly string[]) {
    return run.db
      .select({
        id: messages.id,
        providerMessageId: messages.providerMessageId,
        revision: messages.revision,
      })
      .from(messages)
      .leftJoin(messageBodies, eq(messageBodies.messageId, messages.id))
      .where(
        and(
          eq(messages.mailboxId, run.ref.id),
          isNull(messages.deletedAt),
          isNull(messageBodies.messageId),
          sql`${messages.internalDate} >= ${since.toISOString()}`,
          skip.length > 0 ? notInArray(messages.providerMessageId, [...skip]) : undefined,
        ),
      )
      .orderBy(desc(messages.internalDate), desc(messages.id))
      .limit(limit);
  }

  async #cacheInline(
    bodies: {
      messageId: Id<'msg'>;
      body: { inlineParts?: { contentId: string; data: Uint8Array }[] };
    }[],
  ): Promise<{ messageId: Id<'msg'>; contentId: string; key: string }[]> {
    const cache = this.#options.blobCache;
    if (!cache) return [];
    const stored: { messageId: Id<'msg'>; contentId: string; key: string }[] = [];
    for (const entry of bodies) {
      for (const part of entry.body.inlineParts ?? []) {
        stored.push({
          messageId: entry.messageId,
          contentId: part.contentId,
          key: await cache.put(part.data),
        });
      }
    }
    return stored;
  }
}

/** Statuses a sync run works on; `reconnect_required` waits for a re-link, `removing` for purge. */
const SYNCABLE = new Set<MailboxRow['status']>(['connecting', 'syncing', 'ready', 'error']);

export async function loadMailbox(
  db: Database | Transaction,
  mailboxId: Id<'mbx'>,
): Promise<MailboxRow | undefined> {
  const [row] = await db.select().from(mailboxes).where(eq(mailboxes.id, mailboxId));
  return row;
}

/** A body fetch error that skips the message instead of ending the run. */
function skippableBodyError(error: unknown): boolean {
  if (error instanceof CredentialFailure) return false;
  if (error instanceof MailboxGone || error instanceof RunSuperseded) return false;
  if (error instanceof ProviderError) {
    return !['auth_expired', 'auth_revoked', 'rate_limited'].includes(error.code);
  }
  // A message that fails to parse is the message's problem, not the mailbox's.
  return !(error instanceof Error && error.name === 'AbortError');
}

/** A polling error that may be the folder's alone; a lost network is everyone's. */
function folderError(error: unknown): error is Error {
  if (!(error instanceof Error) || !skippableBodyError(error)) return false;
  return !(error instanceof ProviderError && error.code === 'network');
}

/** The mailbox's status, locked for the rest of the transaction. */
async function lockedStatus(
  tx: Transaction,
  mailboxId: Id<'mbx'>,
): Promise<MailboxRow['status'] | undefined> {
  const [row] = await tx
    .select({ status: mailboxes.status })
    .from(mailboxes)
    .where(eq(mailboxes.id, mailboxId))
    .for('no key update');
  return row?.status;
}

/**
 * Engine-originated status change. A user's `removing` is never overwritten, and only a re-link
 * (not a sync run) leaves `reconnect_required`. Returns whether the status is now `status`.
 */
async function setStatusUnlessHeld(
  tx: Transaction,
  ref: MailboxRef,
  status: MailboxRow['status'],
): Promise<boolean> {
  const current = await lockedStatus(tx, ref.id);
  if (!current || current === 'removing') return false;
  if (current === 'reconnect_required') return status === 'reconnect_required';
  if (current !== status) await setMailboxStatus(tx, ref, status);
  return true;
}

async function isRemoving(db: Database, mailboxId: Id<'mbx'>): Promise<boolean> {
  const mailbox = await loadMailbox(db, mailboxId);
  return !mailbox || mailbox.status === 'removing';
}

export { SYNCABLE };

/** The database's current time (the clock `created_at` defaults use). */
async function databaseNow(db: Database): Promise<Date> {
  const [row] = rowsOf<{ now: Date | string }>(
    await db.execute(sql`select clock_timestamp() as now`),
  );
  return new Date(row!.now);
}
