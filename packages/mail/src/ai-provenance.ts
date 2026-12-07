// SPDX-License-Identifier: AGPL-3.0-only

// AI provenance of a command: set only when the in-process runner issued it (`ctx.internal`,
// never from HTTP). Drafts record the run (`created_by = 'ai'`, `ai_run_id`); reminders record
// `remind_set_by = 'ai'` for runs and automations alike.
import { isId, type Id } from '@cophrase/ids';
import type { CommandContext } from '@cophrase/server';

export interface AiProvenance {
  /**
   * The AI run: the origin's (`run:<id>`), else `internal.meta.runId` (an automation accepting a
   * proposal names the run that produced it).
   */
  runId: Id<'run'> | null;
  /** The automation, when the origin is one (`automation:<id>`). */
  ruleId: Id<'rul'> | null;
}

/** The run or automation behind an in-process command; null for the user's own commands. */
export function aiProvenance(ctx: Pick<CommandContext, 'internal'>): AiProvenance | null {
  const origin = ctx.internal?.origin;
  if (!origin) return null;
  if (origin.startsWith('run:')) return { runId: origin.slice(4) as Id<'run'>, ruleId: null };
  if (origin.startsWith('automation:')) {
    const metaRun = ctx.internal?.meta?.runId;
    return {
      runId: isId(metaRun, 'run') ? metaRun : null,
      ruleId: origin.slice('automation:'.length) as Id<'rul'>,
    };
  }
  return null;
}
