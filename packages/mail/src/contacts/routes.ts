// SPDX-License-Identifier: AGPL-3.0-only

// `GET /v1/mail/contacts/suggest?q=&limit=`: autocomplete over the caller's
// `contact_addresses` (suggest.ts).
import { ContactSuggestQuery, type ContactSuggestResponse } from '@cophrase/contracts';
import { badRequestFromZod, type ModuleApi } from '@cophrase/server';
import type { ComposeDeps } from '../compose.ts';
import { suggestContacts } from './suggest.ts';

export function registerContactRoutes(api: ModuleApi, _deps: ComposeDeps): void {
  api.fastify.get(
    '/v1/mail/contacts/suggest',
    { config: { apiScope: 'read', summary: 'Address suggestions' } },
    async (request): Promise<ContactSuggestResponse> => {
      const ctx = api.context(request);
      const parsed = ContactSuggestQuery.safeParse(request.query);
      if (!parsed.success) throw badRequestFromZod(parsed.error, 'Invalid suggestion query');
      const suggestions = await suggestContacts(
        api.db,
        { organizationId: ctx.organizationId, userId: ctx.userId },
        parsed.data,
      );
      return { suggestions };
    },
  );
}
