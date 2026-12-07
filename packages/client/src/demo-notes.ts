// SPDX-License-Identifier: AGPL-3.0-only

import { DEMO_COMMANDS, DEMO_NOTE_ENTITY, DemoNote, type Scope } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { ApiClient } from './api.ts';
import {
  createSyncedCollection,
  type SyncedCollection,
  type SyncedCollectionConfig,
} from './sync/synced-collection.ts';

export type DemoNotesCollection = SyncedCollection<DemoNote, Id<'dmn'>>;

/** The demo notes collection used by the web and desktop apps to prove the sync loop. */
export function createDemoNotesCollection(
  api: ApiClient,
  scopes: SyncedCollectionConfig<DemoNote, Id<'dmn'>>['scopes'],
  overrides: Partial<SyncedCollectionConfig<DemoNote, Id<'dmn'>>> = {},
): DemoNotesCollection {
  return createSyncedCollection<DemoNote, Id<'dmn'>>({
    id: DEMO_NOTE_ENTITY,
    api,
    entity: DEMO_NOTE_ENTITY,
    scopes,
    parse: (data) => DemoNote.parse(data),
    getKey: (note) => note.id,
    commands: {
      insert: (note) => ({ type: DEMO_COMMANDS.create, payload: { id: note.id, text: note.text } }),
      update: (note) => ({ type: DEMO_COMMANDS.update, payload: { id: note.id, text: note.text } }),
      delete: (note) => ({ type: DEMO_COMMANDS.delete, payload: { id: note.id } }),
    },
    ...overrides,
  });
}

/** Demo notes live in the organization scope. */
export function demoNoteScope(organizationId: string): Scope {
  return { type: 'organization', id: organizationId };
}
