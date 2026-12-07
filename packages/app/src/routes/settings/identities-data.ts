// SPDX-License-Identifier: AGPL-3.0-only

import type { ApiClient } from '@cophrase/client';
// Data for the identity settings screens (Identities, Signatures, Templates): synced
// collections of `send_as_alias` (per mailbox), `signature` (the user's) and `template` (the
// user's private ones and the organization's shared ones), commands that report rejections as
// errors, and chunked image uploads for signatures. The composer's client store (packages/client
// compose) can take these collections over once it exists.
import { createSyncedCollection, mailboxScopes, userScopes } from '@cophrase/client';
import {
  CompleteUploadResponse,
  CreateUploadResponse,
  SendAsAlias,
  Signature,
  Template,
  UploadPartResponse,
  type Scope,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import { useLiveQuery } from '@tanstack/react-db';
import {
  rootSettingsScope,
  scopedStore,
  settingsApi,
  useSettingsScope,
  type SettingsScope,
} from '../../workspace/scope.tsx';
import { refusalError } from '../../errors.ts';

function createCollections(api: ApiClient) {
  const session = () => api.session.get();
  const aliases = createSyncedCollection<SendAsAlias, Id<'sas'>>({
    id: 'settings-send-as-alias',
    api,
    entity: 'send_as_alias',
    scopes: async () => mailboxScopes(await session()),
    parse: (data) => SendAsAlias.parse(data),
    getKey: (row) => row.id,
    resyncOnUnknownScope: 'mailbox',
    gcTime: 0,
  });
  const signatures = createSyncedCollection<Signature, Id<'sig'>>({
    id: 'settings-signature',
    api,
    entity: 'signature',
    scopes: async () => userScopes(await session()),
    parse: (data) => Signature.parse(data),
    getKey: (row) => row.id,
    gcTime: 0,
  });
  const templates = createSyncedCollection<Template, Id<'tpl'>>({
    id: 'settings-template',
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
    gcTime: 0,
  });
  void aliases.preload();
  void signatures.preload();
  void templates.preload();
  return { aliases, signatures, templates };
}

/** One set per settings scope (a workspace's settings pages read their own). */
const collectionsIn = scopedStore(createCollections);

export function identityCollections(scope: SettingsScope = rootSettingsScope()) {
  return collectionsIn(scope);
}

export function useAliases(): { aliases: SendAsAlias[]; ready: boolean } {
  const { aliases } = identityCollections(useSettingsScope());
  const { data, isReady } = useLiveQuery({ query: (q) => q.from({ alias: aliases }) });
  return { aliases: data, ready: isReady };
}

export function useSignatures(): { signatures: Signature[]; ready: boolean } {
  const { signatures } = identityCollections(useSettingsScope());
  const { data, isReady } = useLiveQuery({ query: (q) => q.from({ signature: signatures }) });
  return { signatures: data, ready: isReady };
}

export function useTemplates(): { templates: Template[]; ready: boolean } {
  const { templates } = identityCollections(useSettingsScope());
  const { data, isReady } = useLiveQuery({ query: (q) => q.from({ template: templates }) });
  return { templates: data, ready: isReady };
}

/** Sends a command; a rejection becomes an `Error` with the server's message. */
export async function runCommand<T = unknown>(type: string, payload: object): Promise<T> {
  const response = await settingsApi().commands.send({ type, payload });
  if (response.status === 'rejected') throw refusalError(response.error);
  return response.result as T;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Uploads a file in parts (`POST /v1/uploads`, parts, complete); resolves with the blob. */
export async function uploadFile(file: File): Promise<CompleteUploadResponse> {
  const api = settingsApi();
  const bytes = new Uint8Array(await file.arrayBuffer());
  const id = newId('upl');
  const created = await api.request(CreateUploadResponse, 'POST', '/v1/uploads', {
    id,
    filename: file.name || 'image',
    mimeType: file.type || 'application/octet-stream',
    size: bytes.byteLength,
    sha256: await sha256Hex(bytes),
  });
  for (let part = 0; part < created.parts; part += 1) {
    const start = part * created.partSize;
    await api.request(
      UploadPartResponse,
      'PUT',
      `/v1/uploads/${id}/parts/${part}`,
      bytes.subarray(start, start + created.partSize),
    );
  }
  return api.request(CompleteUploadResponse, 'POST', `/v1/uploads/${id}/complete`);
}
