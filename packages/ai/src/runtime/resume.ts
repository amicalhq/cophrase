// SPDX-License-Identifier: AGPL-3.0-only

// `ai.state.resume`: the AI paused banner's "Resume". A ceiling pause resumes once its local
// midnight has passed (it also ends by itself then, see paused.ts); a provider pause resumes
// only when the providers marked failing answer a minimal call again (made in `prepare`,
// outside the transaction; a rate limit or 5xx counts as reachable); a source's refusal (a reason
// outside the built-in ones) once no available source refuses any more.
import {
  AI_COMMANDS,
  isBuiltInAiPauseReason,
  ResumeAiPayload,
  type AiPauseReason,
} from '@cophrase/contracts';
import { defineCommand } from '@cophrase/server';
import type { z } from 'zod';
import type { AiDeps } from '../contribution.ts';
import { runResumeHooks, sourceRefuses } from './paused.ts';
import { aiRuntime } from './runtime.ts';
import { clearAiPause, readAiState } from './state.ts';

type ResumeResult = { resumed: boolean; pausedReason: AiPauseReason | null; skipped: number };

export function resumeCommand(deps: AiDeps) {
  return defineCommand({
    type: AI_COMMANDS.resume,
    apiScope: 'settings',
    payload: ResumeAiPayload,
    async prepare(ctx): Promise<{ probed: boolean | null }> {
      const db = deps.database();
      const state = await readAiState(db, ctx);
      if (state?.pausedReason && !isBuiltInAiPauseReason(state.pausedReason)) {
        // A source's refusal: resumes once no available source refuses any more.
        return { probed: !(await sourceRefuses(deps, db, ctx, new Date(deps.now()))) };
      }
      if (
        state?.pausedReason !== 'provider_auth' &&
        state?.pausedReason !== 'provider_unreachable'
      ) {
        return { probed: null };
      }
      return { probed: await aiRuntime(deps).probe(ctx) };
    },
    async handle(
      ctx,
      _payload: z.output<typeof ResumeAiPayload>,
      tx,
      prepared,
    ): Promise<ResumeResult> {
      const state = await readAiState(tx, ctx);
      const reason = state?.pausedReason ?? null;
      const now = new Date(deps.now());
      const resumable =
        reason === null ||
        (reason === 'daily_ceiling'
          ? state!.pausedUntil !== null && state!.pausedUntil.getTime() <= now.getTime()
          : prepared.probed === true);
      if (!resumable) return { resumed: false, pausedReason: reason, skipped: 0 };
      if (reason !== null) {
        await clearAiPause(tx, ctx, now, { record: (change) => ctx.recordChange(change) });
      }
      const skipped = await runResumeHooks(deps, tx, ctx);
      return { resumed: true, pausedReason: null, skipped };
    },
  });
}
