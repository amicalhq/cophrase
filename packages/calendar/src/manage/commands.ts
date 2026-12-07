// SPDX-License-Identifier: AGPL-3.0-only

// `calendar.calendar.create`, `.rename` and `.delete`: calendars made, renamed or deleted at the
// provider, on the user's click (Settings → Calendars). Owner only, and only with the
// `calendarManage` capability (the full calendar scope). The provider call runs in `prepare`;
// the handler marks the account's calendar list stale and schedules its sync, which brings the
// change into the local calendar rows (calendars.ts) at once.
//
// Delete is refused for the primary calendar and for one the user does not own: deleting a
// calendar deletes its events at the provider.
import {
  CALENDAR_COMMANDS,
  CreateCalendarPayload,
  DeleteCalendarPayload,
  RenameCalendarPayload,
  type CreateCalendarResult,
} from '@cophrase/contracts';
import { organizationScope, trustedScope, type Database, type Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import {
  CALENDAR_JOBS,
  ensureKeyedJobTx,
  providerFailure,
  withPriority,
  type MailboxRow,
  type SyncEngine,
} from '@cophrase/mail';
import { mailboxes } from '@cophrase/mail/schema';
import { ProviderError } from '@cophrase/mail-providers';
import type { CalendarAdapter } from '@cophrase/mail-providers/calendar';
import { defineCommand, type CommandDefinition, type RequestContext } from '@cophrase/server';
import { eq, ne, sql } from 'drizzle-orm';
import { refuse } from '../commands/context.ts';
import { accountStates, calendars } from '../schema.ts';
import {
  CalendarAccessLost,
  calendarAdapterFor,
  type CalendarAdapterSettings,
} from '../sync/adapter.ts';

export interface ManageCalendarDeps {
  db: () => Database;
  engine?: SyncEngine;
  adapters?: CalendarAdapterSettings;
}

interface Prepared<T> {
  mailbox: { id: Id<'mbx'>; organizationId: Id<'org'> };
  result: T;
}

/** The caller's own Google or Outlook mailbox, with calendar on and the manage capability. */
async function managedMailbox(
  db: Database,
  ctx: RequestContext,
  mailboxId: Id<'mbx'>,
): Promise<MailboxRow> {
  const [mailbox] = await db
    .select()
    .from(mailboxes)
    .where(
      organizationScope(ctx.organizationId).where(
        mailboxes,
        eq(mailboxes.id, mailboxId),
        eq(mailboxes.ownerType, 'user'),
        eq(mailboxes.ownerUserId, ctx.userId),
        ne(mailboxes.status, 'removing'),
      ),
    );
  if (!mailbox) refuse('not_found', 'not_found', 'Account not found');
  if (mailbox.provider === 'imap' || !mailbox.services.includes('calendar')) {
    refuse('capability_unavailable', 'calendar_unavailable', 'Calendars cannot be managed here');
  }
  if (mailbox.status === 'reconnect_required') {
    refuse('capability_unavailable', 'reconnect_required', 'The account needs to be reconnected');
  }
  if (!mailbox.capabilities.calendarManage) {
    refuse('capability_unavailable', 'no_write_access', 'Calendar access was not granted');
  }
  return mailbox;
}

/** A live calendar of the caller's own account. */
async function ownCalendar(db: Database, ctx: RequestContext, calendarId: Id<'cal'>) {
  const [calendar] = await db
    .select()
    .from(calendars)
    .where(organizationScope(ctx.organizationId).where(calendars, eq(calendars.id, calendarId)));
  if (!calendar || calendar.removedAt) refuse('not_found', 'not_found', 'Calendar not found');
  const mailbox = await managedMailbox(db, ctx, calendar.mailboxId);
  return { calendar, mailbox };
}

async function withCalendarAdapter<T>(
  deps: ManageCalendarDeps,
  mailbox: MailboxRow,
  fn: (adapter: CalendarAdapter) => Promise<T>,
): Promise<T> {
  const engine = deps.engine;
  if (!engine)
    refuse('capability_unavailable', 'calendar_unavailable', 'Calendars are not available');
  // A user is waiting: ahead of background sync in the mailbox's token bucket.
  return withPriority(async () => {
    const built = await calendarAdapterFor(engine, mailbox, deps.adapters ?? {}, {
      signal: AbortSignal.timeout(30_000),
    });
    try {
      return await fn(built.adapter);
    } catch (error) {
      // A scope refusal (the scope guard's `CalendarAccessLost`: the grant was narrowed at the
      // provider after the capability was stored) or a plain 403: the reconnect path.
      if (
        error instanceof CalendarAccessLost ||
        (error instanceof ProviderError && error.code === 'not_supported')
      ) {
        refuse('capability_unavailable', 'no_write_access', 'Calendar access was not granted');
      }
      providerFailure(error);
    } finally {
      await built.close().catch(() => undefined);
    }
  });
}

function refuseUnsupported(): never {
  refuse('capability_unavailable', 'calendar_unavailable', 'Calendars cannot be managed here');
}

/**
 * The list is stale now: the next sync, scheduled at once, re-reads it. `list_requested_at`
 * survives a run already in flight that read the list before this write (calendars.ts).
 */
async function refreshList(tx: Transaction, mailbox: Prepared<unknown>['mailbox']) {
  await tx
    .update(accountStates)
    .set({
      listSyncedAt: null,
      // Milliseconds, as the sync reads it back into a Date and compares it.
      listRequestedAt: sql`date_trunc('milliseconds', clock_timestamp())`,
      updatedAt: sql`now()`,
    })
    .where(
      // The caller's own mailbox (`managedMailbox`, read in the request's workspace).
      organizationScope(trustedScope(mailbox.organizationId)).where(
        accountStates,
        eq(accountStates.mailboxId, mailbox.id),
      ),
    );
  await ensureKeyedJobTx(
    tx,
    CALENDAR_JOBS.sync,
    { field: 'mailboxId', value: mailbox.id },
    mailbox.organizationId,
  );
}

const ref = (mailbox: MailboxRow) => ({ id: mailbox.id, organizationId: mailbox.organizationId });

export function manageCalendarCommands(deps: ManageCalendarDeps): CommandDefinition[] {
  const create = defineCommand({
    type: CALENDAR_COMMANDS.createCalendar,
    apiScope: 'settings',
    payload: CreateCalendarPayload,
    async prepare(ctx, payload): Promise<Prepared<CreateCalendarResult>> {
      const mailbox = await managedMailbox(deps.db(), ctx, payload.mailboxId);
      const created = await withCalendarAdapter(deps, mailbox, (adapter) => {
        if (!adapter.createCalendar) refuseUnsupported();
        return adapter.createCalendar(payload.name);
      });
      return {
        mailbox: ref(mailbox),
        result: { mailboxId: mailbox.id, providerCalendarId: created.providerId },
      };
    },
    async handle(_ctx, _payload, tx, prepared) {
      await refreshList(tx, prepared.mailbox);
      return prepared.result;
    },
  });

  const rename = defineCommand({
    type: CALENDAR_COMMANDS.renameCalendar,
    apiScope: 'settings',
    payload: RenameCalendarPayload,
    async prepare(ctx, payload): Promise<Prepared<{ calendarId: Id<'cal'>; name: string }>> {
      const { calendar, mailbox } = await ownCalendar(deps.db(), ctx, payload.calendarId);
      if (calendar.accessRole !== 'owner') {
        refuse('forbidden', 'read_only', 'Only the calendar’s owner can rename it');
      }
      await withCalendarAdapter(deps, mailbox, (adapter) => {
        if (!adapter.renameCalendar) refuseUnsupported();
        return adapter.renameCalendar(calendar.providerCalendarId, payload.name);
      });
      return { mailbox: ref(mailbox), result: { calendarId: calendar.id, name: payload.name } };
    },
    async handle(_ctx, _payload, tx, prepared) {
      await refreshList(tx, prepared.mailbox);
      return prepared.result;
    },
  });

  const remove = defineCommand({
    type: CALENDAR_COMMANDS.deleteCalendar,
    apiScope: 'settings',
    payload: DeleteCalendarPayload,
    async prepare(ctx, payload): Promise<Prepared<{ calendarId: Id<'cal'> }>> {
      const { calendar, mailbox } = await ownCalendar(deps.db(), ctx, payload.calendarId);
      if (calendar.isPrimary) {
        refuse('forbidden', 'read_only', 'The primary calendar cannot be deleted');
      }
      if (calendar.accessRole !== 'owner') {
        refuse('forbidden', 'read_only', 'Only the calendar’s owner can delete it');
      }
      await withCalendarAdapter(deps, mailbox, (adapter) => {
        if (!adapter.deleteCalendar) refuseUnsupported();
        return adapter.deleteCalendar(calendar.providerCalendarId);
      });
      return { mailbox: ref(mailbox), result: { calendarId: calendar.id } };
    },
    async handle(_ctx, _payload, tx, prepared) {
      await refreshList(tx, prepared.mailbox);
      return prepared.result;
    },
  });

  return [create, rename, remove];
}
