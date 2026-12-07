// SPDX-License-Identifier: AGPL-3.0-only

// A skill with tools run by an automation step can stop for the user's approval. The step then
// tells the user (one `ai_approval` notification) and records on the skill's run where its answer
// goes (`automation_delivery`: the notification the step would have written); when the resumed
// run finishes, `deliverResumedAnswer` writes that notification with the answer (once: its id is
// the step's).
import type { NotificationData } from '@cophrase/contracts';
import type { Database, Executor } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { createNotificationIn } from '@cophrase/server';
import { sanitizeNotifyText } from '../briefs/sanitize.ts';
import { appendSteps, ownRun, type RunScope } from '../runs/lifecycle.ts';
import { areaStepsOf, type AreaRunStep, type RunRow } from '../runs/steps.ts';
import { aiRuns } from '../schema.ts';

export interface AutomationDeliveryStep extends AreaRunStep {
  kind: 'automation_delivery';
  key: 'delivery';
  /** The notification's id (the automation step's). */
  notificationId: Id<'ntf'>;
  /** `ai_notify` without its text (the answer fills it). */
  data: Omit<Extract<NotificationData, { kind: 'ai_notify' }>, 'text'>;
}

/** Records where the skill run's answer goes once it resumes (any state; keyed, so once). */
export async function recordAutomationDelivery(
  db: Executor,
  scope: RunScope,
  runId: Id<'run'>,
  step: Pick<AutomationDeliveryStep, 'notificationId' | 'data'>,
  now: Date,
): Promise<void> {
  const entry: AutomationDeliveryStep = { kind: 'automation_delivery', key: 'delivery', ...step };
  await db
    .update(aiRuns)
    .set({ steps: appendSteps([entry]), updatedAt: now })
    .where(ownRun(scope, runId));
}

/**
 * After a resumed run finished with `text`: the automation step's notification, if the run has a
 * recorded delivery. Returns the change seq when a notification was written.
 */
export async function deliverResumedAnswer(
  db: Database,
  run: Pick<RunRow, 'steps' | 'organizationId' | 'userId'>,
  text: string,
): Promise<string | undefined> {
  const delivery = areaStepsOf<AutomationDeliveryStep>(run, 'automation_delivery')[0];
  if (!delivery) return undefined;
  const notice = await db.transaction((tx) =>
    createNotificationIn(tx, {
      id: delivery.notificationId,
      organizationId: run.organizationId,
      userId: run.userId,
      data: { ...delivery.data, text: sanitizeNotifyText(text).slice(0, 300) },
    }),
  );
  return notice.seq ?? undefined;
}
