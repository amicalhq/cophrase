// SPDX-License-Identifier: AGPL-3.0-only

// Notices from write-back and snooze wakes: a provider refused a change (it was reverted), or a
// snooze woke. They become `notification` rows (scope `user`) through the platform's
// notification module.
import type { NotificationData } from '@cophrase/contracts';
import type { Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { createNotificationIn } from '@cophrase/server';

export interface WritebackNotice {
  organizationId: Id<'org'>;
  userId: Id<'usr'>;
  data: NotificationData;
}

/**
 * Records a notice inside the caller's transaction (so it exists exactly when the revert or wake
 * committed). Hosts pass the notification module's writer as `MailSyncOptions.notifier`.
 */
export type WritebackNotifier = (tx: Transaction, notice: WritebackNotice) => Promise<void>;

/**
 * The default: a `notification` row (scope `user`) through the platform module, appended to the
 * feed in the same transaction; the job signals clients after commit.
 */
export const platformNotifier: WritebackNotifier = async (tx, notice) => {
  await createNotificationIn(tx, notice);
};
