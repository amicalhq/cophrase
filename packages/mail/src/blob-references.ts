// SPDX-License-Identifier: AGPL-3.0-only

// The mail module's answer to blob collection (`ServerModule.blobReferences`): owned blobs that
// a draft (in any state, discarded ones until their row is gone), a signature or a template
// still references, and the cached private avatar photos map entries reference. Blob collection
// never removes these. Avatar photos are not `blobReadable`: only the per-user avatar route
// serves them.
import type { Executor, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { sql } from 'drizzle-orm';
import { rowsOf } from './threads.ts';

export async function mailBlobReferences(
  db: Executor,
  organizationId: Id<'org'>,
  blobIds: readonly Id<'blb'>[],
): Promise<ReadonlySet<Id<'blb'>>> {
  if (blobIds.length === 0) return new Set();
  const ids = sql`array[${sql.join(
    blobIds.map((id) => sql`${id}`),
    sql`, `,
  )}]::text[]`;
  const result = await db.execute(sql`
    select blob_id as "blobId" from mail.draft_attachments
    where organization_id = ${organizationId} and blob_id = any(${ids})
    union
    select a->>'blobId' from mail.signatures s, jsonb_array_elements(s.attachments) a
    where s.organization_id = ${organizationId} and a->>'blobId' = any(${ids})
    union
    select a->>'blobId' from mail.templates t, jsonb_array_elements(t.attachments) a
    where t.organization_id = ${organizationId} and a->>'blobId' = any(${ids})
    union
    select blob_id from mail.avatar_addresses
    where organization_id = ${organizationId} and blob_id = any(${ids})`);
  return new Set(rowsOf<{ blobId: Id<'blb'> }>(result).map((row) => row.blobId));
}

/**
 * Of `blobIds`, the ones the caller may read through their own rows: attachments of their drafts,
 * of their signatures and of their templates (`ServerModule.blobReadable`).
 */
export async function mailBlobReadable(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  blobIds: readonly Id<'blb'>[],
): Promise<ReadonlySet<Id<'blb'>>> {
  if (blobIds.length === 0) return new Set();
  const ids = sql`array[${sql.join(
    blobIds.map((id) => sql`${id}`),
    sql`, `,
  )}]::text[]`;
  const result = await db.execute(sql`
    select da.blob_id as "blobId" from mail.draft_attachments da
      join mail.drafts d on d.id = da.draft_id and d.organization_id = da.organization_id
    where da.organization_id = ${ctx.organizationId} and d.user_id = ${ctx.userId}
      and da.blob_id = any(${ids})
    union
    select a->>'blobId' from mail.signatures s, jsonb_array_elements(s.attachments) a
    where s.organization_id = ${ctx.organizationId} and s.user_id = ${ctx.userId}
      and a->>'blobId' = any(${ids})
    union
    select a->>'blobId' from mail.templates t, jsonb_array_elements(t.attachments) a
    where t.organization_id = ${ctx.organizationId} and t.user_id = ${ctx.userId}
      and a->>'blobId' = any(${ids})`);
  return new Set(rowsOf<{ blobId: Id<'blb'> }>(result).map((row) => row.blobId));
}
