// SPDX-License-Identifier: AGPL-3.0-only

// The mail module's part of account removal (`dataLifecycle`). `unlink` takes every mailbox the
// person owns out of service, revokes its provider grant (where the provider can) and purges it
// through mail's own mailbox purge. `purge` then deletes their per-user rows that are not keyed
// by one of those mailboxes: drafts, views, thread states and triage history on mailboxes they
// could read, labels, sender and contact data, unsubscribes, signatures, templates (shared ones
// too, with a delete in the organization's feed), their own OAuth clients and pending OAuth
// flows. Their secrets go with the platform module's purge, which runs after this one.
import { appendChanges, organizationScope } from '@cophrase/db';
import type { DataLifecycle, LifecycleScope, PurgeResult } from '@cophrase/server';
import { eq } from 'drizzle-orm';
import { ENTITY } from './mappers.ts';
import { oauthClients, oauthFlows } from './oauth-schema.ts';
import {
  avatarAddresses,
  avatarUsers,
  contactAddresses,
  drafts,
  labels,
  mailboxes,
  mailboxPreferences,
  senderPreferences,
  signatures,
  templates,
  threadStates,
  triageEffects,
  unsubscribes,
  views,
} from './schema.ts';
import {
  ACCOUNT_REMOVAL_ACTOR,
  dropMailboxHistory,
  purgeMailbox,
  type MailSync,
} from './sync/index.ts';
import { RevokeRetryError, type CredentialProvider } from './credentials.ts';

export interface MailLifecycleDeps {
  /** The sync engine, when composed: its unlink stops sync and revokes grants. */
  sync?: MailSync;
  /** Without an engine: the credential store whose entries purging a mailbox deletes. */
  credentials?: CredentialProvider;
}

const noCredentialStore: CredentialProvider = {
  getCredentials: () => Promise.reject(new Error('no credentials')),
  refresh: () => Promise.reject(new Error('no credentials')),
  markInvalid: () => Promise.resolve(false),
  remove: () => Promise.resolve(),
};

/** Without a sync engine: mark each owned mailbox removing and purge it directly. */
async function unlinkWithoutEngine(
  scope: LifecycleScope,
  credentials: CredentialProvider,
): Promise<PurgeResult> {
  const { db, organizationId, userId } = scope;
  const owned = await db
    .select({ id: mailboxes.id })
    .from(mailboxes)
    .where(
      organizationScope(organizationId).where(
        mailboxes,
        eq(mailboxes.ownerType, 'user'),
        eq(mailboxes.ownerUserId, userId),
      ),
    );
  for (const { id } of owned) {
    scope.signal.throwIfAborted();
    if (scope.keptMailboxes?.has(id)) continue;
    await db
      .update(mailboxes)
      .set({ status: 'removing' })
      .where(organizationScope(organizationId).where(mailboxes, eq(mailboxes.id, id)));
    if ((await credentials.revoke?.(id)) === 'retry' && !scope.lastAttempt) {
      throw new RevokeRetryError();
    }
    const done = await purgeMailbox(db, id, { credentials, signal: scope.signal });
    if (!done) return { done: false };
    await dropMailboxHistory(db, organizationId, id);
  }
  return { done: true };
}

async function purgeUserRows(scope: LifecycleScope): Promise<PurgeResult> {
  const { db, organizationId, userId } = scope;
  await db.transaction(async (tx) => {
    await tx
      .delete(drafts)
      .where(organizationScope(organizationId).where(drafts, eq(drafts.userId, userId)));
    await tx
      .delete(views)
      .where(organizationScope(organizationId).where(views, eq(views.userId, userId)));
    await tx
      .delete(threadStates)
      .where(
        organizationScope(organizationId).where(threadStates, eq(threadStates.userId, userId)),
      );
    await tx
      .delete(triageEffects)
      .where(
        organizationScope(organizationId).where(triageEffects, eq(triageEffects.userId, userId)),
      );
    await tx
      .delete(mailboxPreferences)
      .where(
        organizationScope(organizationId).where(
          mailboxPreferences,
          eq(mailboxPreferences.userId, userId),
        ),
      );
    await tx
      .delete(senderPreferences)
      .where(
        organizationScope(organizationId).where(
          senderPreferences,
          eq(senderPreferences.userId, userId),
        ),
      );
    await tx
      .delete(contactAddresses)
      .where(
        organizationScope(organizationId).where(
          contactAddresses,
          eq(contactAddresses.userId, userId),
        ),
      );
    // The user's avatar map (cache; its photo blobs are collected once unreferenced).
    await tx
      .delete(avatarAddresses)
      .where(
        organizationScope(organizationId).where(
          avatarAddresses,
          eq(avatarAddresses.userId, userId),
        ),
      );
    await tx
      .delete(avatarUsers)
      .where(organizationScope(organizationId).where(avatarUsers, eq(avatarUsers.userId, userId)));
    await tx
      .delete(unsubscribes)
      .where(
        organizationScope(organizationId).where(unsubscribes, eq(unsubscribes.userId, userId)),
      );
    await tx
      .delete(signatures)
      .where(organizationScope(organizationId).where(signatures, eq(signatures.userId, userId)));
    await tx
      .delete(labels)
      .where(
        organizationScope(organizationId).where(
          labels,
          eq(labels.ownerType, 'user'),
          eq(labels.ownerId, userId),
        ),
      );
    const removed = await tx
      .delete(templates)
      .where(organizationScope(organizationId).where(templates, eq(templates.userId, userId)))
      .returning({
        id: templates.id,
        visibility: templates.visibility,
        revision: templates.revision,
      });
    // Other members' clients drop the shared ones.
    await appendChanges(
      tx,
      organizationId,
      removed
        .filter((row) => row.visibility === 'organization')
        .map((row) => ({
          scopeType: 'organization' as const,
          scopeId: organizationId,
          entity: ENTITY.template,
          entityId: row.id,
          op: 'delete' as const,
          revision: row.revision + 1,
          actor: ACCOUNT_REMOVAL_ACTOR,
        })),
    );
    await tx
      .delete(oauthFlows)
      .where(organizationScope(organizationId).where(oauthFlows, eq(oauthFlows.userId, userId)));
    await tx
      .delete(oauthClients)
      .where(
        organizationScope(organizationId).where(oauthClients, eq(oauthClients.ownerUserId, userId)),
      );
  });
  return { done: true };
}

export function mailLifecycle(deps: MailLifecycleDeps): DataLifecycle {
  return {
    entities: [],
    unlink: (scope) =>
      deps.sync
        ? deps.sync.unlinkUser(scope.db, scope)
        : unlinkWithoutEngine(scope, deps.credentials ?? noCredentialStore),
    purge: purgeUserRows,
  };
}
