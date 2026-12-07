// SPDX-License-Identifier: AGPL-3.0-only

// `ai.embedding.configure`, `ai.embedding.index`, `ai.embedding.pause`, `ai.embedding.disable`.
//
// Configure needs the opt-in (`semanticSearch.acknowledgedAt`, naming the provider mail text is
// sent to) and a probe call in `prepare` (outside the transaction) returning 768 dimensions:
// OpenAI models are asked for 768 (`text-embedding-3-*`), OpenAI-compatible ones must emit 768
// natively (Ollama `nomic-embed-text`); anything else is refused `unsupported_model`. The same
// provider and model keep the row and its embeddings; a different one (or one after disabling)
// replaces the row, which deletes the old embeddings by cascade, and starts live mode.
//
// Index returns the bulk estimate, or (confirmed) switches the job to bulk mode. Pause stops
// either mode at the next batch; configure (same model) resumes live mode, a new index bulk.
// Disable deletes the user's embeddings and keeps the row `off` (the settings screen remembers
// the choice); a batch in flight inserts nothing afterwards (store.ts).
import { organizationScope } from '@cophrase/db';
import {
  AI_COMMANDS,
  ConfigureEmbeddingPayload,
  DisableEmbeddingPayload,
  IndexEmbeddingsPayload,
  PauseEmbeddingPayload,
  type EmbeddingModel,
  type IndexEmbeddingsResult,
} from '@cophrase/contracts';
import type { Transaction } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import {
  defineCommand,
  ServerError,
  type CommandContext,
  type RequestContext,
} from '@cophrase/server';
import { eq, sql } from 'drizzle-orm';
import type { AiDeps } from '../contribution.ts';
import { ownProvider } from '../providers/repository.ts';
import { embedTexts } from '../runtime/embed.ts';
import { AiRuntimeError } from '../runtime/errors.ts';
import { loadAiSettings } from '../runtime/settings.ts';
import { embeddingModels } from '../schema.ts';
import { cancelQueuedEmbedJobs, ensureEmbedJobTx } from './job.ts';
import { modelDelete, modelUpsert, ownModel, toEmbeddingModel } from './model.ts';
import { deleteModelEmbeddings, estimateIndex, windowOf } from './store.ts';

/** The text of the configure probe (no mail content). */
const PROBE_TEXT = 'Semantic search dimension check';

function refuseUnsupported(model: string): never {
  throw new ServerError(
    'bad_request',
    'This model does not produce 768-dimension embeddings. Use OpenAI text-embedding-3-small ' +
      'or text-embedding-3-large, or Ollama nomic-embed-text.',
    { code: 'unsupported_model', model },
  );
}

async function probe(deps: AiDeps, ctx: RequestContext, providerId: string, model: string) {
  const provider = await ownProvider(deps.database(), ctx, providerId as never);
  if (!provider) throw new ServerError('not_found', 'No such provider', { providerId });
  if (provider.providerType === 'anthropic') refuseUnsupported(model);
  try {
    await embedTexts(
      deps,
      {
        organizationId: ctx.organizationId,
        userId: ctx.userId,
        deployment: ctx.deployment,
        kind: 'live',
        probe: true,
      },
      { providerId: provider.id, model },
      [PROBE_TEXT],
    );
  } catch (error) {
    if (!(error instanceof AiRuntimeError)) throw error;
    switch (error.code) {
      case 'invalid_output':
      case 'bad_request':
        refuseUnsupported(model);
      // falls through (refuseUnsupported never returns)
      case 'not_configured':
        throw new ServerError('capability_unavailable', 'Embeddings are not available here');
      case 'provider_auth':
        throw new ServerError('bad_request', 'The provider refused the key', {
          code: 'provider_auth',
        });
      default:
        throw new ServerError('conflict', 'The provider could not be reached', {
          code: error.code,
        });
    }
  }
}

async function requireOptIn(deps: AiDeps, ctx: RequestContext): Promise<void> {
  const settings = await loadAiSettings(deps.database(), ctx);
  if (!settings.ai.semanticSearch.acknowledgedAt) {
    throw new ServerError('conflict', 'Turn on semantic search first', {
      code: 'not_acknowledged',
    });
  }
}

export function embeddingCommands(deps: AiDeps) {
  const configure = defineCommand({
    type: AI_COMMANDS.configureEmbedding,
    apiScope: 'person',
    payload: ConfigureEmbeddingPayload,
    async prepare(ctx, payload): Promise<{ probed: true }> {
      await requireOptIn(deps, ctx);
      await probe(deps, ctx, payload.providerId, payload.model);
      return { probed: true };
    },
    async handle(ctx, payload, tx): Promise<EmbeddingModel> {
      const provider = await ownProvider(tx, ctx, payload.providerId);
      if (!provider) throw new ServerError('not_found', 'No such provider');
      const now = new Date(deps.now());
      const current = await ownModel(tx, ctx, true);
      if (
        current &&
        current.state !== 'off' &&
        current.providerId === payload.providerId &&
        current.model === payload.model
      ) {
        const [row] = await tx
          .update(embeddingModels)
          .set({
            windowDays: payload.windowDays,
            // Configure resumes a paused model in live mode; a running index goes on.
            ...(current.state === 'paused' ? { state: 'ready' as const } : {}),
            revision: sql`${embeddingModels.revision} + 1`,
            updatedAt: now,
          })
          .where(
            organizationScope(ctx.organizationId).where(
              embeddingModels,
              eq(embeddingModels.id, current.id),
            ),
          )
          .returning();
        ctx.recordChange(modelUpsert(row!));
        await ensureEmbedJobTx(tx, ctx, { runAt: now });
        return toEmbeddingModel(row!);
      }
      if (current) {
        // A new model: the old row and (by cascade) all its embeddings go.
        await tx
          .delete(embeddingModels)
          .where(
            organizationScope(ctx.organizationId).where(
              embeddingModels,
              eq(embeddingModels.id, current.id),
            ),
          );
        ctx.recordChange(modelDelete(current));
      }
      const [row] = await tx
        .insert(embeddingModels)
        .values(
          organizationScope(ctx.organizationId).values({
            id: newId('emd'),
            userId: ctx.userId,
            providerId: payload.providerId,
            model: payload.model,
            state: 'ready',
            windowDays: payload.windowDays,
            indexedThrough: now,
            revision: 1,
            createdAt: now,
            updatedAt: now,
          }),
        )
        .returning();
      ctx.recordChange(modelUpsert(row!));
      await ensureEmbedJobTx(tx, ctx, { runAt: now });
      return toEmbeddingModel(row!);
    },
  });

  const index = defineCommand({
    type: AI_COMMANDS.indexEmbeddings,
    apiScope: 'settings',
    payload: IndexEmbeddingsPayload,
    async handle(ctx, payload, tx): Promise<IndexEmbeddingsResult> {
      const current = await ownModel(tx, ctx, true);
      if (!current || current.state === 'off' || !current.providerId) {
        throw new ServerError('conflict', 'Semantic search is off', { code: 'not_configured' });
      }
      if (payload.estimateOnly) {
        const estimate = await estimateIndex(tx, ctx, current.id, windowOf(current, deps.now()));
        return { status: 'estimate', estimate };
      }
      const now = new Date(deps.now());
      const [row] = await tx
        .update(embeddingModels)
        .set({
          state: 'indexing',
          // Bulk covers the window; live mail is dated after this from now on.
          indexedThrough: now,
          revision: sql`${embeddingModels.revision} + 1`,
          updatedAt: now,
        })
        .where(
          organizationScope(ctx.organizationId).where(
            embeddingModels,
            eq(embeddingModels.id, current.id),
          ),
        )
        .returning();
      ctx.recordChange(modelUpsert(row!));
      await ensureEmbedJobTx(tx, ctx, { runAt: now });
      return { status: 'started' };
    },
  });

  const pause = defineCommand({
    type: AI_COMMANDS.pauseEmbedding,
    apiScope: 'settings',
    payload: PauseEmbeddingPayload,
    async handle(ctx, _payload, tx): Promise<EmbeddingModel> {
      const current = await ownModel(tx, ctx, true);
      if (!current || current.state === 'off') {
        throw new ServerError('conflict', 'Semantic search is off', { code: 'not_configured' });
      }
      if (current.state === 'paused') return toEmbeddingModel(current);
      const [row] = await tx
        .update(embeddingModels)
        .set({
          state: 'paused',
          revision: sql`${embeddingModels.revision} + 1`,
          updatedAt: new Date(deps.now()),
        })
        .where(
          organizationScope(ctx.organizationId).where(
            embeddingModels,
            eq(embeddingModels.id, current.id),
          ),
        )
        .returning();
      await cancelQueuedEmbedJobs(tx, ctx);
      ctx.recordChange(modelUpsert(row!));
      return toEmbeddingModel(row!);
    },
  });

  const disable = defineCommand({
    type: AI_COMMANDS.disableEmbedding,
    apiScope: 'settings',
    payload: DisableEmbeddingPayload,
    async handle(ctx, _payload, tx): Promise<EmbeddingModel | null> {
      const current = await ownModel(tx, ctx, true);
      if (!current) return null;
      const [row] = await tx
        .update(embeddingModels)
        .set({
          state: 'off',
          indexedThrough: null,
          revision: sql`${embeddingModels.revision} + 1`,
          updatedAt: new Date(deps.now()),
        })
        .where(
          organizationScope(ctx.organizationId).where(
            embeddingModels,
            eq(embeddingModels.id, current.id),
          ),
        )
        .returning();
      await deleteModelEmbeddings(tx, ctx, current.id);
      await cancelQueuedEmbedJobs(tx, ctx);
      ctx.recordChange(modelUpsert(row!));
      return toEmbeddingModel(row!);
    },
  });

  return [configure, index, pause, disable];
}

/**
 * When the person withdraws their consent to send content to the AI provider (`ai.consent.set`
 * with `agreed: false`): the user's model is paused and its queued job removed, so no more mail
 * text leaves for indexing. The embeddings already stored stay (they are the person's, on this
 * server); configure resumes live mode once they agree again.
 */
export async function pauseForWithdrawnConsent(
  tx: Transaction,
  ctx: CommandContext,
  at: Date,
): Promise<void> {
  const current = await ownModel(tx, ctx, true);
  if (!current || current.state === 'off' || current.state === 'paused') return;
  await cancelQueuedEmbedJobs(tx, ctx);
  const [row] = await tx
    .update(embeddingModels)
    .set({ state: 'paused', revision: sql`${embeddingModels.revision} + 1`, updatedAt: at })
    .where(
      organizationScope(ctx.organizationId).where(
        embeddingModels,
        eq(embeddingModels.id, current.id),
      ),
    )
    .returning();
  ctx.recordChange(modelUpsert(row!));
}

/**
 * Before a provider is deleted (`ai.provider.delete`): the user's model on it is paused and its
 * embeddings deleted, so nothing stays stored for a model that can no longer be used.
 */
export async function releaseProviderModels(
  tx: Transaction,
  ctx: CommandContext,
  providerId: Id<'aip'>,
): Promise<void> {
  const current = await ownModel(tx, ctx, true);
  if (!current || current.providerId !== providerId) return;
  await deleteModelEmbeddings(tx, ctx, current.id);
  await cancelQueuedEmbedJobs(tx, ctx);
  if (current.state === 'off' || current.state === 'paused') return;
  const [row] = await tx
    .update(embeddingModels)
    .set({ state: 'paused', revision: sql`${embeddingModels.revision} + 1`, updatedAt: new Date() })
    .where(
      organizationScope(ctx.organizationId).where(
        embeddingModels,
        eq(embeddingModels.id, current.id),
      ),
    )
    .returning();
  ctx.recordChange(modelUpsert(row!));
}
