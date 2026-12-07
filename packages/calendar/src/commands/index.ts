// SPDX-License-Identifier: AGPL-3.0-only

// Calendar event commands (scope `mailbox`, entity `calendar_event`): create, update, delete,
// respond, remove and undo. Each runs in its command's transaction: it changes the local rows
// (shown at once), queues or coalesces a `calendar.event_ops` row (writeback/outbox.ts) and
// schedules the mailbox's `calendar.writeback` job for when the op is due. They set state, never
// toggle, so a replayed command (same id) is answered from the stored result.
//
// Each result carries `undo`, the record `calendar.command.undo` reads back from the stored
// command (what the command changed, from and to), so an undo works after the op reached the
// provider too. Clients ignore it.
import {
  CALENDAR_COMMANDS,
  CalendarUndoPayload,
  CreateCalendarEventPayload,
  DeleteCalendarEventPayload,
  RemoveCalendarEventPayload,
  RespondCalendarEventPayload,
  UpdateCalendarEventPayload,
  type CalendarEventCommandResult,
  type CalendarUndoResult,
  type EventResponse,
  type EventTime,
} from '@cophrase/contracts';
import { commands, type Transaction, organizationScope, trustedScope } from '@cophrase/db';
import { idFromUuid, type Id } from '@cophrase/ids';
import { createHash } from 'node:crypto';
import { ChangeBuffer } from '@cophrase/mail';
import { googlePatchRefusal } from '@cophrase/mail-providers/google-calendar';
import { defineCommand, ServerError, type CommandContext } from '@cophrase/server';
import { ownProviderEventId } from '../sync/providers.ts';
import { eq } from 'drizzle-orm';
import type { CalendarRow, EventRow } from '../entities.ts';
import { originalStartOf } from '../entities.ts';
import { pushDelete } from '../reconcile.ts';
import { calendars, eventOps, events } from '../schema.ts';
import {
  columnsFor,
  graphExpressible,
  providerPatch,
  valuesOf,
  type FieldMap,
} from '../writeback/fields.ts';
import {
  CALENDAR_WRITEBACK_ACTOR,
  baseOf,
  dbNow,
  emailsAttendees,
  isMeeting,
  lockEvents,
  Outbox,
  payloadOf,
  restoreRows,
  snapshot,
  type OpBase,
  type OpRow,
  type StagedOp,
} from '../writeback/outbox.ts';
import {
  checkEditable,
  findEvent,
  insertPlaceholder,
  lockScope,
  lockTarget,
  originalKeyOf,
  refuse,
  resolveTarget,
  seriesMembers,
  writableMailbox,
  type CommandScope,
  type Target,
} from './context.ts';
import { revertSplit } from '../writeback/split.ts';
import { stageSplit } from './split.ts';
import { changedValues, createValues, patchValues } from './values.ts';

/** What `calendar.command.undo` needs to invert a command. */
export type UndoRecord = { mailboxId: Id<'mbx'>; calendarId: Id<'cal'>; eventId: Id<'cev'> } & (
  | { kind: 'create' }
  | {
      kind: 'update';
      before: FieldMap;
      after: FieldMap;
      /** The command's own choice: the undo emails guests the same way (Google). */
      sendUpdates?: 'all' | 'none' | null;
    }
  | {
      kind: 'delete';
      opId: Id<'ceo'> | null;
      /** A delete that only cancelled an unsent create: the rows and ops it dropped. */
      restore?: OpBase['restore'];
      /** An event without attendees is recreated after the provider deleted it. */
      recreate: FieldMap | null;
    }
  | { kind: 'respond'; before: EventResponse | null; after: EventResponse }
  | { kind: 'remove'; opId: Id<'ceo'> | null }
  | { kind: 'split'; opId: Id<'ceo'> | null; newEventId: Id<'cev'> }
);

export type CommandResult = CalendarEventCommandResult & { undo?: UndoRecord };

function result(
  eventId: Id<'cev'>,
  instanceKey: string | null,
  staged: StagedOp[],
  undo?: UndoRecord,
): CommandResult {
  const ops = staged.filter((s) => s.op !== null);
  return {
    eventId,
    instanceKey,
    opIds: ops.map((s) => s.op!.id),
    dueInSeconds: ops.reduce((max, s) => Math.max(max, s.dueInSeconds), 0),
    undoable: undo !== undefined,
    ...(undo ? { undo } : {}),
  };
}

interface Session {
  scope: CommandScope;
  outbox: Outbox;
  changes: ChangeBuffer;
  graph: boolean;
}

/** Locks the mailbox's gate and calendar, and opens the outbox for this command. */
async function open(
  ctx: CommandContext,
  tx: Transaction,
  mailboxId: Id<'mbx'>,
  calendarId: Id<'cal'>,
  actor?: string,
): Promise<Session> {
  const mailbox = await writableMailbox(ctx, tx, mailboxId);
  const calendar = await lockScope(tx, mailbox, calendarId);
  const changes = new ChangeBuffer(ctx.organizationId, actor ?? ctx.actor);
  const outbox = new Outbox(tx, {
    mailboxId: mailbox.id,
    organizationId: ctx.organizationId,
    provider: mailbox.provider,
    calendar,
    commandId: ctx.commandId,
    now: await dbNow(tx),
    changes,
  });
  return { scope: { mailbox, calendar }, outbox, changes, graph: mailbox.provider === 'microsoft' };
}

async function close(ctx: CommandContext, session: Session): Promise<void> {
  await session.outbox.schedule();
  session.changes.drainTo(ctx.recordChange);
}

const sendUpdatesOf = (session: Session, value: 'all' | 'none' | undefined) =>
  session.graph ? null : (value ?? 'none');

// ---- create -----------------------------------------------------------------------------------

async function stageCreate(
  ctx: CommandContext,
  tx: Transaction,
  session: Session,
  input: {
    id: Id<'cev'>;
    values: FieldMap;
    conference?: 'meet' | 'teams';
    sendUpdates: 'all' | 'none' | undefined;
  },
): Promise<StagedOp> {
  const { mailbox, calendar } = session.scope;
  const values = input.values;
  const start = values.start!;
  if (calendar.accessRole !== 'owner' && calendar.accessRole !== 'writer') {
    refuse('forbidden', 'read_only', 'This calendar is read-only');
  }
  if (input.conference) {
    const allowed =
      calendar.conferenceTypes.includes(input.conference) &&
      (input.conference === 'meet') === !session.graph;
    if (!allowed) {
      refuse(
        'capability_unavailable',
        'conference_unavailable',
        'This calendar cannot add that meeting link',
      );
    }
  }
  if (values.recurrence) {
    if (!('date' in start) && !start.timeZone) {
      refuse('bad_request', 'invalid_recurrence', 'A repeating event needs a time zone');
    }
    if (session.graph && !graphExpressible(values.recurrence, start)) {
      refuse('bad_request', 'invalid_recurrence', 'Outlook cannot repeat an event this way');
    }
  }
  const sendUpdates = sendUpdatesOf(session, input.sendUpdates);
  const providerEventId = ownProviderEventId(mailbox.provider, input.id);
  const self = { email: mailbox.address, name: null, self: true };
  const base = {
    id: input.id,
    organizationId: ctx.organizationId,
    mailboxId: mailbox.id,
    calendarId: calendar.id,
    kind: values.recurrence ? ('master' as const) : ('single' as const),
    providerEventId,
    clientId: input.id,
    transactionId: session.graph ? input.id : null,
    organizer: self,
    conference: input.conference
      ? { provider: input.conference, joinUrl: null, pending: true }
      : null,
    revision: 1,
  };
  const empty = {
    summary: '',
    location: null,
    description: null,
    descriptionType: null,
    startAt: null,
    endAt: null,
    startDate: null,
    endDate: null,
    timeZone: null,
    recurrence: null,
    attendees: [],
    reminders: { useDefault: true, overrides: [] },
    visibility: 'default' as const,
    transparency: 'opaque' as const,
    conference: null,
    selfResponse: null,
    kind: base.kind,
  };
  const [row] = await tx
    .insert(events)
    .values(
      organizationScope(ctx).values({
        ...base,
        ...columnsFor(empty, values),
        conference: base.conference,
      }),
    )
    .returning();
  await session.outbox.load([row!.id]);
  const fields = [
    ...(Object.keys(values) as (keyof FieldMap)[]),
    ...(input.conference ? (['conference'] as const) : []),
  ];
  const staged = await session.outbox.insert({
    eventId: row!.id,
    kind: 'create',
    fields,
    payload: { values, ...(input.conference ? { conference: input.conference } : {}) },
    base: {},
    providerEventId,
    sendUpdates,
    emails: emailsAttendees(mailbox.provider, isMeeting(row!), sendUpdates),
  });
  await session.outbox.refresh(row!.id);
  return staged;
}

export const createEvent = defineCommand({
  type: CALENDAR_COMMANDS.createEvent,
  apiScope: 'send',
  payload: CreateCalendarEventPayload,
  async handle(ctx, payload, tx): Promise<CommandResult> {
    const [calendar] = await tx
      .select()
      .from(calendars)
      .where(
        organizationScope(ctx.organizationId).where(
          calendars,
          eq(calendars.id, payload.calendarId),
        ),
      );
    if (!calendar) refuse('not_found', 'not_found', 'Calendar not found');
    const session = await open(ctx, tx, calendar.mailboxId, calendar.id);
    const values = createValues(payload.fields, session.scope.mailbox.address);
    const staged = await stageCreate(ctx, tx, session, {
      id: payload.id,
      values,
      ...(payload.conference ? { conference: payload.conference } : {}),
      sendUpdates: payload.sendUpdates,
    });
    await close(ctx, session);
    return result(payload.id, null, [staged], {
      kind: 'create',
      mailboxId: calendar.mailboxId,
      calendarId: calendar.id,
      eventId: payload.id,
    });
  },
});

// ---- update -----------------------------------------------------------------------------------

/** Rows locked for a target, plus a series' members when the change covers them. */
async function lockWithMembers(tx: Transaction, target: Target, withMembers: boolean) {
  const master = target.kind === 'row' ? (withMembers ? target.row : null) : target.master;
  const members = master && withMembers ? await seriesMembers(tx, master) : [];
  const locked = await lockTarget(
    tx,
    target,
    members.map((row) => row.id),
  );
  const fresh = members.length
    ? await lockEvents(
        tx,
        members.map((row) => row.id),
      )
    : [];
  return { target: locked, members: fresh };
}

export const updateEvent = defineCommand({
  type: CALENDAR_COMMANDS.updateEvent,
  apiScope: 'send',
  payload: UpdateCalendarEventPayload,
  async handle(ctx, payload, tx): Promise<CommandResult> {
    const found = await findEvent(ctx, tx, payload.eventId);
    const session = await open(ctx, tx, found.mailboxId, found.calendarId);
    const { mailbox, calendar } = session.scope;
    const resolved = await resolveTarget(
      tx,
      mailbox.provider,
      found,
      payload.instanceKey,
      payload.scope,
    );
    const split = resolved.kind === 'split';
    const { target, members } = await lockWithMembers(tx, resolved, split);
    const sendUpdates = sendUpdatesOf(session, payload.sendUpdates);

    if (target.kind === 'split') {
      const values = patchValues(payload.patch, target.master, mailbox.address);
      checkEditable(target.master, calendar, Object.keys(values));
      const staged = await stageSplit(tx, session.outbox, {
        master: target.master,
        members,
        calendar,
        provider: mailbox.provider,
        originalStart: target.originalStart,
        values,
        sendUpdates,
        instanceKey: target.instanceKey,
      });
      if (!staged.whole) {
        await close(ctx, session);
        return result(staged.newEventId!, staged.newInstanceKey, [staged.staged], {
          kind: 'split',
          mailboxId: mailbox.id,
          calendarId: calendar.id,
          eventId: target.master.id,
          opId: staged.staged.op?.id ?? null,
          newEventId: staged.newEventId!,
        });
      }
      // Split at the first remaining occurrence: the whole series changes.
      return finishUpdate(ctx, session, {
        row: target.master,
        values: changedValues(values, target.master, session.graph),
        sendUpdates,
        instanceKey: null,
        scope: 'all',
      });
    }

    const row =
      target.kind === 'virtual'
        ? await insertPlaceholder(tx, target.master, target.originalStart, 'exception')
        : target.row;
    const values = patchValues(payload.patch, row, mailbox.address);
    const member = row.kind !== 'single' && row.kind !== 'master';
    if (member && values.recurrence !== undefined) {
      refuse('bad_request', 'invalid_recurrence', 'An occurrence cannot repeat');
    }
    checkEditable(target.kind === 'virtual' ? target.master : row, calendar, Object.keys(values));
    const changed = changedValues(values, row, session.graph);
    return finishUpdate(ctx, session, {
      row,
      values: changed,
      sendUpdates,
      instanceKey: target.instanceKey,
      scope: target.kind === 'virtual' || member ? 'this' : 'all',
      ...(target.kind === 'virtual'
        ? {
            target: {
              masterId: target.master.id,
              masterProviderId: target.master.providerEventId!,
              originalStart: target.originalStart,
            },
          }
        : {}),
    });
  },
});

async function finishUpdate(
  ctx: CommandContext,
  session: Session,
  input: {
    row: EventRow;
    values: FieldMap;
    sendUpdates: 'all' | 'none' | null;
    instanceKey: string | null;
    scope: 'this' | 'all';
    target?: { masterId: Id<'cev'>; masterProviderId: string; originalStart: EventTime };
  },
): Promise<CommandResult> {
  const { mailbox, calendar } = session.scope;
  const { row, values } = input;
  const fields = Object.keys(values);
  if (session.graph && values.recurrence) {
    const start = values.start ?? valuesOf(row, ['start']).start!;
    if (!graphExpressible(values.recurrence, start)) {
      refuse('bad_request', 'invalid_recurrence', 'Outlook cannot repeat an event this way');
    }
  }
  if (!session.graph && fields.length > 0) {
    const refused = googlePatchRefusal(
      row.eventType,
      providerPatch(values, { start: valuesOf(row, ['start']).start! }),
    );
    if (refused.length > 0)
      refuse('forbidden', 'read_only', 'This kind of event cannot change that');
  }
  const instanceKey = input.instanceKey ?? (row.kind === 'single' ? row.id : null);
  if (fields.length === 0) {
    // Nothing changes (a placeholder made for it stays harmless: it shows the occurrence as is).
    await close(ctx, session);
    return result(row.id, instanceKey, []);
  }
  await session.outbox.load([row.id]);
  const meeting = isMeeting(row) || (values.attendees ?? []).some((a) => !a.self && !a.resource);
  const before = valuesOf(row, fields as (keyof FieldMap)[]);
  const staged = await session.outbox.stageFields(row, values, {
    sendUpdates: input.sendUpdates,
    emails: emailsAttendees(mailbox.provider, meeting, input.sendUpdates),
    instanceKey: input.instanceKey,
    scope: input.scope,
    ...(input.target ? { target: input.target } : {}),
    graph: session.graph,
  });
  await close(ctx, session);
  return result(row.id, instanceKey, [staged], {
    kind: 'update',
    mailboxId: mailbox.id,
    calendarId: calendar.id,
    eventId: row.id,
    before,
    after: values,
    sendUpdates: input.sendUpdates,
  });
}

// ---- delete and remove --------------------------------------------------------------------------

interface DeleteInput {
  kind: 'delete' | 'remove';
  sendUpdates: 'all' | 'none' | null;
  comment?: string;
}

/**
 * Deletes the target locally and queues its op. A delete of an event whose create never left
 * the outbox drops both, and nothing reaches the provider.
 */
async function stageDelete(
  tx: Transaction,
  session: Session,
  target: Target,
  members: EventRow[],
  input: DeleteInput,
): Promise<{ staged: StagedOp; eventId: Id<'cev'>; instanceKey: string | null; undo: UndoRecord }> {
  const { mailbox, calendar } = session.scope;
  const outbox = session.outbox;
  const common = { mailboxId: mailbox.id, calendarId: calendar.id };
  if (target.kind === 'split') throw new Error('unreachable');

  // "This occurrence" of a Google series becomes a cancelled occurrence (a row that hides it).
  if (target.kind === 'virtual' || (target.kind === 'row' && target.master && !session.graph)) {
    const master = target.master!;
    let row: EventRow;
    let restore: NonNullable<OpBase['restore']>;
    if (target.kind === 'virtual') {
      row = await insertPlaceholder(tx, master, target.originalStart, 'cancelled');
      restore = { rows: [], ops: [] };
      await outbox.load([row.id]);
      await outbox.refresh(row.id);
    } else {
      row = target.row;
      await outbox.load([row.id]);
      restore = { rows: [snapshot(row)], ops: [] };
      for (const op of [...outbox.ops(row.id)]) {
        if (op.state !== 'queued') continue;
        restore.ops.push(snapshot(op));
        await outbox.drop(op);
      }
      await tx
        .update(events)
        .set({ kind: 'cancelled', status: 'cancelled' })
        .where(
          // The caller's calendar (`lockScope`, in the request's workspace).
          organizationScope(trustedScope(calendar.organizationId)).where(
            events,
            eq(events.id, row.id),
          ),
        );
      row = await outbox.refresh(row.id);
    }
    const staged = await outbox.insert({
      eventId: row.id,
      kind: input.kind === 'remove' ? 'remove' : 'delete',
      fields: [],
      payload: {
        ...(input.comment !== undefined ? { comment: input.comment } : {}),
        ...(target.kind === 'virtual'
          ? {
              target: {
                masterId: master.id,
                masterProviderId: master.providerEventId!,
                originalStart: target.originalStart,
              },
            }
          : {}),
      },
      base: {
        restore: {
          ...restore,
          placeholder: target.kind === 'virtual' ? row.id : undefined,
        },
      },
      providerEventId: row.providerEventId,
      instanceKey: target.instanceKey,
      scope: 'this',
      sendUpdates: input.sendUpdates,
      emails:
        input.kind === 'delete' &&
        emailsAttendees(mailbox.provider, isMeeting(master), input.sendUpdates),
    });
    return {
      staged,
      eventId: row.id,
      instanceKey: target.instanceKey,
      undo: {
        kind: input.kind === 'remove' ? 'remove' : 'delete',
        ...common,
        eventId: row.id,
        opId: staged.op?.id ?? null,
        recreate: null,
      } as UndoRecord,
    };
  }

  const row = target.row;
  const rows = [row, ...members.filter((m) => m.id !== row.id)];
  await outbox.load(rows.map((r) => r.id));
  const ops = outbox.ops(row.id);
  const unsentCreate =
    ops[0]?.kind === 'create' &&
    ops[0].state === 'queued' &&
    rows.every((r) => !outbox.hasInFlight(r.id));
  const restore = await outbox.removeRows(rows);
  const meeting = isMeeting(row);
  const recreate =
    input.kind === 'delete' && !meeting && (row.kind === 'single' || row.kind === 'master')
      ? valuesOf(row, [
          'summary',
          'location',
          'description',
          'start',
          'end',
          'recurrence',
          'reminders',
          'visibility',
          'transparency',
        ])
      : null;
  if (unsentCreate) {
    return {
      staged: { op: null, dueInSeconds: 0 },
      eventId: row.id,
      instanceKey: target.instanceKey,
      undo: { kind: 'delete', ...common, eventId: row.id, opId: null, restore, recreate: null },
    };
  }
  const organizer = row.organizer === null || row.organizer.self;
  const kind =
    input.kind === 'remove'
      ? 'remove'
      : session.graph && meeting && organizer
        ? 'cancel'
        : 'delete';
  const staged = await outbox.insert({
    eventId: row.id,
    kind,
    fields: [],
    payload: input.comment !== undefined ? { comment: input.comment } : {},
    base: { restore },
    providerEventId: row.providerEventId,
    instanceKey: target.instanceKey,
    scope: row.kind === 'master' ? 'all' : row.kind === 'single' ? null : 'this',
    sendUpdates: input.sendUpdates,
    emails:
      input.kind === 'delete' && emailsAttendees(mailbox.provider, meeting, input.sendUpdates),
  });
  return {
    staged,
    eventId: row.id,
    instanceKey: target.instanceKey,
    undo:
      input.kind === 'remove'
        ? { kind: 'remove', ...common, eventId: row.id, opId: staged.op?.id ?? null }
        : { kind: 'delete', ...common, eventId: row.id, opId: staged.op?.id ?? null, recreate },
  };
}

export const deleteEvent = defineCommand({
  type: CALENDAR_COMMANDS.deleteEvent,
  apiScope: 'send',
  payload: DeleteCalendarEventPayload,
  async handle(ctx, payload, tx): Promise<CommandResult> {
    const found = await findEvent(ctx, tx, payload.eventId);
    const session = await open(ctx, tx, found.mailboxId, found.calendarId);
    const { mailbox, calendar } = session.scope;
    if (payload.scope === 'following') {
      refuse(
        'bad_request',
        'series_not_editable',
        'Delete "this and following" by editing the series end',
      );
    }
    const resolved = await resolveTarget(
      tx,
      mailbox.provider,
      found,
      payload.instanceKey,
      payload.scope,
    );
    const series = resolved.kind === 'row' && resolved.row.kind === 'master';
    const { target, members } = await lockWithMembers(tx, resolved, series);
    const subject = target.kind === 'row' ? target.row : target.master;
    checkEditable(subject, calendar, ['start']);
    const out = await stageDelete(tx, session, target, members, {
      kind: 'delete',
      sendUpdates: sendUpdatesOf(session, payload.sendUpdates),
      ...(payload.comment !== undefined ? { comment: payload.comment } : {}),
    });
    await close(ctx, session);
    return result(out.eventId, out.instanceKey, [out.staged], out.undo);
  },
});

export const removeEvent = defineCommand({
  type: CALENDAR_COMMANDS.removeEvent,
  apiScope: 'send',
  payload: RemoveCalendarEventPayload,
  async handle(ctx, payload, tx): Promise<CommandResult> {
    const found = await findEvent(ctx, tx, payload.eventId);
    const session = await open(ctx, tx, found.mailboxId, found.calendarId);
    const { mailbox } = session.scope;
    const resolved = await resolveTarget(tx, mailbox.provider, found, undefined, 'all');
    const series = resolved.kind === 'row' && resolved.row.kind === 'master';
    const { target, members } = await lockWithMembers(tx, resolved, series);
    const subject = target.kind === 'row' ? target.row : target.master;
    if (subject.organizer === null || subject.organizer.self) {
      refuse('forbidden', 'read_only', 'The organizer deletes the event instead');
    }
    const out = await stageDelete(tx, session, target, members, {
      kind: 'remove',
      sendUpdates: 'none',
    });
    await close(ctx, session);
    return result(out.eventId, out.instanceKey, [out.staged], out.undo);
  },
});

// ---- respond ------------------------------------------------------------------------------------

export const respondEvent = defineCommand({
  type: CALENDAR_COMMANDS.respond,
  apiScope: 'send',
  payload: RespondCalendarEventPayload,
  async handle(ctx, payload, tx): Promise<CommandResult> {
    const found = await findEvent(ctx, tx, payload.eventId);
    const session = await open(ctx, tx, found.mailboxId, found.calendarId);
    const { mailbox, calendar } = session.scope;
    const resolved = await resolveTarget(
      tx,
      mailbox.provider,
      found,
      payload.instanceKey,
      payload.scope,
    );
    const { target } = await lockWithMembers(tx, resolved, false);
    if (target.kind === 'split') throw new Error('unreachable');
    const subject = target.kind === 'row' ? target.row : target.master;
    const invited =
      subject.selfResponse !== null || subject.attendees.some((a) => a.self && !a.organizer);
    if (!invited || subject.organizer?.self) {
      refuse('forbidden', 'read_only', 'Only an invited attendee can respond');
    }
    const row =
      target.kind === 'virtual'
        ? await insertPlaceholder(tx, target.master, target.originalStart, 'exception')
        : target.row;
    const instanceKey = target.instanceKey ?? (row.kind === 'single' ? row.id : null);
    if (row.selfResponse === payload.response && payload.comment === undefined) {
      await close(ctx, session);
      return result(row.id, instanceKey, []);
    }
    await session.outbox.load([row.id]);
    const before = row.selfResponse;
    const staged = await session.outbox.stageResponse(row, payload.response, {
      sendResponse: payload.sendResponse,
      ...(payload.comment !== undefined ? { comment: payload.comment } : {}),
      emails: payload.sendResponse,
      instanceKey: target.instanceKey,
      scope:
        target.kind === 'virtual' || (row.kind !== 'single' && row.kind !== 'master')
          ? 'this'
          : 'all',
      ...(target.kind === 'virtual'
        ? {
            target: {
              masterId: target.master.id,
              masterProviderId: target.master.providerEventId!,
              originalStart: target.originalStart,
            },
          }
        : {}),
    });
    await close(ctx, session);
    return result(row.id, instanceKey, [staged], {
      kind: 'respond',
      mailboxId: mailbox.id,
      calendarId: calendar.id,
      eventId: row.id,
      before,
      after: payload.response,
    });
  },
});

// ---- undo ---------------------------------------------------------------------------------------

type Skip = CalendarUndoResult['skipped'][number]['reason'];

/** The id an undone delete's event is recreated under: one per undone command. */
function recreatedId(commandId: Id<'cmd'>): Id<'cev'> {
  const hex = createHash('sha256').update(`undo:${commandId}`).digest('hex');
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  return idFromUuid('cev', uuid);
}

async function undoOne(
  ctx: CommandContext,
  tx: Transaction,
  record: UndoRecord,
  commandId: Id<'cmd'>,
): Promise<Skip | null> {
  let session: Session;
  try {
    session = await open(ctx, tx, record.mailboxId, record.calendarId);
  } catch (error) {
    if (error instanceof ServerError) return 'calendar_unavailable';
    throw error;
  }
  const outbox = session.outbox;
  const [row] = await lockEvents(tx, [record.eventId]);
  const finish = async (skip: Skip | null) => {
    await close(ctx, session);
    return skip;
  };

  const opById = async (opId: Id<'ceo'> | null): Promise<OpRow | undefined> => {
    if (!opId) return undefined;
    const [op] = await tx
      .select()
      .from(eventOps)
      .where(organizationScope(ctx).where(eventOps, eq(eventOps.id, opId)))
      .for('update');
    return op;
  };

  switch (record.kind) {
    case 'create': {
      if (!row) return finish('superseded');
      await outbox.load([row.id]);
      const ops = outbox.ops(row.id);
      if (ops[0]?.kind === 'create' && ops[0].state === 'queued') {
        await outbox.removeRows([row]);
        return finish(null);
      }
      // Already sent: an undone create deletes (guests, if any, get a cancellation).
      await stageDelete(
        tx,
        session,
        { kind: 'row', row, master: null, instanceKey: null },
        row.kind === 'master' ? await seriesMembers(tx, row) : [],
        { kind: 'delete', sendUpdates: session.graph ? null : 'all' },
      );
      return finish(null);
    }
    case 'update': {
      if (!row) return finish('superseded');
      const fields = (Object.keys(record.after) as (keyof FieldMap)[]).filter((field) => {
        const current = valuesOf(row, [field]);
        return (
          JSON.stringify(normalize(current[field])) ===
          JSON.stringify(normalize(record.after[field]))
        );
      });
      if (fields.length === 0) return finish('superseded');
      await outbox.load([row.id]);
      const values = Object.fromEntries(fields.map((f) => [f, record.before[f]])) as FieldMap;
      const sendUpdates =
        record.sendUpdates !== undefined
          ? record.sendUpdates
          : (outbox.lastQueued(row.id)?.sendUpdates ?? (session.graph ? null : 'none'));
      await outbox.stageFields(row, values, {
        sendUpdates,
        emails: emailsAttendees(session.scope.mailbox.provider, isMeeting(row), sendUpdates),
        scope: row.kind === 'single' || row.kind === 'master' ? 'all' : 'this',
        graph: session.graph,
      });
      return finish(null);
    }
    case 'respond': {
      if (!row) return finish('superseded');
      if (row.selfResponse !== record.after) return finish('superseded');
      await outbox.load([row.id]);
      const last = outbox.lastQueued(row.id);
      if (record.before === null || record.before === 'needsAction') {
        if (last?.kind !== 'respond' || (baseOf(last).values?.response ?? null) !== record.before) {
          return finish('already_sent');
        }
        await outbox.drop(last);
        await outbox.applyLocal(row, { response: record.before });
        return finish(null);
      }
      await outbox.stageResponse(row, record.before, {
        sendResponse: payloadOf(last ?? { payload: {} }).sendResponse ?? true,
        emails: true,
        scope: row.kind === 'single' || row.kind === 'master' ? 'all' : 'this',
      });
      return finish(null);
    }
    case 'delete':
    case 'remove': {
      // Undoing twice changes nothing more: a row already back is `superseded`.
      const back = row !== undefined && row.kind !== 'cancelled';
      if (record.kind === 'delete' && record.restore) {
        if (back) return finish('superseded');
        await restoreRows(tx, record.restore, session.scope.calendar, session.changes);
        return finish(null);
      }
      const op = await opById(record.opId);
      if (op?.state === 'queued') {
        await tx
          .delete(eventOps)
          .where(organizationScope(ctx).where(eventOps, eq(eventOps.id, op.id)));
        await undoDeleteLocally(tx, op, session);
        return finish(null);
      }
      // In flight: the provider may be deleting it right now.
      if (op?.state === 'in_flight') return finish('already_sent');
      if (back) return finish('superseded');
      if (record.kind === 'delete' && record.recreate) {
        // One recreation per undone command, whatever number of undos asks for it.
        const id = recreatedId(commandId);
        const [existing] = await tx
          .select({ id: events.id })
          .from(events)
          .where(organizationScope(ctx).where(events, eq(events.id, id)));
        if (existing) return finish('superseded');
        await stageCreate(ctx, tx, session, {
          id,
          values: record.recreate,
          sendUpdates: undefined,
        });
        return finish(null);
      }
      return finish('already_sent');
    }
    case 'split': {
      const op = await opById(record.opId);
      if (op?.state !== 'queued' || op.step !== 0 || !row) return finish('already_sent');
      await tx
        .delete(eventOps)
        .where(organizationScope(ctx).where(eventOps, eq(eventOps.id, op.id)));
      await revertSplit(tx, session.changes, op, row, session.scope.calendar);
      return finish(null);
    }
  }
}

function normalize(value: unknown): unknown {
  if (value && typeof value === 'object' && 'instant' in value) {
    const time = value as { instant: string; timeZone: string | null };
    return { instant: new Date(time.instant).toISOString(), timeZone: time.timeZone };
  }
  return value;
}

/** Puts back what a queued delete or remove took away locally. */
export async function undoDeleteLocally(
  tx: Transaction,
  op: OpRow,
  session: { scope: { calendar: CalendarRow }; changes: ChangeBuffer },
): Promise<void> {
  const restore = baseOf(op).restore;
  if (restore?.placeholder) {
    const [placeholder] = await lockEvents(tx, [restore.placeholder]);
    if (placeholder) {
      await tx
        .delete(events)
        .where(
          organizationScope(trustedScope(session.scope.calendar.organizationId)).where(
            events,
            eq(events.id, placeholder.id),
          ),
        );
      pushDelete(session.changes, placeholder);
    }
  }
  if (restore) await restoreRows(tx, restore, session.scope.calendar, session.changes);
}

export const undoCommands = defineCommand({
  type: CALENDAR_COMMANDS.undo,
  apiScope: 'send',
  payload: CalendarUndoPayload,
  async handle(ctx, payload, tx): Promise<CalendarUndoResult> {
    const records: Array<{ commandId: Id<'cmd'>; record: UndoRecord | null }> = [];
    for (const commandId of payload.commandIds) {
      const [stored] = await tx
        .select({
          result: commands.result,
          actor: commands.actor,
          organizationId: commands.organizationId,
        })
        .from(commands)
        .where(organizationScope(ctx).where(commands, eq(commands.id, commandId)));
      const response = stored?.result as { status?: string; result?: CommandResult } | null;
      const valid =
        stored &&
        stored.organizationId === ctx.organizationId &&
        stored.actor === ctx.actor &&
        response?.status === 'applied';
      records.push({ commandId, record: valid ? (response?.result?.undo ?? null) : null });
    }
    // One account lock order across mailboxes: by mailbox id, then newest command first.
    const order = records
      .map((entry, index) => ({ ...entry, index }))
      .sort((a, b) =>
        (a.record?.mailboxId ?? '') === (b.record?.mailboxId ?? '')
          ? b.index - a.index
          : (a.record?.mailboxId ?? '') < (b.record?.mailboxId ?? '')
            ? -1
            : 1,
      );
    const skipped: CalendarUndoResult['skipped'] = [];
    let undone = 0;
    for (const entry of order) {
      if (!entry.record) {
        skipped.push({ commandId: entry.commandId, reason: 'not_found' });
        continue;
      }
      const skip = await undoOne(ctx, tx, entry.record, entry.commandId);
      if (skip) skipped.push({ commandId: entry.commandId, reason: skip });
      else undone += 1;
    }
    return { undone, skipped };
  },
});

export const calendarCommands = [
  createEvent,
  updateEvent,
  deleteEvent,
  removeEvent,
  respondEvent,
  undoCommands,
] as const;

export { CALENDAR_WRITEBACK_ACTOR, originalKeyOf, originalStartOf };
