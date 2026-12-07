// SPDX-License-Identifier: AGPL-3.0-only

// Synced collections for composing: the user's drafts (metadata rows; bodies come from the
// draft route), send-as aliases per mailbox, signatures and templates (private and shared).
import {
  ContactSuggestResponse,
  SendAsAlias,
  Signature,
  Template,
  type ContactSuggestion,
  type Scope,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { ApiClient } from '../api.ts';
import { mailboxScopes, userScopes } from '../mail/collections.ts';
import { createSyncedCollection, type SyncedCollection } from '../sync/synced-collection.ts';
import { DraftRow } from './draft-session.ts';

export type DraftCollection = SyncedCollection<DraftRow, Id<'drf'>>;

export function createDraftCollection(api: ApiClient, id = 'draft'): DraftCollection {
  return createSyncedCollection<DraftRow, Id<'drf'>>({
    id,
    api,
    entity: 'draft',
    scopes: async () => userScopes(await api.session.get()),
    parse: (data) => DraftRow.parse(data),
    getKey: (row) => row.id,
  });
}

export interface IdentityCollections {
  aliases: SyncedCollection<SendAsAlias, Id<'sas'>>;
  signatures: SyncedCollection<Signature, Id<'sig'>>;
  templates: SyncedCollection<Template, Id<'tpl'>>;
}

/** Aliases (every mailbox), signatures (the user's) and templates (own and shared). */
export function createIdentityCollections(api: ApiClient, prefix = 'compose'): IdentityCollections {
  const session = () => api.session.get();
  return {
    aliases: createSyncedCollection<SendAsAlias, Id<'sas'>>({
      id: `${prefix}-send-as-alias`,
      api,
      entity: 'send_as_alias',
      scopes: async () => mailboxScopes(await session()),
      parse: (data) => SendAsAlias.parse(data),
      getKey: (row) => row.id,
      resyncOnUnknownScope: 'mailbox',
    }),
    signatures: createSyncedCollection<Signature, Id<'sig'>>({
      id: `${prefix}-signature`,
      api,
      entity: 'signature',
      scopes: async () => userScopes(await session()),
      parse: (data) => Signature.parse(data),
      getKey: (row) => row.id,
    }),
    templates: createSyncedCollection<Template, Id<'tpl'>>({
      id: `${prefix}-template`,
      api,
      entity: 'template',
      scopes: async (): Promise<Scope[]> => {
        const current = await session();
        return [
          ...userScopes(current),
          ...current.scopes.filter(
            (scope) => scope.type === 'organization' && scope.id === current.organization.id,
          ),
        ];
      },
      parse: (data) => Template.parse(data),
      getKey: (row) => row.id,
    }),
  };
}

/** `GET /v1/mail/contacts/suggest`: sent-to addresses first, then received-only ones. */
export async function suggestContacts(
  api: ApiClient,
  q: string,
  limit = 8,
): Promise<ContactSuggestion[]> {
  const query = new URLSearchParams({ q, limit: String(limit) });
  const response = await api.request(
    ContactSuggestResponse,
    'GET',
    `/v1/mail/contacts/suggest?${query.toString()}`,
  );
  return response.suggestions;
}
