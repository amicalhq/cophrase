// SPDX-License-Identifier: AGPL-3.0-only

// Account features the provider holds, read on demand:
//   GET /v1/mail/mailboxes/:id/auto-reply              → AutoReplyResponse
//   GET /v1/mail/mailboxes/:id/contacts/lookup?address= → ContactLookupResponse
// Nothing is stored: each read asks the provider. Owner only (mailbox.ts).
import {
  ContactLookupQuery,
  type AutoReplyResponse,
  type ContactLookupResponse,
} from '@cophrase/contracts';
import { isId } from '@cophrase/ids';
import { badRequestFromZod, ServerError, type ModuleApi } from '@cophrase/server';
import type { ComposeDeps } from '../compose.ts';
import { refuseFeature } from './errors.ts';
import { withAccountAdapter } from './mailbox.ts';

function mailboxParam(params: unknown) {
  const { id } = params as { id?: string };
  if (!isId(id, 'mbx')) throw new ServerError('not_found', 'Mailbox not found');
  return id;
}

export function registerAccountRoutes(api: ModuleApi, deps: ComposeDeps): void {
  api.fastify.get(
    '/v1/mail/mailboxes/:id/auto-reply',
    { config: { apiScope: 'settings', summary: 'Automatic replies of an account' } },
    async (request): Promise<AutoReplyResponse> => {
      const ctx = api.context(request);
      const mailboxId = mailboxParam(request.params);
      return withAccountAdapter(deps, api.db, ctx, mailboxId, 'autoReplies', async (adapter) => {
        if (!adapter.getAutoReply || !adapter.autoReplySupport) {
          refuseFeature('unavailable', 'This account has no automatic replies');
        }
        return { autoReply: await adapter.getAutoReply(), supports: adapter.autoReplySupport };
      });
    },
  );

  api.fastify.get(
    '/v1/mail/mailboxes/:id/contacts/lookup',
    { config: { apiScope: 'read', summary: 'The provider contact for an address' } },
    async (request): Promise<ContactLookupResponse> => {
      const ctx = api.context(request);
      const mailboxId = mailboxParam(request.params);
      const parsed = ContactLookupQuery.safeParse(request.query);
      if (!parsed.success) throw badRequestFromZod(parsed.error, 'Invalid contact lookup');
      return withAccountAdapter(deps, api.db, ctx, mailboxId, 'contactsWrite', async (adapter) => {
        if (!adapter.findContact) refuseFeature('unavailable', 'This account has no contacts');
        return { contact: await adapter.findContact(parsed.data.address) };
      });
    },
  );
}
