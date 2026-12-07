// SPDX-License-Identifier: AGPL-3.0-only

// `ai.run.cancel`: stops one of the caller's runs that is running or waiting for approval. The
// run issues no further commands (`issueRunCommand` refuses a cancelled run) and commits no
// further model output; commands it already issued stay applied (each has its own undo). A run
// of another user answers `not_found`, the same as an unknown id. After the commit, a model call
// streaming the run in this process is aborted (runs/abort.ts).
import { AI_COMMANDS, CancelRunPayload, type RunState } from '@cophrase/contracts';
import { defineCommand, ServerError } from '@cophrase/server';
import type { z } from 'zod';
import type { AiDeps } from '../contribution.ts';
import { abortRun } from './abort.ts';
import { loadRun, setRunState } from './lifecycle.ts';

export function cancelRunCommand(deps: AiDeps) {
  return defineCommand({
    type: AI_COMMANDS.cancelRun,
    apiScope: 'triage',
    payload: CancelRunPayload,
    async handle(
      ctx,
      payload: z.output<typeof CancelRunPayload>,
      tx,
    ): Promise<{ state: RunState }> {
      const now = new Date(deps.now());
      const cancelled = await setRunState(tx, ctx, payload.runId, 'cancelled', now, {
        errorCode: 'cancelled_by_user',
      });
      if (cancelled) return { state: cancelled.state };
      const run = await loadRun(tx, ctx, payload.runId);
      if (!run) throw new ServerError('not_found', 'No such run');
      // Already finished: nothing to stop.
      return { state: run.state };
    },
    // Once the cancel committed: stop the run's model call if it streams in this process.
    afterCommit(_ctx, payload: z.output<typeof CancelRunPayload>, result: { state: RunState }) {
      if (result.state === 'cancelled') abortRun(deps, payload.runId);
    },
  });
}
