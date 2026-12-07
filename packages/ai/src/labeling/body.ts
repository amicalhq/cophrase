// SPDX-License-Identifier: AGPL-3.0-only

// Reading a body the pipeline needs and the server does not have: from the provider through the
// mail sync's `fetchBody`, stored the way opening the message stores it. A failed fetch is an
// answer for this attempt, not an error of the event: the loader remembers it, so one attempt
// costs one provider call per message however many conditions read the body.
import { trustedScope } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { upsertBodies } from '@cophrase/mail';
import type { AiDeps } from '../contribution.ts';
import type { BodyLoader } from './filters.ts';

export function bodyLoader(deps: AiDeps, signal?: AbortSignal): BodyLoader {
  const unavailable = new Set<Id<'msg'>>();
  return async ({ row }) => {
    const { fetchBody } = deps.options;
    if (!fetchBody || unavailable.has(row.id)) return null;
    let fetched: Awaited<ReturnType<typeof fetchBody>> = null;
    try {
      fetched = await fetchBody({
        mailboxId: row.mailboxId,
        organizationId: row.organizationId,
        messageId: row.id,
        providerMessageId: row.providerMessageId,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
    }
    if (!fetched) {
      unavailable.add(row.id);
      return null;
    }
    const { html, text } = fetched;
    await deps
      .database()
      .transaction((tx) =>
        upsertBodies(tx, { id: row.mailboxId, organizationId: trustedScope(row.organizationId) }, [
          { providerMessageId: row.providerMessageId, html, text },
        ]),
      );
    return { html, text };
  };
}
