// SPDX-License-Identifier: AGPL-3.0-only

// The ai module's part of account removal (`dataLifecycle.purge`): every per-user row, in an
// order that respects references (proposals and usage before runs, rules before skills,
// embedding models before providers). Their own providers go; the organization's providers stay.
// Provider keys are secrets owned by the user, deleted by the platform module's purge after
// this one. Embeddings of their mailboxes went with mail's unlink step already.
//
// Usage rows go too: they hold the person's calls (model, tokens) and belong to them.
import { organizationScope, trustedScope } from '@cophrase/db';
import type { DataLifecycle } from '@cophrase/server';
import { eq } from 'drizzle-orm';
import {
  aiBriefs,
  aiMemories,
  aiOutputReports,
  aiMemoryTombstones,
  aiProposals,
  aiProviders,
  aiRuns,
  aiSkills,
  aiState,
  aiUsage,
  embeddingModels,
  embeddings,
  rules,
  webhookEndpoints,
} from './schema.ts';

export const aiLifecycle: DataLifecycle = {
  entities: [],
  async purge({ db, organizationId, userId }) {
    await db.transaction(async (tx) => {
      for (const table of [
        aiUsage,
        aiOutputReports,
        aiProposals,
        aiBriefs,
        aiRuns,
        aiState,
        aiMemoryTombstones,
        aiMemories,
        embeddings,
        embeddingModels,
        webhookEndpoints,
      ] as const) {
        await tx
          .delete(table)
          .where(organizationScope(organizationId).where(table, eq(table.userId, userId)));
      }
      for (const table of [rules, aiSkills, aiProviders] as const) {
        await tx
          .delete(table)
          .where(
            organizationScope(organizationId).where(
              table,
              eq(table.ownerType, 'user'),
              eq(table.ownerId, userId),
            ),
          );
      }
    });
    return { done: true };
  },
  /**
   * A mailbox handed to another member: the previous owner's embeddings of its mail go (the new
   * owner's own are built as their pipeline reaches it). Memories don't record the mailbox they
   * came from, so they stay with the person, as their other mail's do.
   */
  async mailboxOwnerChanged(tx, change) {
    await tx
      .delete(embeddings)
      .where(
        organizationScope(trustedScope(change.organizationId)).where(
          embeddings,
          eq(embeddings.mailboxId, change.mailboxId),
          eq(embeddings.userId, change.previousOwner),
        ),
      );
  },
};
