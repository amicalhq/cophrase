// SPDX-License-Identifier: AGPL-3.0-only

// The labeling pass for new mail (received and sent), called by the pipeline drain per message:
// filter labels first (in memory, no model call), then one classify call asking every active AI
// label for the message's direction (none: no call), then one `set_app_labels` command carrying
// both (filters as `rule`, answers at or above their threshold as `ai` with the run and
// confidence). Below-threshold and failed answers are recorded in the run, not applied.
//
// Per message: the run (key `labeling:live:<messageId>`) is created, the model asked, its answer
// committed to the run, and only then the command issued (its id derived from the run and the
// message). A retried pass gets the same run and resumes from the stored answer without a second
// model call; a finished one returns its stored outcome. New mail never reads the classify cache.
//
// A filter label whose answer needs a body that could not be read is held: neither applied nor
// ruled out, reported in `held`. Filter labels already decided and AI labels (which take the
// snippet) still go through, and the run stays open. A later attempt finds the same run and applies
// the filter labels that match now and were not part of the first apply (held ones, and any
// created meanwhile) under a command derived from that set; the first apply is not repeated.
// On the last attempt the labels stay off and the run ends `failed` with `body_unavailable`.
import { organizationScope, type ScopeOrganizationId } from '@cophrase/db';
import { MAX_AI_LABELS, type LabelResult } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { eq } from 'drizzle-orm';
import type { AiDeps } from '../contribution.ts';
import type { AiErrorCode, AiRuntimeError } from '../runtime/errors.ts';
import { createRun, RunInactiveError, updateRun, type RunRow } from '../runs/index.ts';
import { aiRuns } from '../schema.ts';
import { applyAppLabels, type AppLabelEntry, type CommandHost } from './apply.ts';
import { aiConfigured, askLabels, labelResults } from './ask.ts';
import {
  appliesTo,
  loadDefinedLabels,
  loadMessageFacts,
  type AiLabel,
  type SkipReason,
} from './facts.ts';
import { BODY_UNAVAILABLE, matchingFilterLabels, type BodyLoader } from './filters.ts';
import {
  classifyOnce,
  finishRun,
  recordFilters,
  recordOutcome,
  runKeys,
  storedApplied,
  storedClassify,
  storedFilterStep,
  type ClassifyStep,
} from './runs.ts';

export interface LabelMessagesInput {
  organizationId: ScopeOrganizationId;
  /** New messages (from `mail.received` / `mail.sent` events), labeled one by one in order. */
  messageIds: readonly Id<'msg'>[];
  signal?: AbortSignal;
  /** Signals clients after the runtime changed state (AI paused, provider health). */
  notifyChanges?: (organizationId: Id<'org'>, seq: string) => void;
  /** The command runner; defaults to the module's (`deps.api()`). Jobs pass their context. */
  host?: CommandHost;
  /** Reads bodies filter conditions need; without one those filters are held. */
  bodies?: BodyLoader;
  /** A pass may already have held filter labels for these messages. */
  resumed?: boolean;
  /** No further attempt follows: what is still held is given up on. */
  lastAttempt?: boolean;
}

export type LabelMessageOutcome =
  /**
   * Nothing to do: skipped message, no filter matched and no AI label is active, or the user
   * cancelled the message's run.
   */
  | {
      messageId: Id<'msg'>;
      status: 'skipped';
      /** `not_configured`: AI labels are active but AI is not set up, and no filter matched. */
      reason: SkipReason | 'no_labels' | 'cancelled' | 'not_configured';
      /** Filter labels waiting for the body. */
      held?: Id<'lbl'>[];
    }
  /**
   * Done. `applied`: labels set (or already set); `results`: every AI label's answer. A failed
   * call still applies the filter labels; its labels are `failed` with `errorCode`.
   */
  | {
      messageId: Id<'msg'>;
      status: 'labeled';
      runId: Id<'run'>;
      userId: Id<'usr'>;
      applied: Id<'lbl'>[];
      results: LabelResult[];
      commandIds: Id<'cmd'>[];
      errorCode?: string;
      /** AI labels were not asked: AI is not set up (filter labels applied). */
      aiSkipped?: 'not_configured';
      /** Filter labels waiting for the body. */
      held?: Id<'lbl'>[];
    }
  /**
   * Left for later (AI paused, a ceiling, providers unavailable): nothing applied. Keep the event pending and call again after resume.
   */
  | {
      messageId: Id<'msg'>;
      status: 'deferred';
      runId: Id<'run'> | null;
      errorCode: AiErrorCode;
    };

/** Labels new mail; see the header. Call outside any transaction. */
export async function labelMessages(
  deps: AiDeps,
  input: LabelMessagesInput,
): Promise<LabelMessageOutcome[]> {
  const host = input.host ?? deps.api();
  const outcomes: LabelMessageOutcome[] = [];
  for (const messageId of input.messageIds) {
    input.signal?.throwIfAborted();
    outcomes.push(await labelOne(deps, host, input, messageId));
  }
  return outcomes;
}

async function labelOne(
  deps: AiDeps,
  host: CommandHost,
  input: LabelMessagesInput,
  messageId: Id<'msg'>,
): Promise<LabelMessageOutcome> {
  const db = deps.database();
  const { organizationId } = input;
  const loaded = await loadMessageFacts(db, organizationId, messageId);
  if (!loaded.ok) {
    if (input.resumed) await closeHeldRun(deps, organizationId, messageId, null);
    return { messageId, status: 'skipped', reason: loaded.reason };
  }
  const facts = loaded.facts;
  const userId = facts.ownerUserId;
  const threadId = facts.row.threadId;
  const defined = await loadDefinedLabels(db, organizationId, userId);
  const { matched: filters, held } = await matchingFilterLabels(db, facts, defined, input.bodies);
  const heldIds = held.map((label) => label.id);
  let aiLabels = defined
    .filter((label): label is AiLabel => label.definition.kind === 'ai')
    .slice(0, MAX_AI_LABELS)
    .filter((label) => appliesTo(label.definition.appliesTo, facts.direction));

  const now = () => new Date(deps.now());
  const owner = { organizationId, userId };
  // Not set up (no models, no adapters, no data-sharing acknowledgement): the AI labels are
  // skipped (not failed) and the filter labels still apply; nothing waits for AI to be set up,
  // so configuring it later labels new mail only (older mail through a confirmed backfill).
  let aiSkipped: 'not_configured' | undefined;
  if (aiLabels.length > 0 && !(await aiConfigured(deps, owner))) {
    aiSkipped = 'not_configured';
    aiLabels = [];
  }
  if (filters.length === 0 && aiLabels.length === 0 && (held.length === 0 || !input.lastAttempt)) {
    // Nothing to apply, or nothing yet.
    if (held.length === 0 && input.resumed) {
      await closeHeldRun(deps, organizationId, messageId, userId);
    }
    return {
      messageId,
      status: 'skipped',
      reason: aiSkipped ?? 'no_labels',
      ...(held.length > 0 ? { held: heldIds } : {}),
    };
  }
  const cancelled = (): LabelMessageOutcome => ({
    messageId,
    status: 'skipped',
    reason: 'cancelled',
  });

  let run: RunRow;
  try {
    ({ run } = await createRun(
      db,
      owner,
      {
        initiator: 'labeling',
        tier: aiLabels.length > 0 ? 'classify' : null,
        idempotencyKey: runKeys.live(messageId),
        inputRefs: [
          {
            messageId,
            threadId: threadId!,
            mailboxId: facts.row.mailboxId,
            providerMessageId: facts.row.providerMessageId,
            providerThreadId: facts.row.providerThreadId,
          },
        ],
      },
      now(),
    ));
  } catch (error) {
    if (error instanceof RunInactiveError) return cancelled();
    throw error;
  }
  // Already labeled (a retried event): the stored outcome, no second call or command.
  if (run.state === 'succeeded') return storedOutcome(run, messageId, userId);

  let step: ClassifyStep | undefined = storedClassify(run, messageId);
  if (aiLabels.length > 0 && !step) {
    try {
      ({ step } = await classifyOnce(
        db,
        run,
        messageId,
        () =>
          askLabels(
            deps,
            {
              ...owner,
              deployment: deps.options.deployment ?? 'remote',
              runId: run.id,
              kind: 'live',
              ...(input.signal ? { signal: input.signal } : {}),
              ...(input.notifyChanges ? { notifyChanges: input.notifyChanges } : {}),
            },
            facts,
            aiLabels,
            { useCache: false },
          ),
        now,
      ));
    } catch (error) {
      if (error instanceof RunInactiveError) return cancelled();
      const code = (error as AiRuntimeError).code;
      await finishRun(db, run, { state: 'failed', errorCode: code, now: now() });
      return { messageId, status: 'deferred', runId: run.id, errorCode: code };
    }
  }
  // The filter labels the pass first decided go with the first apply, so a retried first apply
  // keeps its payload. What matches on a later attempt comes after it, under a command of its
  // own: each new set of labels gets its step, and a crash replays the same set.
  const recorded = storedFilterStep(run, messageId);
  if (!recorded && (filters.length > 0 || held.length > 0)) {
    await recordFilters(
      db,
      run,
      messageId,
      filters.map((label) => label.id),
      now(),
    );
  }
  const decided = new Set([
    ...(recorded?.labelIds ?? filters.map((label) => label.id)),
    ...(storedApplied(run, messageId) ?? []),
  ]);
  const firstDone = storedApplied(run, messageId) !== undefined;
  const firstFilters = filters.filter((label) => decided.has(label.id));
  const lateFilters = filters.filter((label) => !decided.has(label.id));
  const lateStep = lateFilters
    .map((label) => label.id)
    .sort()
    .join(',');

  if (aiSkipped) {
    await updateRun(
      db,
      owner,
      run.id,
      { steps: [{ kind: 'classify_skipped', key: 'classify_skipped', reason: aiSkipped }] },
      now(),
    );
  }
  let results = step ? labelResults(step, aiLabels, threadId) : [];
  const ruleAdd = (label: { id: Id<'lbl'> }) => ({
    labelId: label.id,
    assignedBy: 'rule' as const,
  });
  const firstAdd: AppLabelEntry['add'] = firstDone
    ? []
    : [
        ...firstFilters.map(ruleAdd),
        ...results
          .filter((result) => result.applied)
          .map((result) => ({
            labelId: result.labelId,
            assignedBy: 'ai' as const,
            confidence: result.p!,
          })),
      ];
  const lateAdd = lateFilters.map(ruleAdd);
  const apply = (step: string, add: AppLabelEntry['add']) =>
    applyAppLabels(host, db, run, step, [{ messageId, threadId, add, remove: [] }], {
      now,
      deployment: deps.options.deployment ?? 'remote',
      aiProvenance: true,
    });
  let applied;
  try {
    const first = await apply(`label:${messageId}`, firstAdd);
    const late = first.error ? null : await apply(`label:${messageId}:${lateStep}`, lateAdd);
    applied = {
      commandIds: [...first.commandIds, ...(late?.commandIds ?? [])],
      skipped: [...first.skipped, ...(late?.skipped ?? [])],
      error: first.error ?? late?.error,
    };
  } catch (error) {
    if (error instanceof RunInactiveError) return cancelled();
    throw error;
  }
  // Skipped entries name the message (refused or gone) or a label (deleted meanwhile).
  const skipped = new Set(applied.skipped.map((item) => item.id));
  const kept = (labelId: Id<'lbl'>) =>
    applied.error === undefined && !skipped.has(messageId) && !skipped.has(labelId);
  results = results.map((result) =>
    kept(result.labelId) ? result : { ...result, applied: false },
  );
  const firstApplied = firstAdd.map((add) => add.labelId).filter(kept);
  const lateApplied = lateAdd.map((add) => add.labelId).filter(kept);
  if (!firstDone) await recordOutcome(db, run, messageId, firstApplied, now());
  if (lateApplied.length > 0) {
    await recordOutcome(db, run, messageId, lateApplied, now(), lateStep);
  }
  const outcome = {
    messageId,
    status: 'labeled' as const,
    runId: run.id,
    userId,
    applied: [...firstApplied, ...lateApplied],
    results,
    commandIds: applied.commandIds,
    ...(aiSkipped ? { aiSkipped } : {}),
    ...(held.length > 0 ? { held: heldIds } : {}),
  };
  // Still waiting for the body: the run stays open for the next attempt.
  if (held.length > 0 && !input.lastAttempt && !applied.error) {
    return { ...outcome, ...(step?.errorCode ? { errorCode: step.errorCode } : {}) };
  }
  const errorCode = applied.error ?? (held.length > 0 ? BODY_UNAVAILABLE : step?.errorCode);
  await finishRun(db, run, {
    state: applied.error || held.length > 0 ? 'failed' : 'succeeded',
    errorCode: errorCode ?? null,
    labelResults: results,
    now: now(),
  });
  return { ...outcome, ...(errorCode ? { errorCode } : {}) };
}

/** Ends the run a held pass left open, when nothing is left for it to do. */
async function closeHeldRun(
  deps: AiDeps,
  organizationId: ScopeOrganizationId,
  messageId: Id<'msg'>,
  userId: Id<'usr'> | null,
): Promise<void> {
  const db = deps.database();
  const [open] = await db
    .select()
    .from(aiRuns)
    .where(
      organizationScope(organizationId).where(
        aiRuns,
        eq(aiRuns.idempotencyKey, runKeys.live(messageId)),
        eq(aiRuns.state, 'running'),
        userId ? eq(aiRuns.userId, userId) : undefined,
      ),
    );
  if (open) await finishRun(db, open, { state: 'succeeded', now: new Date(deps.now()) });
}

/** The outcome a finished live run recorded. */
function storedOutcome(run: RunRow, messageId: Id<'msg'>, userId: Id<'usr'>): LabelMessageOutcome {
  return {
    messageId,
    status: 'labeled',
    runId: run.id,
    userId,
    applied: storedApplied(run, messageId) ?? [],
    results: run.labelResults,
    commandIds: run.commandIds as Id<'cmd'>[],
    ...(run.errorCode ? { errorCode: run.errorCode } : {}),
  };
}
