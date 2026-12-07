// SPDX-License-Identifier: AGPL-3.0-only

// The `calendar.invites:<mailboxId>` job and the ingest handler that queues it.
//
// Mail ingest stores `messages.calendar_method`; the handler (registered on mail's `inbound`
// ingest point) only ensures this job when a newly synced inbound message outside spam and
// trash carries an invitation. The job then works from the database: messages of the mailbox
// with a method, no invite row yet, not in spam or trash, not from the mailbox itself, and
// received in the last `INVITE_LOOKBACK_DAYS` (an old invitation found by a first sync is past
// and not worth a provider read). For each it re-reads the message's metadata (the part
// reference is current then: IMAP UIDs move), fetches the part through the mail adapter
// (background lane), reads it with the bounded iTIP parser, and stores the invite with its
// verification and link. Graph invitations are `eventMessage`s: the event is read through the
// calendar adapter (`eventForMessage`, `getEvent`) instead of a part.
//
// The From is authenticated as mail stored it (`from_authenticated`, from the receiver's
// results). An IMAP mailbox whose receiver nobody vouches for has no such judgement, so the job
// reads the raw message and checks an aligned DKIM signature itself (`ownDkimAuthenticatesFrom`);
// a pass is stored on the message (`markFromAuthenticated`), so later re-verification agrees.
//
// Nothing here writes to a provider or answers an invitation: it only reads.
import type { CalendarMethod, EventResponse, EventTime } from '@cophrase/contracts';
import { writeBatch, type Database, trustedScope } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import {
  CALENDAR_JOBS,
  ChangeBuffer,
  DkimTemporaryError,
  OWN_DKIM_MAX_BYTES,
  canAuthenticate,
  ensureKeyedJobTx,
  loadMailbox,
  markFromAuthenticated,
  noLiveJob,
  otherRunning,
  ownDkimAuthenticatesFrom,
  trustFor,
  type IngestHandler,
  type MailboxRow,
  type OrphanedJob,
  type OwnDkimOptions,
  type SyncEngine,
} from '@cophrase/mail';
import { ProviderError, type ProviderMessage } from '@cophrase/mail-providers';
import type { ProviderEvent, ProviderEventTime } from '@cophrase/mail-providers/calendar';
import type { JobContext } from '@cophrase/server';
import { sql } from 'drizzle-orm';
import { ICS_LIMITS, TEXT_LIMITS, cleanLine, parseItip, type ParsedInvite } from '../ics/index.ts';
import { calendarSettings, calendarTimeZone } from '../read/settings.ts';
import { calendarAdapterFor, type CalendarAdapterSettings } from '../sync/adapter.ts';
import { resolveTimeZone } from '../time/index.ts';
import {
  CALENDAR_INVITES_ACTOR,
  storeInvite,
  type InviteContent,
  type InviteMessage,
  type MailboxIdentity,
} from './store.ts';

/** Invitations received longer ago than this are not read. */
export const INVITE_LOOKBACK_DAYS = 60;
/** Messages handled per run before the job continues in a successor. */
const BATCH = 10;
const RETRY_MS = { min: 5_000, max: 10 * 60_000 };

export interface InvitesJobOptions {
  engine: SyncEngine;
  adapters?: CalendarAdapterSettings;
  now?: () => number;
  /** DNS for our own DKIM check (tests inject keys). */
  resolveTxt?: OwnDkimOptions['resolve'];
}

interface PendingRow {
  id: Id<'msg'>;
  providerMessageId: string;
  calendarMethod: CalendarMethod;
  fromAuthenticated: boolean | null;
  fromEmail: string | null;
  /** How long ago mail stored the message, by the database's clock (not the mail's date). */
  storedAgeMs: number;
}

/**
 * How long after mail stored a message a temporary DKIM key lookup failure is retried (that
 * message alone); after it, the invite is stored with the From unauthenticated (fail closed). A
 * sender whose DNS always times out cannot keep a message pending for the whole lookback.
 */
export const DKIM_RETRY_WINDOW_MS = 24 * 3_600_000;
/** A deferred message is left out of the job's batches for this long. */
export const DKIM_RETRY_DELAY_MS = 30 * 60_000;
/** Deferred messages remembered per process (a restart only costs one more lookup each). */
const MAX_DEFERRED = 10_000;

function mailboxIdOf(value: unknown): Id<'mbx'> {
  const mailboxId = (value as { mailboxId?: unknown } | null)?.mailboxId;
  if (typeof mailboxId !== 'string' || !mailboxId.startsWith('mbx_')) {
    throw new Error('calendar.invites job without a mailbox id');
  }
  return mailboxId as Id<'mbx'>;
}

/** SQL: the message `m` has an invitation the job still has to read. */
function pendingCondition(since: Date) {
  return sql`m.calendar_method is not null and m.deleted_at is null and m.draft = false
    and m.internal_date >= ${since.toISOString()}::timestamptz
    and not exists (select 1 from calendar.invites i where i.message_id = m.id)
    and not exists (select 1 from mail.message_labels ml join mail.labels l on l.id = ml.label_id
      where ml.message_id = m.id and l.system_id in ('spam', 'trash'))`;
}

async function pendingMessages(
  db: Database,
  mailbox: MailboxRow,
  since: Date,
  limit: number,
  skip: readonly string[] = [],
): Promise<PendingRow[]> {
  const result: unknown = await db.execute(sql`
    select m.id, m.provider_message_id as "providerMessageId",
      m.calendar_method as "calendarMethod", m.from_authenticated as "fromAuthenticated",
      lower(m.addresses->'from'->>'email') as "fromEmail",
      greatest(0, extract(epoch from (now() - m.created_at)) * 1000)::float8 as "storedAgeMs"
    from mail.messages m
    where m.organization_id = ${mailbox.organizationId} and m.mailbox_id = ${mailbox.id}
      and ${pendingCondition(since)}
      and ${
        skip.length > 0
          ? sql`m.id not in (${sql.join(
              skip.map((id) => sql`${id}`),
              sql`, `,
            )})`
          : sql`true`
      }
      and lower(coalesce(m.addresses->'from'->>'email', '')) <> ${mailbox.address.toLowerCase()}
    order by m.internal_date desc
    limit ${limit}`);
  return (result as { rows: PendingRow[] }).rows;
}

function toEventTime(time: ProviderEventTime): EventTime {
  if ('date' in time) return { date: time.date };
  return { instant: new Date(time.instant).toISOString(), timeZone: resolveTimeZone(time.zone) };
}

function line(value: string | null | undefined, max: number): string | null {
  return value ? cleanLine(value, max) : null;
}

/** A Graph event read for an `eventMessage`, in the parser's shape (provider data, not mail). */
export function inviteFromProviderEvent(
  method: CalendarMethod,
  event: ProviderEvent,
): ParsedInvite {
  const partstat = (response: EventResponse): EventResponse => response;
  const originalStart = event.originalStart ? toEventTime(event.originalStart) : null;
  return {
    method,
    uid: (event.icalUid ?? `provider:${event.providerId}`).slice(0, 1000),
    sequence: 0,
    dtstamp: null,
    recurrenceId: originalStart
      ? 'date' in originalStart
        ? { date: originalStart.date }
        : { instant: originalStart.instant }
      : null,
    organizer: event.organizer
      ? {
          email: event.organizer.email.toLowerCase(),
          name: line(event.organizer.name, TEXT_LIMITS.name),
          sentBy: null,
        }
      : null,
    summary: line(event.summary, TEXT_LIMITS.summary),
    location: line(event.location, TEXT_LIMITS.location),
    start: toEventTime(event.start),
    end: toEventTime(event.end),
    unknownTimeZone: false,
    recurrence: [],
    status: event.status,
    attendees: event.attendees.slice(0, ICS_LIMITS.maxAttendees).map((attendee) => ({
      email: attendee.email.toLowerCase(),
      name: line(attendee.name, TEXT_LIMITS.name),
      partstat: partstat(attendee.response),
      optional: attendee.optional,
      resource: attendee.resource,
    })),
    overrides: 0,
  };
}

/** Transient provider trouble: stop the run and retry later (nothing is stored). */
function isTransient(error: unknown): boolean {
  return (
    error instanceof ProviderError &&
    ['rate_limited', 'network', 'provider', 'auth_expired', 'auth_revoked'].includes(error.code)
  );
}

export interface InvitesJob {
  handle: (ctx: JobContext) => Promise<void>;
  orphaned: (db: Database, now: Date) => Promise<OrphanedJob[]>;
  /** One message: what the job would store (exposed for tests). */
  read: (db: Database, mailbox: MailboxRow, row: PendingRow) => Promise<InviteContent>;
  /** One message: whether its From counts as authenticated (exposed for tests). */
  authenticated: (db: Database, mailbox: MailboxRow, row: PendingRow) => Promise<boolean | null>;
}

export function createInvitesJob(options: InvitesJobOptions): InvitesJob {
  const now = options.now ?? Date.now;
  /** Message id → its mailbox and when a message whose DKIM key lookup failed may be read again. */
  const deferred = new Map<string, { mailboxId: string; until: number }>();
  const skipped = (mailboxId: string) => {
    const at = now();
    const out: string[] = [];
    for (const [id, entry] of deferred) {
      if (entry.until <= at) deferred.delete(id);
      else if (entry.mailboxId === mailboxId) out.push(id);
    }
    return out;
  };
  const since = () => new Date(now() - INVITE_LOOKBACK_DAYS * 86_400_000);

  async function read(db: Database, mailbox: MailboxRow, row: PendingRow): Promise<InviteContent> {
    const unreadable: InviteContent = { state: 'unreadable', method: row.calendarMethod };
    const adapter = await options.engine.adapterFor(db, mailbox);
    const [message]: ProviderMessage[] = await adapter.getMessages([row.providerMessageId]);
    const part = message?.calendarPart;
    if (!message || !part) return unreadable;
    const method = message.calendarMethod ?? row.calendarMethod;
    if (part.kind === 'graph_event_message') {
      if (mailbox.provider !== 'microsoft') return unreadable;
      const built = await calendarAdapterFor(options.engine, mailbox, options.adapters ?? {}, {
        signal: AbortSignal.timeout(30_000),
      });
      try {
        const ref = await built.adapter.eventForMessage?.(row.providerMessageId);
        const event = ref ? await built.adapter.getEvent(ref) : null;
        if (!ref || !event) return unreadable;
        return {
          state: 'parsed',
          invite: inviteFromProviderEvent(method, event),
          providerEventId: ref.providerId,
        };
      } finally {
        await built.close().catch(() => undefined);
      }
    }
    // A part larger than the reader accepts is not fetched at all.
    if (part.attachment.size > ICS_LIMITS.maxBytes) return unreadable;
    const bytes = await adapter.getAttachment(row.providerMessageId, part.attachment);
    const floatingZone = mailbox.ownerUserId
      ? calendarTimeZone(
          await calendarSettings(db, {
            organizationId: trustedScope(mailbox.organizationId),
            userId: mailbox.ownerUserId,
          }),
        )
      : null;
    const parsed = parseItip(bytes, { expectedMethod: method, floatingZone });
    return parsed.ok ? { state: 'parsed', invite: parsed.invite } : unreadable;
  }

  /**
   * Mail's judgement; for an IMAP mailbox that cannot authenticate (no trusted receiver) or
   * that has none stored, our own aligned-DKIM check over the raw message.
   */
  async function authenticated(
    db: Database,
    mailbox: MailboxRow,
    row: PendingRow,
  ): Promise<boolean | null> {
    if (row.fromAuthenticated === true || mailbox.provider !== 'imap') {
      return row.fromAuthenticated;
    }
    // A trusted receiver said no: that stands.
    if (canAuthenticate(trustFor(mailbox)) && row.fromAuthenticated === false) return false;
    const adapter = await options.engine.adapterFor(db, mailbox);
    if (!adapter.getRawMessage) return row.fromAuthenticated;
    const raw = await adapter.getRawMessage(row.providerMessageId, {
      maxBytes: OWN_DKIM_MAX_BYTES,
    });
    if (!raw) return false;
    try {
      return await ownDkimAuthenticatesFrom(raw, row.fromEmail, {
        now: new Date(now()),
        ...(options.resolveTxt ? { resolve: options.resolveTxt } : {}),
      });
    } catch (error) {
      // A key lookup failed transiently: this message alone is retried (`handle`), within a window.
      if (error instanceof DkimTemporaryError) {
        if (row.storedAgeMs < DKIM_RETRY_WINDOW_MS) throw error;
        return row.fromAuthenticated;
      }
      throw error;
    }
  }

  async function store(
    db: Database,
    mailbox: MailboxRow,
    row: PendingRow,
    content: InviteContent,
    fromAuthenticated: boolean | null,
  ): Promise<string | undefined> {
    const identity: MailboxIdentity = {
      id: mailbox.id,
      organizationId: mailbox.organizationId,
      address: mailbox.address.toLowerCase(),
    };
    const message: InviteMessage = {
      messageId: row.id,
      from: row.fromEmail,
      fromAuthenticated,
    };
    return writeBatch(
      db,
      async (tx) => {
        const changes = new ChangeBuffer(mailbox.organizationId, CALENDAR_INVITES_ACTOR);
        // Our own check's pass is the message's judgement from now on (re-verification reads it).
        if (fromAuthenticated === true && row.fromAuthenticated !== true) {
          await markFromAuthenticated(tx, changes, row.id);
        }
        await storeInvite(tx, changes, identity, message, content);
        return (await changes.flush(tx)).at(-1);
      },
      { label: 'calendar.invites' },
    );
  }

  async function handle(ctx: JobContext): Promise<void> {
    const mailboxId = mailboxIdOf(ctx.job.payload);
    if (await otherRunning(ctx.db, CALENDAR_JOBS.invites, mailboxId, ctx.job.id)) return;
    const mailbox = await loadMailbox(ctx.db, mailboxId);
    if (!mailbox || mailbox.status === 'removing') return;
    const pending = await pendingMessages(ctx.db, mailbox, since(), BATCH + 1, skipped(mailbox.id));
    let retryAt: Date | null = null;
    /** Messages whose DKIM key lookup failed transiently are checked again then. */
    let checkAgainAt = null as Date | null;
    for (const row of pending.slice(0, BATCH)) {
      ctx.signal.throwIfAborted();
      let content: InviteContent;
      let fromAuthenticated = row.fromAuthenticated;
      try {
        content = await read(ctx.db, mailbox, row);
        if (content.state === 'parsed') {
          fromAuthenticated = await authenticated(ctx.db, mailbox, row);
        }
      } catch (error) {
        if (ctx.signal.aborted) throw error;
        if (error instanceof DkimTemporaryError) {
          // Only this message waits; the rest of the batch goes on.
          ctx.log.warn({ mailboxId, code: 'dkim_temporary' }, 'calendar invite check deferred');
          // Left out of the next batches until then, so deferred messages never fill a batch.
          if (deferred.size >= MAX_DEFERRED) deferred.delete(deferred.keys().next().value!);
          deferred.set(row.id, { mailboxId: mailbox.id, until: now() + DKIM_RETRY_DELAY_MS });
          checkAgainAt ??= new Date(now() + DKIM_RETRY_DELAY_MS);
          continue;
        }
        if (isTransient(error)) {
          const code = (error as ProviderError).code;
          ctx.log.warn({ mailboxId, code }, 'calendar invite read deferred');
          const retryAfter = (error as ProviderError).retryAfterMs ?? 0;
          const base = Math.min(
            RETRY_MS.max,
            RETRY_MS.min * 2 ** Math.min(ctx.job.attempts ?? 0, 8),
          );
          retryAt = new Date(now() + Math.max(retryAfter, base));
          break;
        }
        // Anything else (the part is gone, refused, malformed beyond the reader): unreadable.
        const code = error instanceof ProviderError ? error.code : 'failed';
        ctx.log.warn({ mailboxId, code }, 'calendar invite unreadable');
        content = { state: 'unreadable', method: row.calendarMethod };
      }
      const seq = await store(ctx.db, mailbox, row, content, fromAuthenticated);
      if (seq) ctx.notifyChanges(mailbox.organizationId, seq);
    }
    const more = pending.length > BATCH;
    const next = retryAt ?? (more ? new Date(now()) : checkAgainAt);
    if (next) {
      await ctx.db.transaction((tx) =>
        ensureKeyedJobTx(
          tx,
          CALENDAR_JOBS.invites,
          { field: 'mailboxId', value: mailbox.id },
          mailbox.organizationId,
          { runAt: next, exceptJobId: ctx.job.id },
        ),
      );
    }
  }

  async function orphaned(db: Database, at: Date): Promise<OrphanedJob[]> {
    const lookback = new Date(at.getTime() - INVITE_LOOKBACK_DAYS * 86_400_000);
    const result: unknown = await db.execute(sql`
      select mb.id, mb.organization_id as "organizationId" from mail.mailboxes mb
      where mb.status in ('connecting', 'syncing', 'ready', 'error')
        and exists (select 1 from mail.messages m where m.mailbox_id = mb.id
          and ${pendingCondition(lookback)}
          and lower(coalesce(m.addresses->'from'->>'email', '')) <> lower(mb.address))
        and ${noLiveJob(CALENDAR_JOBS.invites, 'mailboxId', sql`mb.id`)}`);
    return (result as { rows: Array<{ id: Id<'mbx'>; organizationId: Id<'org'> }> }).rows.map(
      (row) => ({
        key: { field: 'mailboxId' as const, value: row.id },
        organizationId: row.organizationId,
      }),
    );
  }

  return { handle, orphaned, read, authenticated };
}

/**
 * The `inbound` ingest handler: queues the mailbox's invite job when the batch stored an
 * invitation outside spam and trash. One keyed-job statement, inside mail's transaction.
 */
export const invitesIngestHandler: IngestHandler = async (tx, event) => {
  const found = event.messages.some(
    (message) =>
      message.calendarMethod !== null &&
      !message.folders.includes('spam') &&
      !message.folders.includes('trash'),
  );
  if (!found) return;
  await ensureKeyedJobTx(
    tx,
    CALENDAR_JOBS.invites,
    { field: 'mailboxId', value: event.mailbox.id },
    event.mailbox.organizationId,
  );
};
