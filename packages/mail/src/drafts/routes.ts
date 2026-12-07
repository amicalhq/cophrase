// SPDX-License-Identifier: AGPL-3.0-only

// `GET /v1/mail/drafts/:id`: a draft with its body (`DraftDetail`). The caller's own drafts, and
// other people's reply drafts they may read: on a delegated mailbox they read, or on a thread
// granted to them (the same drafts the draft entity serves them). A draft adopted from the
// provider (or replaced by an edit made elsewhere) loads its body and attachments here first ("body on open"); when the
// provider cannot be reached the route fails rather than serve an empty body that a save would
// push back.
import type { DraftDetail } from '@cophrase/contracts';
import { organizationScope, type Executor } from '@cophrase/db';
import { isId, type Id } from '@cophrase/ids';
import { ServerError, type ModuleApi, type RequestContext } from '@cophrase/server';
import { eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { accessibleThreads, hasMailboxRight } from '../access.ts';
import type { ComposeDeps } from '../compose.ts';
import { ownDraft } from '../quote/load.ts';
import { loadProviderContent } from './content.ts';
import { draftChange, type DraftRow } from './rows.ts';
import { drafts, threads } from '../schema.ts';
import { delegatedMailboxIds } from '../access-hooks.ts';

/** Someone else's live reply draft the caller may read, or null. */
async function othersReadableDraft(
  db: Executor,
  ctx: Pick<RequestContext, 'userId' | 'organizationId' | 'role'>,
  id: Id<'drf'>,
): Promise<DraftRow | null> {
  const [row] = await db
    .select()
    .from(drafts)
    .where(
      organizationScope(ctx.organizationId).where(
        drafts,
        eq(drafts.id, id),
        isNull(drafts.discardedAt),
        isNotNull(drafts.parentProviderThreadId),
        // Replies only: a forward or new mail from a thread stays its author's.
        inArray(drafts.kind, ['reply', 'reply_all']),
      ),
    );
  if (!row) return null;
  const delegated = await delegatedMailboxIds(db, ctx.organizationId, [row.mailboxId]);
  if (delegated.has(row.mailboxId)) {
    return (await hasMailboxRight(ctx, db, row.mailboxId, 'read')) ? row : null;
  }
  const [thread] = await db
    .select({ id: threads.id })
    .from(threads)
    .where(
      organizationScope(ctx.organizationId).where(
        threads,
        eq(threads.mailboxId, row.mailboxId),
        eq(threads.providerThreadId, row.parentProviderThreadId!),
      ),
    );
  if (!thread) return null;
  const granted = await accessibleThreads(ctx, db, 'read');
  return granted.some((grant) => grant.threadId === thread.id) ? row : null;
}

export function registerDraftRoutes(api: ModuleApi, deps: ComposeDeps): void {
  const { fastify, db } = api;

  fastify.get(
    '/v1/mail/drafts/:id',
    { config: { apiScope: 'read', summary: 'A draft' } },
    async (request): Promise<DraftDetail> => {
      const ctx = api.context(request);
      const { id } = request.params as { id?: string };
      if (!isId(id, 'drf')) throw new ServerError('not_found', 'Draft not found');
      const own = await ownDraft(db, ctx, id);
      const found = own ?? (await othersReadableDraft(db, ctx, id));
      if (!found) throw new ServerError('not_found', 'Draft not found');
      // Someone else's draft is shown as stored: drafts others may read never live at the
      // provider.
      const row = own ? await loadProviderContent(db, deps.options, found) : found;
      const { data } = await draftChange(db, row);
      return {
        draft: data,
        body: {
          doc: (row.bodyDoc as Record<string, unknown> | null) ?? null,
          html: row.bodyHtml,
          text: row.bodyText,
        },
      };
    },
  );
}
