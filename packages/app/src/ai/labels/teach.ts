// SPDX-License-Identifier: AGPL-3.0-only

import { AI_COMMANDS, type LabelVerdict } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { runAiCommand } from '../settings/api.ts';

/**
 * "Missed label" (`yes`) or "wrong label" (`no`): adds an example to the label; with `apply`
 * the label is also put on (`yes`) or taken off (`no`) that message.
 */
export function teachLabel(input: {
  labelId: Id<'lbl'>;
  messageId: Id<'msg'>;
  verdict: LabelVerdict;
  apply: boolean;
}): Promise<unknown> {
  return runAiCommand(AI_COMMANDS.teachLabel, input);
}
