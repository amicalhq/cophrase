// SPDX-License-Identifier: AGPL-3.0-only

// `ai.memory.add`, `ai.memory.decide`, `ai.memory.delete`, `ai.memory.extract`.
//
// The AI proposes and the user accepts: `extract` only ever stores `proposed` rows (with one
// `ai_memories` notice); nothing loads into a prompt until `decide` accepts it (optionally with
// edited text) or `add` stores the user's own text as accepted. A rejected proposal is deleted.
// Limits: 100 accepted memories and one accepted writing style per user (a new accepted style
// replaces the old one), `MAX_PROPOSED` proposals waiting. Models cannot reach these commands:
// no tool maps to them.
import { idInUse, organizationScope } from '@cophrase/db';
import {
  AddMemoryPayload,
  AI_COMMANDS,
  DecideMemoryPayload,
  DeleteMemoryPayload,
  ExtractMemoriesPayload,
  MEMORY_LIMITS,
  type ExtractMemoriesPayload as ExtractPayload,
  type MemoryKind,
} from '@cophrase/contracts';
import type { Transaction, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { createNotificationIn, defineCommand, ServerError } from '@cophrase/server';
import { and, eq, sql } from 'drizzle-orm';
import type { AiDeps } from '../contribution.ts';
import { AI_SYSTEM_ACTOR } from '../providers/repository.ts';
import { aiMemories } from '../schema.ts';
import { stableId } from '../skills/output.ts';
import { extractCandidates, type Extraction } from './extract.ts';
import {
  acceptedStyle,
  addTombstone,
  flatText,
  lockOwner,
  textHash,
  tombstoneHashes,
  countOf,
  existingTexts,
  MAX_PROPOSED,
  memoryDelete,
  memoryUpsert,
  ownMemory,
  type MemoryRow,
} from './store.ts';

type Owner = { organizationId: ScopeOrganizationId; userId: Id<'usr'> };

const limitOf = (kind: MemoryKind) =>
  kind === 'writing_style' ? MEMORY_LIMITS.writingStyleChars : MEMORY_LIMITS.memoryChars;

/** The caller's accepted style row, removed (a new accepted style replaces it). */
async function removeAcceptedStyle(
  tx: Transaction,
  owner: Owner,
  record: (change: ReturnType<typeof memoryDelete>) => void,
): Promise<void> {
  const current = await acceptedStyle(tx, owner);
  if (!current) return;
  await tx
    .delete(aiMemories)
    .where(organizationScope(owner).whereOwn(aiMemories, eq(aiMemories.id, current.id)));
  record(memoryDelete(current));
}

async function assertRoom(tx: Transaction, owner: Owner, kind: MemoryKind): Promise<void> {
  if (kind !== 'memory') return;
  if ((await countOf(tx, owner, 'memory', 'accepted')) >= MEMORY_LIMITS.acceptedMemories) {
    throw new ServerError('conflict', 'You have the most memories allowed', {
      code: 'memory_limit',
    });
  }
}

export function memoryCommands(deps: AiDeps) {
  const add = defineCommand({
    type: AI_COMMANDS.addMemory,
    apiScope: 'person',
    payload: AddMemoryPayload,
    async handle(ctx, payload, tx) {
      const owner = { organizationId: ctx.organizationId, userId: ctx.userId };
      await lockOwner(tx, owner);
      // Ids are global: one taken anywhere answers the same as one of the caller's.
      if (await idInUse(tx, aiMemories, payload.id)) {
        throw new ServerError('conflict', 'A memory with this id exists');
      }
      await assertRoom(tx, owner, payload.kind);
      if (payload.kind === 'writing_style') {
        await removeAcceptedStyle(tx, owner, ctx.recordChange);
      }
      const [row] = await tx
        .insert(aiMemories)
        .values(
          organizationScope(owner).values({
            id: payload.id,
            userId: owner.userId,
            kind: payload.kind,
            text: payload.text,
            state: 'accepted',
            source: 'user',
            revision: 1,
          }),
        )
        .onConflictDoNothing()
        .returning();
      // Another user's row with this id (ids are global): the same answer, nothing revealed.
      if (!row) throw new ServerError('conflict', 'A memory with this id exists');
      ctx.recordChange(memoryUpsert(row));
      return { id: row.id, revision: row.revision };
    },
  });

  const decide = defineCommand({
    type: AI_COMMANDS.decideMemory,
    apiScope: 'person',
    payload: DecideMemoryPayload,
    async handle(ctx, payload, tx) {
      const owner = { organizationId: ctx.organizationId, userId: ctx.userId };
      await lockOwner(tx, owner);
      const current = await ownMemory(tx, owner, payload.id, true);
      if (!current) throw new ServerError('not_found', 'No such memory');
      if (current.state !== 'proposed') {
        throw new ServerError('conflict', 'This proposal was already decided');
      }
      if (!payload.accept) {
        await tx
          .delete(aiMemories)
          .where(organizationScope(ctx).whereOwn(aiMemories, eq(aiMemories.id, current.id)));
        await addTombstone(tx, owner, current.text);
        ctx.recordChange(memoryDelete(current));
        return { id: current.id, state: 'rejected' as const };
      }
      const text = payload.text ?? current.text;
      if (text.length > limitOf(current.kind)) {
        throw new ServerError('bad_request', 'Too long', { field: 'text' });
      }
      await assertRoom(tx, owner, current.kind);
      if (current.kind === 'writing_style') {
        await removeAcceptedStyle(tx, owner, ctx.recordChange);
      }
      const [row] = await tx
        .update(aiMemories)
        .set({
          state: 'accepted',
          text,
          revision: sql`${aiMemories.revision} + 1`,
          updatedAt: new Date(),
        })
        .where(
          organizationScope(ctx).where(
            aiMemories,
            and(eq(aiMemories.id, current.id), eq(aiMemories.userId, ctx.userId)),
          ),
        )
        .returning();
      ctx.recordChange(memoryUpsert(row!));
      return { id: row!.id, state: row!.state, revision: row!.revision };
    },
  });

  const remove = defineCommand({
    type: AI_COMMANDS.deleteMemory,
    apiScope: 'settings',
    payload: DeleteMemoryPayload,
    async handle(ctx, payload, tx): Promise<{ id: Id<'amr'> }> {
      const owner = { organizationId: ctx.organizationId, userId: ctx.userId };
      const current = await ownMemory(tx, owner, payload.id, true);
      if (!current) throw new ServerError('not_found', 'No such memory');
      await tx
        .delete(aiMemories)
        .where(organizationScope(ctx).whereOwn(aiMemories, eq(aiMemories.id, current.id)));
      ctx.recordChange(memoryDelete(current));
      return { id: current.id };
    },
  });

  const extract = defineCommand({
    type: AI_COMMANDS.extractMemories,
    apiScope: ['settings', 'read'],
    payload: ExtractMemoriesPayload,
    // The model call runs here, outside the transaction; a replayed command never reaches it.
    prepare: (ctx, payload: ExtractPayload): Promise<Extraction> =>
      extractCandidates(deps, ctx, { kind: payload.kind, runId: payload.runId }),
    async handle(ctx, _payload, tx, prepared: Extraction) {
      const owner = { organizationId: ctx.organizationId, userId: ctx.userId };
      const kind = prepared.kind;
      await lockOwner(tx, owner);
      const known = new Set((await existingTexts(tx, owner, kind)).map(flatText));
      const rejected = await tombstoneHashes(tx, owner);
      let room = Infinity;
      if (kind === 'memory') {
        room = MAX_PROPOSED - (await countOf(tx, owner, 'memory', 'proposed'));
      } else {
        // One proposed style at a time: a new proposal replaces the waiting one.
        const [waiting] = await tx
          .select()
          .from(aiMemories)
          .where(
            organizationScope(owner.organizationId).where(
              aiMemories,
              eq(aiMemories.userId, owner.userId),
              eq(aiMemories.kind, 'writing_style'),
              eq(aiMemories.state, 'proposed'),
            ),
          );
        if (waiting && prepared.candidates.length > 0) {
          await tx
            .delete(aiMemories)
            .where(organizationScope(ctx).whereOwn(aiMemories, eq(aiMemories.id, waiting.id)));
          ctx.recordChange({ ...memoryDelete(waiting), actor: AI_SYSTEM_ACTOR });
          known.delete(flatText(waiting.text));
        }
      }
      const created: MemoryRow[] = [];
      for (const [index, { text, flags }] of prepared.candidates.entries()) {
        if (created.length >= room || known.has(flatText(text))) continue;
        // A text the user rejected before does not come back.
        if (rejected.has(textHash(text))) continue;
        const [row] = await tx
          .insert(aiMemories)
          .values(
            organizationScope(owner).values({
              id: stableId('amr', `ai.memory:${prepared.runId}:${index}`),
              userId: owner.userId,
              kind,
              text,
              state: 'proposed',
              source: kind === 'writing_style' ? 'sent_mail' : 'chat',
              sourceRunId: prepared.runId,
              reviewFlags: flags,
              revision: 1,
            }),
          )
          .onConflictDoNothing()
          .returning();
        if (!row) continue;
        known.add(flatText(text));
        created.push(row);
        ctx.recordChange({ ...memoryUpsert(row), actor: AI_SYSTEM_ACTOR });
      }
      if (created.length > 0) {
        await createNotificationIn(tx, {
          id: stableId('ntf', `ai.memories:${prepared.runId}`),
          organizationId: owner.organizationId,
          userId: owner.userId,
          data: { kind: 'ai_memories', count: created.length },
        });
      }
      return { runId: prepared.runId };
    },
  });

  return [add, decide, remove, extract];
}
