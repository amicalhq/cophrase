// SPDX-License-Identifier: AGPL-3.0-only

// Embedding calls (semantic search). Unlike the tiered calls in runtime.ts, the provider and
// model come from the user's `embedding_models` row, and every call:
//
// 1. Gate: an adapter with embedding models; the person's consent to send content to the AI
//    provider (`dataSharingAcknowledgedAt`, else `consent_required`, as in runtime.ts; the
//    configure probe, which sends only a fixed text, is exempt); AI not paused for a provider
//    reason (a skill `daily_ceiling` pause does not stop embedding: the ceilings are
//    separate); for `live` calls the day's live embedding tokens plus this request within `embeddingDailyTokens`
//    (checked and reserved atomically per user, usage.ts). Reaching it fails the call with
//    `daily_ceiling` and pauses nothing else: labeling and skills go on. `index` (the
//    confirmed bulk index) is exempt.
// 2. One model, no fallback (the vectors of different models are not comparable). The SDK's
//    retries are off.
// 3. Usage: every vendor call writes one `ai_usage` row (tier `embedding`, the call's kind). A
//    provider source's row (provider-sources.ts) runs on the source's embedding model, after the
//    source admitted the call (not for the probe), and the source is told of each call
//    (`recordCall`, in the transaction that writes the row).
// 4. Shape: every vector must have `EMBEDDING_DIMENSIONS` finite values; otherwise
//    `invalid_output` (the job then pauses the model instead of retrying).
//
// Vendor errors leave as code-only `AiRuntimeError`s. Calls run outside any open transaction.
import { EMBEDDING_DIMENSIONS, isBuiltInAiPauseReason, type Deployment } from '@cophrase/contracts';
import type { Database, Executor, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { embedMany, type EmbeddingModel } from 'ai';
import type { AiDeps } from '../contribution.ts';
import { admitThrough, type ProviderSource } from '../provider-sources.ts';
import { resolveProvider } from '../providers/repository.ts';
import type { UsageKind } from '../schema.ts';
import { estimateTokens } from './budget.ts';
import {
  AiRuntimeError,
  FALLBACK_KINDS,
  safeCause,
  vendorErrorKind,
  vendorRefusedModel,
} from './errors.ts';
import { effectiveAiState } from './paused.ts';
import { localDay, loadAiSettings } from './settings.ts';
import {
  fillReservation,
  recordUsage,
  releaseReservation,
  reserveEmbeddingUsage,
} from './usage.ts';

export interface EmbedContext {
  organizationId: ScopeOrganizationId;
  userId: Id<'usr'>;
  deployment?: Deployment;
  runId?: Id<'run'> | null;
  /** `live` (counted against `embeddingDailyTokens`) or `index` (the confirmed bulk index). */
  kind: Extract<UsageKind, 'live' | 'index'>;
  signal?: AbortSignal;
  notifyChanges?: (organizationId: Id<'org'>, seq: string) => void;
  /**
   * The configure probe: no paused or ceiling gate (like the provider test), still recorded.
   */
  probe?: boolean;
}

export interface EmbedTarget {
  providerId: Id<'aip'>;
  model: string;
}

export interface EmbedResult {
  vectors: number[][];
  /** Tokens the provider reported (the estimate when it reports none). */
  tokens: number;
}

/** What the recorder needs of an embedding call, across model spec versions. */
type DoEmbed = (options: { values: unknown[] }) => Promise<{
  usage?: { tokens?: number };
  response?: unknown;
}>;

/** Embeds `values` with the user's embedding model (see the header). */
export async function embedTexts(
  deps: AiDeps,
  ctx: EmbedContext,
  target: EmbedTarget,
  values: readonly string[],
): Promise<EmbedResult> {
  if (values.length === 0) return { vectors: [], tokens: 0 };
  const adapter = deps.adapters?.model;
  if (!adapter?.embeddingModel) throw new AiRuntimeError('not_configured');
  const db: Database = deps.database();
  const now = () => new Date(deps.now());
  const estimate = values.reduce((sum, value) => sum + estimateTokens(value), 0);

  let reservation: Id<'aiu'> | null = null;
  try {
    if (!ctx.probe) {
      const state = await effectiveAiState(deps, ctx, {
        db,
        ...(ctx.notifyChanges ? { notifyChanges: ctx.notifyChanges } : {}),
      });
      // A ceiling pause doesn't stop embedding; a source's refusal stops only calls through
      // sources (the source is asked again below).
      if (
        state?.pausedReason &&
        state.pausedReason !== 'daily_ceiling' &&
        isBuiltInAiPauseReason(state.pausedReason)
      ) {
        throw new AiRuntimeError('paused', state.pausedReason);
      }
      // Mail text goes to the provider: like every model call, only after the person agreed.
      const settings = await loadAiSettings(db, ctx);
      if (!settings.ai.dataSharingAcknowledgedAt) throw new AiRuntimeError('consent_required');
      if (ctx.kind === 'live') {
        const day = localDay(deps.now(), settings.timeZone);
        const reserved = await reserveEmbeddingUsage(
          db,
          {
            organizationId: ctx.organizationId,
            userId: ctx.userId,
            runId: ctx.runId ?? null,
            estimate,
            at: now(),
          },
          new Date(day.start),
        );
        if (!reserved.ok) throw new AiRuntimeError('daily_ceiling');
        reservation = reserved.reservation;
      }
    }

    const resolved = await resolveProvider(deps, db, ctx, target.providerId);
    if (!resolved.ok) {
      if (resolved.code === 'provider_missing') throw new AiRuntimeError('not_configured');
      if (resolved.code === 'blocked_base_url') throw new AiRuntimeError('provider_unreachable');
      throw new AiRuntimeError('provider_auth');
    }
    // A source's row: the source's embedding model, adapter and admission.
    const { source } = resolved;
    const modelId = source ? source.model('embedding') : target.model;
    if (source && !ctx.probe) {
      const admission = await admitThrough(source, db, {
        organizationId: ctx.organizationId,
        userId: ctx.userId,
        tier: 'embedding',
        now: now(),
      });
      if (!admission.ok) throw new AiRuntimeError('paused', admission.reason);
    }

    const record = async (
      outcome: 'ok' | 'error',
      tokens: number,
      requestId: string | null,
    ): Promise<void> => {
      const fields = {
        providerId: target.providerId,
        model: modelId,
        inputTokens: tokens,
        outputTokens: 0,
        requestId,
        outcome,
        at: now(),
      };
      const filled = reservation;
      reservation = null;
      const write = async (tx: Executor): Promise<Id<'aiu'>> => {
        if (filled) {
          await fillReservation(tx, filled, fields);
          return filled;
        }
        return recordUsage(tx, {
          organizationId: ctx.organizationId,
          userId: ctx.userId,
          runId: ctx.runId ?? null,
          tier: 'embedding',
          kind: ctx.kind,
          ...fields,
        });
      };
      if (!source?.recordCall) {
        await write(db);
        return;
      }
      await db.transaction(async (tx) => {
        const usageId = await write(tx);
        await source.recordCall!(tx, {
          usageId,
          organizationId: ctx.organizationId,
          userId: ctx.userId,
          runId: ctx.runId ?? null,
          sourceOrganizationId: resolved.row.organizationId,
          tier: 'embedding',
          kind: ctx.kind,
          model: modelId,
          outcome,
          inputTokens: Math.max(0, Math.round(tokens)),
          cachedInputTokens: 0,
          outputTokens: 0,
          at: fields.at,
        });
      });
    };

    let model: EmbeddingModel;
    try {
      const embedder = source ? source.adapter : adapter;
      if (!embedder.embeddingModel) throw new AiRuntimeError('not_configured');
      model = embedder.embeddingModel(resolved.provider, modelId, {
        dimensions: EMBEDDING_DIMENSIONS,
      });
    } catch (error) {
      throw toRuntimeError(error);
    }
    if (typeof model === 'string') throw new Error('Model adapters must return model instances');
    const recorded = new Proxy(model, {
      get(object, property, receiver) {
        const value = Reflect.get(object, property, receiver) as unknown;
        if (property === 'doEmbed' && typeof value === 'function') {
          return async (options: { values: unknown[] }) => {
            const sent = options.values.reduce(
              (sum: number, v: unknown) => sum + estimateTokens(String(v)),
              0,
            );
            let result: Awaited<ReturnType<DoEmbed>>;
            try {
              result = await (value as DoEmbed).call(object, options);
            } catch (error) {
              await record('error', vendorErrorKind(error) === 'aborted' ? sent : 0, null);
              throw error;
            }
            const response = result.response as { headers?: Record<string, string> } | undefined;
            await record(
              'ok',
              result.usage?.tokens ?? sent,
              response?.headers?.['x-request-id'] ?? null,
            );
            return result;
          };
        }
        return typeof value === 'function'
          ? (value as (...a: unknown[]) => unknown).bind(object)
          : value;
      },
    });

    let result: Awaited<ReturnType<typeof embedMany>>;
    try {
      result = await embedMany({
        model: recorded,
        values: [...values],
        maxRetries: 0,
        ...(ctx.signal ? { abortSignal: ctx.signal } : {}),
      });
    } catch (error) {
      throw source
        ? sourceError(source, ctx.organizationId, modelId, error)
        : toRuntimeError(error);
    }
    if (
      result.embeddings.length !== values.length ||
      result.embeddings.some(
        (vector) =>
          vector.length !== EMBEDDING_DIMENSIONS ||
          !vector.every((value) => Number.isFinite(value)),
      )
    ) {
      throw new AiRuntimeError('invalid_output');
    }
    return {
      vectors: result.embeddings.map((vector) => [...vector]),
      tokens: result.usage?.tokens ?? estimate,
    };
  } finally {
    if (reservation) await releaseReservation(db, reservation);
  }
}

/**
 * An embedding call through a source that failed on the source's side (its key refused, the
 * vendor unreachable or busy): the cause to the source for the server log, `source_unavailable`
 * to the caller (nothing for the member to fix).
 */
function sourceError(
  source: ProviderSource,
  organizationId: Id<'org'>,
  model: string,
  error: unknown,
): AiRuntimeError {
  if (error instanceof AiRuntimeError) return error;
  const kind = vendorErrorKind(error);
  if (kind !== 'auth' && kind !== 'unreachable' && !FALLBACK_KINDS.has(kind)) {
    return toRuntimeError(error);
  }
  source.failed?.({
    organizationId,
    tier: 'embedding',
    model,
    kind,
    cause: safeCause(error),
  });
  return new AiRuntimeError('source_unavailable');
}

function toRuntimeError(error: unknown): AiRuntimeError {
  if (error instanceof AiRuntimeError) return error;
  // A model that cannot embed (a chat model) is refused as a bad request, not a bad key.
  if (vendorRefusedModel(error))
    return new AiRuntimeError('bad_request', undefined, safeCause(error));
  switch (vendorErrorKind(error)) {
    case 'aborted':
      return new AiRuntimeError('aborted');
    case 'auth':
      return new AiRuntimeError('provider_auth');
    case 'bad_request':
      return new AiRuntimeError('bad_request', undefined, safeCause(error));
    case 'rate_limited':
    case 'server_error':
      return new AiRuntimeError('provider_unavailable');
    case 'unreachable':
      return new AiRuntimeError('provider_unreachable');
    default:
      return new AiRuntimeError('provider_error', undefined, safeCause(error));
  }
}
