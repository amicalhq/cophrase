// SPDX-License-Identifier: AGPL-3.0-only

// `notify`: one plain-text `ai_notify` notification about the triggering thread (the step's
// text, else the subject; tags and markup stripped, at most 300 characters). Run by `execute.ts`
// once per run and step. `ruleId` is null when a skill run outside automations notifies.
import { sanitizeNotifyText } from '../../briefs/sanitize.ts';
import type { StepKind } from '../step-kinds.ts';

export const notifyStep: StepKind<'notify'> = {
  needsThread: () => true,
  plan: (step, { index, ruleId, thread, facts }) => ({
    index,
    kind: 'notify',
    data: {
      kind: 'ai_notify',
      ruleId,
      mailboxId: facts!.row.mailboxId,
      threadId: thread!,
      text: sanitizeNotifyText(step.text?.trim() || facts!.row.subject || '(no subject)').slice(
        0,
        300,
      ),
    },
  }),
};
