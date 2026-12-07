// SPDX-License-Identifier: AGPL-3.0-only

// `compile_rule`: one standard-tier structured call that turns the user's sentence into an
// automation draft, always returned for review and never saved or enabled.
//
// The run (`ai_runs.task = 'compile_rule'`, initiator `user`, tier `standard`) holds the model's
// answer under one key before anything is derived from it, so a retry of the same request (same
// sentence and setup, within `RETRY_WINDOW_MS`) is answered from the stored answer with no second
// model call and no second `ai_usage` row. Usage is `live` and carries the run id, so it counts
// toward the daily ceilings and is told apart by the run's task.
//
// Input is the sentence, label names and webhook endpoints by name, and the zone. No mail.
import { organizationScope } from '@cophrase/db';
import { CompileAutomationRequest, type CompileAutomationResult } from '@cophrase/contracts';
import type { Database } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { labels } from '@cophrase/mail/schema';
import { accessibleMailboxes } from '@cophrase/mail';
import { ServerError, type RequestContext } from '@cophrase/server';
import { and, asc, eq, inArray, or } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { checkDefinition } from '../automations/commands.ts';
import type { AiDeps } from '../contribution.ts';
import type { RunScope } from '../runs/lifecycle.ts';
import {
  createRun,
  loadRun,
  loadRunByKey,
  modelOutputOnce,
  setRunState,
} from '../runs/lifecycle.ts';
import { storedModelOutput } from '../runs/steps.ts';
import { AiRuntimeError, type AiErrorCode } from '../runtime/errors.ts';
import { aiRuntime } from '../runtime/runtime.ts';
import { loadAiSettings } from '../runtime/settings.ts';
import { aiRuns, webhookEndpoints } from '../schema.ts';
import {
  CompileAnswer,
  CompileAnswerShape,
  constrainCompileIds,
  finishAnswer,
  type CompileEnvironment,
} from './answer.ts';
import { COMPILE_SYSTEM, compilePrompt } from './prompt.ts';

/** New labels a rule may need at most (`CompiledAutomation.newLabels.max`). */
const MAX_NEW_LABELS = 5;
/** A repeat of the same request within this long of the run's start reuses its stored answer. */
export const RETRY_WINDOW_MS = 5 * 60_000;
const ANSWER_KEY = 'compile';
/** How long a request waits for an identical one that is already asking the model. */
const WAIT_MS = 30_000;

async function awaitAnswer(db: Database, scope: RunScope, runId: Id<'run'>): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    const current = await loadRun(db, scope, runId);
    if (!current || current.state !== 'running' || storedModelOutput(current, ANSWER_KEY)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

interface StoredAnswer {
  answer: unknown;
  tempIds: string[];
}

/** Model call failures the user can act on (or wait out), as API errors. */
function apiError(code: AiErrorCode): ServerError {
  switch (code) {
    case 'not_configured':
    case 'consent_required':
    case 'paused':
    case 'daily_ceiling':
      return new ServerError('capability_unavailable', 'AI is not available right now', {
        problem: code,
      });
    case 'request_too_large':
      return new ServerError('bad_request', 'That sentence is too long to compile');
    case 'invalid_output':
      return new ServerError(
        'bad_request',
        'That could not be turned into a rule. Try rephrasing.',
        {
          problem: 'invalid_draft',
        },
      );
    case 'aborted':
      return new ServerError('conflict', 'The request was cancelled');
    default:
      return new ServerError('provider_error', 'The model did not answer', { problem: code });
  }
}

async function loadEnvironment(deps: AiDeps, ctx: RequestContext) {
  const db = deps.database();
  const mine = and(
    eq(labels.organizationId, ctx.organizationId),
    eq(labels.source, 'app'),
    or(
      and(eq(labels.ownerType, 'user'), eq(labels.ownerId, ctx.userId)),
      and(eq(labels.ownerType, 'organization'), eq(labels.ownerId, ctx.organizationId)),
    ),
  );
  const app = await db
    .select({ id: labels.id, name: labels.name, definition: labels.definition })
    .from(labels)
    .where(organizationScope(ctx).where(labels, mine))
    .orderBy(asc(labels.createdAt), asc(labels.id));
  const appLabels = app.map((row) => ({
    id: row.id,
    name: row.name,
    kind: row.definition?.kind ?? ('plain' as const),
    ...(row.definition?.kind === 'ai' ? { instruction: row.definition.instruction } : {}),
  }));
  const readable = (await accessibleMailboxes(ctx, db)).map((mailbox) => mailbox.id);
  const provider =
    readable.length === 0
      ? []
      : await db
          .selectDistinct({ name: labels.name })
          .from(labels)
          .where(
            organizationScope(ctx.organizationId).where(
              labels,
              eq(labels.source, 'provider'),
              inArray(labels.mailboxId, readable),
            ),
          )
          .orderBy(asc(labels.name))
          .limit(100);
  const providerLabels = provider.map((row) => row.name);
  const endpoints = await db
    .select({ id: webhookEndpoints.id, name: webhookEndpoints.name })
    .from(webhookEndpoints)
    .where(
      organizationScope(ctx.organizationId).where(
        webhookEndpoints,
        eq(webhookEndpoints.userId, ctx.userId),
      ),
    )
    .orderBy(asc(webhookEndpoints.createdAt), asc(webhookEndpoints.id));
  const { timeZone } = await loadAiSettings(db, ctx);
  return { appLabels, providerLabels, endpoints, timeZone };
}

/**
 * Compiles the sentence. Returns the draft (always `suggest`) with any labels to create and notes,
 * or `{ refused, notes }`. Throws `bad_request` (`problem: 'invalid_draft'`) when the answer cannot
 * become a valid definition and `capability_unavailable` / `provider_error` when the model cannot
 * be asked. Never writes an automation, a label or an endpoint.
 */
export async function compileRule(
  deps: AiDeps,
  ctx: RequestContext,
  body: unknown,
  options: {
    signal?: AbortSignal;
    notifyChanges?: (organizationId: Id<'org'>, seq: string) => void;
    /** Ids for new labels (tests script the model's answer, so they need to know them). */
    allocateLabelId?: () => Id<'lbl'>;
  } = {},
): Promise<CompileAutomationResult> {
  const request = CompileAutomationRequest.safeParse(body);
  if (!request.success)
    throw new ServerError('bad_request', 'Describe the rule in 1 to 500 characters');
  const { text } = request.data;
  const db = deps.database();
  const nowMs = deps.now();
  const now = () => new Date(deps.now());
  const setup = await loadEnvironment(deps, ctx);

  // One run per user and request; a request repeated within the window (a retry, a double
  // submit) shares it and its stored answer. An older run releases the key.
  const key = `compile:${createHash('sha256')
    .update(JSON.stringify([text, setup]))
    .digest('hex')}`;
  const claim = () =>
    createRun(
      db,
      ctx,
      { initiator: 'user', tier: 'standard', task: 'compile_rule', idempotencyKey: key },
      now(),
    );
  const before = await loadRunByKey(db, ctx, key);
  let { run, created } = await claim();
  if (!created && nowMs - run.createdAt.getTime() > RETRY_WINDOW_MS) {
    // Stale (also a run a crash left `running`): finish it and start over.
    if (run.state === 'running') {
      await setRunState(db, ctx, run.id, 'failed', now(), { errorCode: 'abandoned' });
    }
    await db
      .update(aiRuns)
      .set({ idempotencyKey: null })
      .where(
        organizationScope(ctx.organizationId).where(
          aiRuns,
          eq(aiRuns.id, run.id),
          eq(aiRuns.userId, ctx.userId),
        ),
      );
    ({ run, created } = await claim());
  } else if (!created && (before === undefined || before.state === 'running')) {
    // Another request with the same key is asking the model: wait for its answer.
    await awaitAnswer(db, ctx, run.id);
  }

  const fail = async (errorCode: string) => {
    await setRunState(db, ctx, run.id, 'failed', now(), { errorCode });
  };

  let stored: { value: StoredAnswer };
  try {
    stored = await modelOutputOnce<StoredAnswer>(
      db,
      ctx,
      run.id,
      ANSWER_KEY,
      async () => {
        const tempIds = Array.from(
          { length: MAX_NEW_LABELS },
          () => (options.allocateLabelId ?? (() => newId('lbl')))() as string,
        );
        const answer = await aiRuntime(deps).structured(
          {
            organizationId: ctx.organizationId,
            userId: ctx.userId,
            deployment: ctx.deployment,
            runId: run.id,
            kind: 'live',
            ...(options.signal ? { signal: options.signal } : {}),
            ...(options.notifyChanges ? { notifyChanges: options.notifyChanges } : {}),
          },
          'standard',
          CompileAnswer,
          {
            system: COMPILE_SYSTEM,
            prompt: compilePrompt({
              text,
              timeZone: setup.timeZone,
              appLabels: setup.appLabels.map(({ id, name, kind }) => ({ id, name, kind })),
              providerLabels: setup.providerLabels,
              endpoints: setup.endpoints,
              newLabelIds: tempIds,
            }),
          },
          {
            shape: CompileAnswerShape,
            narrow: (schema) =>
              constrainCompileIds(schema, {
                labels: setup.appLabels,
                tempIds,
                endpointIds: setup.endpoints.map((endpoint) => endpoint.id),
              }),
          },
        );
        return {
          value: { answer: answer.value, tempIds },
          providerId: answer.providerId,
          model: answer.model,
        };
      },
      now,
    );
  } catch (error) {
    if (error instanceof AiRuntimeError) {
      await fail(error.code);
      throw apiError(error.code);
    }
    throw error;
  }

  const answer = CompileAnswer.safeParse(stored.value.answer);
  if (!answer.success) {
    await fail('invalid_draft');
    throw apiError('invalid_output');
  }
  const environment: CompileEnvironment = {
    labels: setup.appLabels,
    tempIds: stored.value.tempIds,
    endpointIds: setup.endpoints.map((endpoint) => endpoint.id),
  };
  const outcome = finishAnswer(answer.data, environment);

  if (outcome.kind === 'refused') {
    await setRunState(db, ctx, run.id, 'succeeded', now());
    return { refused: outcome.refused, notes: outcome.notes };
  }
  if (outcome.kind === 'invalid') {
    await fail('invalid_draft');
    throw new ServerError('bad_request', `That rule could not be compiled: ${outcome.reason}`, {
      problem: 'invalid_draft',
    });
  }

  // The same validation saving applies. Label steps on labels that do not exist yet are left out
  // of this check (the editor creates the labels first); saving checks them.
  const { draft } = outcome.value;
  const pending = new Set(outcome.pendingLabelIds);
  try {
    await checkDefinition(
      db,
      ctx,
      draft.trigger,
      draft.steps.filter((step) => !(step.kind === 'label' && pending.has(step.labelId))),
      now(),
    );
  } catch (error) {
    if (error instanceof ServerError && error.code !== 'internal') {
      await fail('invalid_draft');
      throw new ServerError('bad_request', `That rule could not be compiled: ${error.message}`, {
        problem: 'invalid_draft',
        ...(error.details ? { check: error.details } : {}),
      });
    }
    throw error;
  }
  await setRunState(db, ctx, run.id, 'succeeded', now());
  return outcome.value;
}
