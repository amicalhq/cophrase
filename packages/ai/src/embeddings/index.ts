// SPDX-License-Identifier: AGPL-3.0-only

// Semantic search: the per-user embedding model, the embedding job (live and bulk modes) and
// vector retrieval. This folder's part of the `ai` module (see ../contribution.ts); add commands,
// entities, jobs and routes here, not in module.ts.
import type { AiPart } from '../contribution.ts';
import { resumeHooks } from '../runtime/paused.ts';
import { embeddingCommands } from './commands.ts';
import { AI_EMBED_HEAL_JOB, AI_EMBED_JOB, embedHealJob, embedJob, embedResumeHook } from './job.ts';
import { embeddingModelEntity } from './model.ts';

export const embeddingsPart: AiPart = (deps) => {
  resumeHooks(deps).push(embedResumeHook(deps));
  return {
    commands: embeddingCommands(deps),
    entities: [embeddingModelEntity],
    jobs: { [AI_EMBED_JOB]: embedJob(deps), [AI_EMBED_HEAL_JOB]: embedHealJob(deps) },
  };
};

export { CHUNK_CHARS, MAX_CHUNKS_PER_MESSAGE, messageChunks, stripSignature } from './chunk.ts';
export {
  buildMemoryMb,
  ensureHnswIndex,
  HNSW_INDEX,
  hnswIndexState,
  type HnswOutcome,
} from './hnsw.ts';
export {
  activeModel,
  AI_EMBED_HEAL_JOB,
  AI_EMBED_JOB,
  EMBED_BATCH,
  EMBED_BATCHES_PER_RUN,
  ensureEmbedJobTx,
  ensureEmbeddingAfterIngest,
  healEmbeddings,
  LIVE_GRACE_MS,
  runEmbedding,
  type EmbedRunInput,
  type EmbedHealResult,
  type EmbedRunResult,
} from './job.ts';
export { embeddingModelEntity, toEmbeddingModel } from './model.ts';
export {
  MIN_SIMILARITY,
  reciprocalRankFusion,
  RRF_K,
  semanticThreads,
  VECTOR_CHUNKS,
  VECTOR_PLAN,
  vectorChunks,
  vectorChunksSql,
  type SemanticHit,
} from './search.ts';
export { estimateIndex, insertChunks, pruneOutsideWindow, REFUSED_CHUNK } from './store.ts';
