// SPDX-License-Identifier: AGPL-3.0-only

// `calendar.invite.respond` and `calendar.invite.add`: the only ways an invitation in mail
// changes anything, and only on the user's click (a command from the client).
//
// Respond routes as the card says (`decideInvite`): through the linked event's respond command
// (the write-back's `calendar.event.respond` handler, in this transaction), else as an iMIP
// REPLY for a verified REQUEST the user is invited to, queued in the send pipeline and recorded
// on the invite (`replied_response`), which is what the card shows for it afterwards.
//
// Add imports a verified REQUEST without a linked event into a writable calendar: Google through
// `events.import` with a canonical ICS written from our own parse of the part (re-read now and
// required to match the verified UID and organizer; the adapter's precondition is a verified
// invite), Outlook as a plain event without attendees (a Graph create with attendees
// would email them invitations from the user). Both are idempotent: Google refuses a UID it
// already has, Graph finds a repeat by the client id derived from the invite and calendar.
import { organizationScope, trustedScope } from '@cophrase/db';
import { createHash } from 'node:crypto';
import {
  AddInviteToCalendarPayload,
  CALENDAR_COMMANDS,
  RespondCalendarEventPayload,
  RespondToInvitePayload,
  type AddInviteToCalendarResult,
  type InviteRefusal,
  type RespondToInviteResult,
} from '@cophrase/contracts';
import type { Database, Transaction } from '@cophrase/db';
import { idFromUuid, type Id } from '@cophrase/ids';
import {
  CALENDAR_JOBS,
  ChangeBuffer,
  ensureKeyedJobTx,
  loadMailbox,
  type SyncEngine,
} from '@cophrase/mail';
import { messages } from '@cophrase/mail/schema';
import { ProviderError } from '@cophrase/mail-providers';
import { eq } from 'drizzle-orm';
import type { ProviderEventInput, ProviderEventTime } from '@cophrase/mail-providers/calendar';
import {
  ServerError,
  defineCommand,
  type CommandContext,
  type CommandDefinition,
  type RequestContext,
} from '@cophrase/server';
import { respondEvent, type CommandResult } from '../commands/index.ts';
import { ImipReplyError, canonicalIcs, parseItip } from '../ics/index.ts';
import { normalizeAddress } from './verify.ts';
import { calendarAdapterFor, type CalendarAdapterSettings } from '../sync/adapter.ts';
import {
  decideInvite,
  loadInvite,
  writableCalendars,
  type InviteCapabilities,
  type LoadedInvite,
} from './detail.ts';
import { imipReplyRequest, type ImipReplySender } from './imip.ts';
import { recordInviteReply } from './store.ts';

export interface InviteCommandDeps {
  db: () => Database;
  engine?: SyncEngine;
  adapters?: CalendarAdapterSettings;
  sendImipReply?: ImipReplySender;
  now?: () => number;
}

/**
 * Answers through the linked event with the write-back's own `calendar.event.respond` handler,
 * inside this command's transaction (its op, pending field and change log come with it).
 */
async function respondToEvent(
  ctx: CommandContext,
  payload: RespondCalendarEventPayload,
  tx: Transaction,
): Promise<CommandResult> {
  const parsed = RespondCalendarEventPayload.parse(payload);
  return (await respondEvent.handle(ctx, parsed, tx, undefined)) as CommandResult;
}

function refuse(reason: InviteRefusal, message: string): never {
  throw new ServerError(reason === 'calendar_not_writable' ? 'forbidden' : 'conflict', message, {
    reason,
  });
}

export function inviteCapabilities(deps: InviteCommandDeps): InviteCapabilities {
  return { imip: deps.sendImipReply !== undefined };
}

/**
 * The respond payload for exactly the event the card showed (`loaded.linked`): the series or
 * single event as a whole, or the occurrence row itself when linking found that row by the
 * invite's RECURRENCE-ID. The mail's RECURRENCE-ID is never applied to a series on its own: an
 * invite (perhaps unverified) linked to the master by UID answers what the card showed.
 */
export function eventRespondPayload(
  loaded: LoadedInvite,
  payload: RespondToInvitePayload,
): RespondCalendarEventPayload {
  const linked = loaded.linked!;
  const original = linked.originalStartDate ?? linked.originalStartAt?.toISOString() ?? null;
  const member = linked.kind !== 'single' && linked.kind !== 'master' && original !== null;
  return {
    eventId: linked.id,
    ...(member ? { instanceKey: `${linked.id}:${original}` } : {}),
    scope: member ? 'this' : 'all',
    response: payload.response,
    ...(payload.comment ? { comment: payload.comment } : {}),
    sendResponse: payload.sendResponse ?? true,
  };
}

function respondCommand(deps: InviteCommandDeps): CommandDefinition {
  return defineCommand({
    type: CALENDAR_COMMANDS.respondToInvite,
    apiScope: 'send',
    payload: RespondToInvitePayload,
    async handle(ctx, payload, tx): Promise<RespondToInviteResult> {
      const loaded = await loadInvite(tx, ctx, payload.inviteId);
      const decision = decideInvite(loaded, inviteCapabilities(deps));
      if (decision.respond === 'event') {
        const { undo, ...event } = await respondToEvent(
          ctx,
          eventRespondPayload(loaded, payload),
          tx,
        );
        // `calendar.command.undo` reads `result.undo` of the command it is given: lifting the
        // record here makes this command's id undoable like the event's own respond.
        return { route: 'event', event, draftId: null, ...(undo ? { undo } : {}) };
      }
      if (decision.respond === 'imip') {
        const request = imipReplyRequest(
          loaded.invite,
          { email: loaded.mailbox.address, name: loaded.mailbox.displayName ?? null },
          payload.response,
          payload.comment ?? null,
          new Date(deps.now?.() ?? Date.now()),
        );
        const draftId = await deps.sendImipReply!(tx, ctx, request);
        // The answer stays on the invite (no event holds it), for every client's card.
        const changes = new ChangeBuffer(ctx.organizationId, ctx.actor);
        await recordInviteReply(tx, changes, loaded.invite, payload.response);
        changes.drainTo(ctx.recordChange);
        return { route: 'imip', event: null, draftId };
      }
      refuse(decision.respondRefusal ?? 'not_a_request', 'This invitation cannot be answered here');
    },
  });
}

/** A Graph client id (a `cev_` id) derived from the invite and calendar: a repeat finds the first. */
export function addClientId(inviteId: Id<'civ'>, calendarId: Id<'cal'>): Id<'cev'> {
  const bytes = createHash('sha256').update(`${inviteId}:${calendarId}`).digest().subarray(0, 16);
  bytes[6] = 0x70 | (bytes[6]! & 0x0f);
  bytes[8] = 0x80 | (bytes[8]! & 0x3f);
  const hex = bytes.toString('hex');
  return idFromUuid(
    'cev',
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
  );
}

function providerTime(
  time: { instant: string; timeZone: string | null } | { date: string },
): ProviderEventTime {
  return 'date' in time
    ? { date: time.date }
    : { instant: time.instant, zone: time.timeZone ?? 'UTC' };
}

/** A plain event from the invite (no attendees: nobody is emailed). */
export function plainEventInput(loaded: LoadedInvite): ProviderEventInput | null {
  const { invite } = loaded;
  const start = invite.startDate
    ? { date: invite.startDate }
    : invite.startAt
      ? { instant: invite.startAt.toISOString(), timeZone: invite.timeZone }
      : null;
  const end = invite.endDate
    ? { date: invite.endDate }
    : invite.endAt
      ? { instant: invite.endAt.toISOString(), timeZone: invite.timeZone }
      : null;
  if (!start || !end) return null;
  const organizer = invite.organizer
    ? invite.organizer.name
      ? `${invite.organizer.name} <${invite.organizer.email}>`
      : invite.organizer.email
    : null;
  return {
    summary: invite.summary ?? 'Invitation',
    location: invite.location,
    description: organizer ? `Invitation from ${organizer}` : null,
    start: providerTime(start),
    end: providerTime(end),
  };
}

interface AddPrepared {
  result: AddInviteToCalendarResult;
  mailbox: { id: Id<'mbx'>; organizationId: Id<'org'> };
}

/**
 * What Google imports: the part re-read from the provider, read by our parser, required to be
 * the invite that was verified (same UID and organizer), then written out canonically from that
 * parse. The raw text never reaches Google's reader, so no line ours skipped (or read
 * differently) can change the organizer or UID that was verified.
 */
async function inviteIcs(deps: InviteCommandDeps, loaded: LoadedInvite): Promise<string | null> {
  const db = deps.db();
  const adapter = await deps.engine!.adapterFor(db, loaded.mailbox);
  const [message] = await adapter.getMessages([(await providerMessageId(db, loaded)) ?? '']);
  const part = message?.calendarPart;
  if (!message || !part || part.kind !== 'part') return null;
  const bytes = await adapter.getAttachment(message.providerMessageId, part.attachment);
  const parsed = parseItip(bytes, { expectedMethod: 'REQUEST' });
  if (!parsed.ok || parsed.invite.uid !== loaded.invite.uid) return null;
  const organizer = normalizeAddress(parsed.invite.organizer?.email);
  if (!organizer || organizer !== normalizeAddress(loaded.invite.organizer?.email)) return null;
  try {
    return canonicalIcs(parsed.invite, new Date(deps.now?.() ?? Date.now()));
  } catch (error) {
    if (error instanceof ImipReplyError) return null;
    throw error;
  }
}

async function providerMessageId(db: Database, loaded: LoadedInvite): Promise<string | null> {
  const [row] = await db
    .select({ id: messages.providerMessageId })
    .from(messages)
    .where(
      // The invite's own mailbox's workspace (loaded for the caller by `loadInvite`).
      organizationScope(trustedScope(loaded.mailbox.organizationId)).where(
        messages,
        eq(messages.id, loaded.invite.messageId),
      ),
    );
  return row?.id ?? null;
}

function addCommand(deps: InviteCommandDeps): CommandDefinition {
  return defineCommand({
    type: CALENDAR_COMMANDS.addInvite,
    apiScope: 'triage',
    payload: AddInviteToCalendarPayload,
    async prepare(ctx: RequestContext, payload): Promise<AddPrepared> {
      const db = deps.db();
      const loaded = await loadInvite(db, ctx, payload.inviteId);
      const { invite } = loaded;
      if (invite.state !== 'parsed') refuse('unreadable', 'The invitation could not be read');
      if (invite.method !== 'REQUEST') refuse('not_a_request', 'Only invitations can be added');
      // The import precondition: a verified invite (sender authenticated and the organizer).
      if (!invite.verified) refuse('unverified', 'The invitation could not be verified');
      if (loaded.linked) refuse('already_linked', 'The invitation is already on a calendar');
      const calendar = (await writableCalendars(db, ctx)).find((c) => c.id === payload.calendarId);
      if (!calendar) refuse('calendar_not_writable', 'That calendar cannot be written');
      if (!deps.engine) refuse('calendar_not_writable', 'Calendars are not available');
      const target = await loadMailbox(db, calendar.mailboxId);
      if (!target || target.status === 'removing') {
        refuse('calendar_not_writable', 'That calendar cannot be written');
      }
      const built = await calendarAdapterFor(deps.engine, target, deps.adapters ?? {}, {
        signal: AbortSignal.timeout(30_000),
      });
      try {
        let providerEventId: string;
        let created = true;
        if (calendar.provider !== 'microsoft') {
          const ics =
            loaded.mailbox.provider === 'microsoft' ? null : await inviteIcs(deps, loaded);
          if (!ics || !built.adapter.importIcs) {
            refuse('import_refused', 'This invitation cannot be imported');
          }
          try {
            providerEventId = (await built.adapter.importIcs(calendar.providerCalendarId, ics))
              .providerId;
          } catch (error) {
            if (error instanceof ProviderError && error.code === 'invalid_request') {
              refuse('import_refused', 'The calendar refused the invitation');
            }
            throw error;
          }
        } else {
          const input = plainEventInput(loaded);
          if (!input) refuse('import_refused', 'The invitation has no time');
          const clientId = addClientId(invite.id, calendar.id);
          const existing = await built.adapter.findByClientId(
            calendar.providerCalendarId,
            clientId,
          );
          if (existing) {
            providerEventId = existing.providerId;
            created = false;
          } else {
            const inserted = await built.adapter.insert(calendar.providerCalendarId, input, {
              clientId,
              sendUpdates: 'none',
            });
            providerEventId = inserted.event.providerId;
            created = inserted.created;
          }
        }
        return {
          result: { calendarId: calendar.id, providerEventId, created },
          mailbox: { id: target.id, organizationId: target.organizationId },
        };
      } finally {
        await built.close().catch(() => undefined);
      }
    },
    async handle(_ctx, _payload, tx, prepared: AddPrepared): Promise<AddInviteToCalendarResult> {
      // The new event shows after the calendar's next sync: now.
      await ensureKeyedJobTx(
        tx,
        CALENDAR_JOBS.sync,
        { field: 'mailboxId', value: prepared.mailbox.id },
        prepared.mailbox.organizationId,
      );
      return prepared.result;
    },
  });
}

export function inviteCommands(deps: InviteCommandDeps): CommandDefinition[] {
  return [respondCommand(deps), addCommand(deps)];
}
