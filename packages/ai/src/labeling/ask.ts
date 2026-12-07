// SPDX-License-Identifier: AGPL-3.0-only

// Asking the model about one message: one classify call for every AI label that needs an answer
// (cached answers first, for backfill and preview only), every answer written to the cache, and
// the outcome as a run step. A failed answer is recorded as failed (p null), never as a "no".
//
// Cache keys describe what the model was actually asked: the email and each question as the
// request cap fitted them (examples dropped, body shortened), under the model that answered.
// Reads use the fitted request for every label under the classify tier's first model; a
// different fit or model is simply a miss, never an answer to another question.
import type { ScopeOrganizationId } from '@cophrase/db';
import type { ClassifyRequest, LabelResult } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { AiDeps } from '../contribution.ts';
import { fitClassifyRequest } from '../runtime/budget.ts';
import { AiRuntimeError, type AiErrorCode } from '../runtime/errors.ts';
import { aiRuntime, type AiCallContext } from '../runtime/runtime.ts';
import { loadAiSettings, tierCandidates, tierModel } from '../runtime/settings.ts';
import { readCache, writeCache } from './cache.ts';
import type { AiLabel, MessageFacts } from './facts.ts';
import {
  buildClassifyRequest,
  classifyEmail,
  contentHash,
  modelKey,
  questionHash,
} from './request.ts';
import type { ClassifyStep } from './runs.ts';

/**
 * Errors after which the message is left for later (AI not configured or paused, a ceiling,
 * every model unavailable): nothing is applied, so a later pass asks again.
 */
export const DEFERRED_CODES: ReadonlySet<AiErrorCode> = new Set([
  'not_configured',
  'paused',
  'daily_ceiling',
  'provider_auth',
  'provider_unreachable',
  'provider_unavailable',
  'aborted',
]);

/** Whether a classify call could be made at all (adapters, models, data sharing acknowledged). */
export async function aiConfigured(
  deps: AiDeps,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
): Promise<boolean> {
  if (!deps.adapters) return false;
  const { ai } = await loadAiSettings(deps.database(), ctx);
  return ai.dataSharingAcknowledgedAt !== null && tierCandidates(ai, 'classify').length > 0;
}

/** The model a classify call would use first, for cache reads; null when AI is not set up. */
export async function classifyModelKey(
  deps: AiDeps,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
): Promise<string | null> {
  const { ai } = await loadAiSettings(deps.database(), ctx);
  const ref = tierModel(ai, 'classify');
  return ref ? modelKey(ref.providerId, ref.model) : null;
}

export interface AskOptions {
  /** Read the cache first (backfill and preview; never new mail). */
  useCache: boolean;
  /** For cache reads: the classify tier's first model (`classifyModelKey`). */
  cacheModel?: string | null;
}

/** Cache keys of a fitted request: its content hash and each question's hash by label. */
function fittedKeys(
  request: ClassifyRequest,
  labelOf: ReadonlyMap<string, AiLabel>,
): { content: string; byLabel: Map<Id<'lbl'>, string> } {
  const byLabel = new Map<Id<'lbl'>, string>();
  for (const question of request.questions) {
    const label = labelOf.get(question.id);
    if (label) byLabel.set(label.id, questionHash(question));
  }
  return { content: contentHash(request.email), byLabel };
}

/**
 * Asks about `labels` for one message. Throws `AiRuntimeError` only for deferred codes; any other
 * failure fails the labels it asked (recorded with the code).
 */
export async function askLabels(
  deps: AiDeps,
  call: AiCallContext,
  facts: MessageFacts,
  labels: readonly AiLabel[],
  options: AskOptions,
): Promise<ClassifyStep> {
  const db = deps.database();
  const email = classifyEmail(facts);
  let cached = new Map<Id<'lbl'>, number>();
  if (options.useCache && options.cacheModel) {
    const full = buildClassifyRequest(email, labels);
    const fitted = fitClassifyRequest(full.request);
    if (fitted) {
      const keys = fittedKeys(fitted.request, full.labelOf);
      cached = await readCache(
        db,
        call.organizationId,
        keys.content,
        options.cacheModel,
        [...keys.byLabel].map(([labelId, definitionHash]) => ({ labelId, definitionHash })),
      );
    }
  }
  const step: ClassifyStep = {
    kind: 'classify',
    messageId: facts.row.id,
    providerId: null,
    model: null,
    calls: 0,
    answers: [],
    ...(cached.size > 0 ? { cached: [...cached].map(([labelId, p]) => ({ labelId, p })) } : {}),
  };
  const ask = labels.filter((label) => !cached.has(label.id));
  if (ask.length === 0) return step;
  const built = buildClassifyRequest(email, ask);
  try {
    const outcome = await aiRuntime(deps).classify(call, built.request);
    step.providerId = outcome.providerId;
    step.model = outcome.model;
    step.calls = outcome.calls;
    // Keys of the request as sent (after the cap), under the model that answered.
    const keys = fittedKeys(outcome.request, built.labelOf);
    const fresh: { labelId: Id<'lbl'>; definitionHash: string; p: number }[] = [];
    for (const result of outcome.results) {
      const label = built.labelOf.get(result.id)!;
      const p = result.status === 'ok' ? result.p : null;
      step.answers.push({ labelId: label.id, p });
      const definitionHash = keys.byLabel.get(label.id);
      if (p !== null && definitionHash) fresh.push({ labelId: label.id, definitionHash, p });
    }
    if (outcome.retryError) step.errorCode = outcome.retryError;
    await writeCache(
      db,
      call.organizationId,
      keys.content,
      modelKey(outcome.providerId, outcome.model),
      fresh,
    );
  } catch (error) {
    if (error instanceof AiRuntimeError && DEFERRED_CODES.has(error.code)) throw error;
    step.errorCode = error instanceof AiRuntimeError ? error.code : 'provider_error';
    step.answers = ask.map((label) => ({ labelId: label.id, p: null }));
  }
  return step;
}

/** Per label: its result for the run (`ok`, `below`, `failed` or `cached`). */
export function labelResults(
  step: ClassifyStep,
  labels: readonly AiLabel[],
  threadId?: Id<'thr'> | null,
): LabelResult[] {
  const byId = new Map(labels.map((label) => [label.id, label]));
  const out: LabelResult[] = [];
  const push = (labelId: Id<'lbl'>, p: number | null, cached: boolean) => {
    const label = byId.get(labelId);
    if (!label) return;
    const threshold = label.definition.threshold;
    const applied = p !== null && p >= threshold;
    out.push({
      messageId: step.messageId,
      ...(threadId ? { threadId } : {}),
      labelId,
      p,
      threshold,
      applied,
      status: p === null ? 'failed' : cached ? 'cached' : applied ? 'ok' : 'below',
    });
  };
  for (const entry of step.cached ?? []) push(entry.labelId, entry.p, true);
  for (const entry of step.answers) push(entry.labelId, entry.p, false);
  return out;
}
