// SPDX-License-Identifier: AGPL-3.0-only

// Writing labeling results: internal `mail.message.set_app_labels` commands issued by the run
// (`issueRunCommand`: recorded in the run with their threads, run as the run's user with origin
// `run:<runId>` and change actor `system:<runId>`, ids derived from the run and a stable step, so
// a resumed step replays instead of applying twice). Call outside any transaction.
import {
  MAIL_COMMANDS,
  MAX_APP_LABEL_MESSAGES,
  type Deployment,
  type SetAppLabelsPayload,
  type TriageResult,
} from '@cophrase/contracts';
import type { Executor } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import {
  issueRunCommand,
  type RunActorMode,
  type RunCommandHost,
  type RunRow,
} from '../runs/index.ts';
import type { RequestContext } from '@cophrase/server';

/** The server's in-process runner and id deriver (a module's `ModuleApi` or a job's context). */
export type CommandHost = RunCommandHost;

export type AppLabelEntry = SetAppLabelsPayload['messages'][number] & {
  /** The message's thread (Activity's link); not sent. */
  threadId?: Id<'thr'> | null;
};

export interface ApplyOutcome {
  commandIds: Id<'cmd'>[];
  /** Entries the command skipped: a message (not found, refused `forbidden`) or a deleted label. */
  skipped: TriageResult['skipped'];
  /** The command was rejected (its error code). */
  error?: string;
}

/** Sets app labels for a run, in commands of at most `MAX_APP_LABEL_MESSAGES` messages. */
export async function applyAppLabels(
  host: CommandHost,
  db: Executor,
  run: RunRow,
  step: string,
  entries: readonly AppLabelEntry[],
  options: {
    now: () => Date;
    deployment: Deployment;
    /** AI provenance (the run id in the payload); off for a user's own change (teach). */
    aiProvenance: boolean;
    mode?: RunActorMode;
    ctx?: RequestContext;
  },
): Promise<ApplyOutcome> {
  const outcome: ApplyOutcome = { commandIds: [], skipped: [] };
  const wanted = entries.filter((entry) => entry.add.length > 0 || entry.remove.length > 0);
  for (let index = 0; index < wanted.length; index += MAX_APP_LABEL_MESSAGES) {
    const chunk = wanted.slice(index, index + MAX_APP_LABEL_MESSAGES);
    const payload: SetAppLabelsPayload = {
      ...(options.aiProvenance ? { runId: run.id } : {}),
      messages: chunk.map(({ messageId, add, remove }) => ({ messageId, add, remove })),
    };
    const { response } = await issueRunCommand(
      host,
      db,
      run,
      {
        step: `${step}:${index / MAX_APP_LABEL_MESSAGES}`,
        type: MAIL_COMMANDS.setAppLabels,
        payload,
        threadIds: chunk.flatMap((entry) => (entry.threadId ? [entry.threadId] : [])),
        deployment: options.deployment,
        ...(options.mode ? { mode: options.mode } : {}),
        ...(options.ctx ? { ctx: options.ctx } : {}),
      },
      options.now,
    );
    outcome.commandIds.push(response.id);
    if (response.status === 'applied') {
      outcome.skipped.push(...(response.result as TriageResult).skipped);
    } else {
      outcome.error = response.error.code;
      break;
    }
  }
  return outcome;
}
