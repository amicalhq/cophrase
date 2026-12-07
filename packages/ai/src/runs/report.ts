// SPDX-License-Identifier: AGPL-3.0-only

// `ai.output.report`: a person reports one of their runs' output (an answer, a draft, a summary)
// with a reason and an optional note. The row (`ai_output_reports`) holds ids, the reason and the
// note only; operators read the output from the run. Another user's run answers `not_found`, the
// same as an unknown id. Reporting the same run again replaces the reason and the note
// (`updated_at` is the latest report's time).
import { AI_COMMANDS, ReportAiOutputPayload, type ReportAiOutputResult } from '@cophrase/contracts';
import { organizationScope } from '@cophrase/db';
import { defineCommand, requirePersonCaller, ServerError } from '@cophrase/server';
import type { z } from 'zod';
import type { AiDeps } from '../contribution.ts';
import { aiOutputReports } from '../schema.ts';
import { loadRun } from './lifecycle.ts';

export function reportOutputCommand(deps: AiDeps) {
  return defineCommand({
    type: AI_COMMANDS.reportOutput,
    apiScope: 'person',
    payload: ReportAiOutputPayload,
    async handle(
      ctx,
      payload: z.output<typeof ReportAiOutputPayload>,
      tx,
    ): Promise<ReportAiOutputResult> {
      requirePersonCaller(ctx);
      const run = await loadRun(tx, ctx, payload.runId);
      if (!run) throw new ServerError('not_found', 'No such run');
      const now = new Date(deps.now());
      const note = payload.note ? payload.note : null;
      await tx
        .insert(aiOutputReports)
        .values(
          organizationScope(ctx).values({
            runId: run.id,
            userId: ctx.userId,
            skillKey: run.skillKey,
            reason: payload.reason,
            note,
            createdAt: now,
            updatedAt: now,
          }),
        )
        .onConflictDoUpdate({
          target: [aiOutputReports.runId, aiOutputReports.userId],
          set: { reason: payload.reason, note, updatedAt: now },
        });
      return { reportedAt: now.toISOString() };
    },
  });
}
