// SPDX-License-Identifier: AGPL-3.0-only

// The calendar module's part of account removal (`dataLifecycle.purge`): the person's calendar
// preferences and reminder log. Calendars, events and invites belong to mailboxes and went with
// mail's unlink step. A mailbox changing hands (`mailboxOwnerChanged`): its calendar was the
// previous owner's and the transfer turned it off, so the sync job runs and purges it.
import { organizationScope, trustedScope, type Transaction } from '@cophrase/db';
import { CALENDAR_JOBS, ensureKeyedJobTx } from '@cophrase/mail';
import type { DataLifecycle } from '@cophrase/server';
import { eq } from 'drizzle-orm';
import { accountStates, calendarPreferences, calendars, reminderLog } from './schema.ts';

export const calendarLifecycle: DataLifecycle = {
  entities: [],
  async mailboxOwnerChanged(tx, change) {
    const [state] = await tx
      .select({ mailboxId: accountStates.mailboxId })
      .from(accountStates)
      .where(
        organizationScope(trustedScope(change.organizationId)).where(
          accountStates,
          eq(accountStates.mailboxId, change.mailboxId),
        ),
      )
      .limit(1);
    const [calendar] = state
      ? [state]
      : await tx
          .select({ mailboxId: calendars.mailboxId })
          .from(calendars)
          .where(
            organizationScope(trustedScope(change.organizationId)).where(
              calendars,
              eq(calendars.mailboxId, change.mailboxId),
            ),
          )
          .limit(1);
    if (!calendar) return;
    // Runs in the transfer's transaction (a `Transaction`, typed as an executor by the hook).
    await ensureKeyedJobTx(
      tx as Transaction,
      CALENDAR_JOBS.sync,
      { field: 'mailboxId', value: change.mailboxId },
      change.organizationId,
      { besideRunning: true },
    );
  },
  async purge({ db, organizationId, userId }) {
    await db
      .delete(calendarPreferences)
      .where(
        organizationScope(organizationId).where(
          calendarPreferences,
          eq(calendarPreferences.userId, userId),
        ),
      );
    await db
      .delete(reminderLog)
      .where(organizationScope(organizationId).where(reminderLog, eq(reminderLog.userId, userId)));
    return { done: true };
  },
};
