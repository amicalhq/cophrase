// SPDX-License-Identifier: AGPL-3.0-only

import {
  Label,
  MAIL_COMMANDS,
  MAIL_ENTITIES,
  Mailbox,
  MailboxPreference,
  ThreadState,
  View,
  type Scope,
  type SessionResponse,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { ApiClient } from '../api.ts';
import {
  createSyncedCollection,
  type SyncedCollection,
  type SyncedCollectionConfig,
} from '../sync/synced-collection.ts';

export type MailboxCollection = SyncedCollection<Mailbox, Id<'mbx'>>;
export type MailboxPreferenceCollection = SyncedCollection<MailboxPreference, Id<'mbx'>>;
export type LabelCollection = SyncedCollection<Label, Id<'lbl'>>;
export type ViewCollection = SyncedCollection<View, Id<'vw'>>;
export type ThreadStateCollection = SyncedCollection<ThreadState, Id<'thr'>>;

type Overrides<T extends object, K extends string> = Partial<SyncedCollectionConfig<T, K>>;

/** Mailbox entities (and their labels and threads) use one `mailbox` scope per mailbox. */
export function mailboxScopes(session: Pick<SessionResponse, 'scopes'>): Scope[] {
  return session.scopes.filter((scope) => scope.type === 'mailbox');
}

/** Mailbox preferences are per user. */
export function userScopes(session: Pick<SessionResponse, 'scopes' | 'user'>): Scope[] {
  return session.scopes.filter((scope) => scope.type === 'user' && scope.id === session.user.id);
}

/**
 * Linked mailboxes. Scopes are a function so a re-snapshot picks up mailboxes linked since
 * (`resyncOnUnknownScope` triggers one when the feed mentions a new mailbox scope).
 */
export function createMailboxCollection(
  api: ApiClient,
  scopes: () => Promise<readonly Scope[]>,
  overrides: Overrides<Mailbox, Id<'mbx'>> = {},
): MailboxCollection {
  return createSyncedCollection<Mailbox, Id<'mbx'>>({
    id: MAIL_ENTITIES.mailbox,
    api,
    entity: MAIL_ENTITIES.mailbox,
    scopes,
    parse: (data) => Mailbox.parse(data),
    getKey: (mailbox) => mailbox.id,
    resyncOnUnknownScope: 'mailbox',
    ...overrides,
  });
}

export function createLabelCollection(
  api: ApiClient,
  scopes: () => Promise<readonly Scope[]>,
  overrides: Overrides<Label, Id<'lbl'>> = {},
): LabelCollection {
  return createSyncedCollection<Label, Id<'lbl'>>({
    id: MAIL_ENTITIES.label,
    api,
    entity: MAIL_ENTITIES.label,
    scopes,
    parse: (data) => Label.parse(data),
    getKey: (label) => label.id,
    resyncOnUnknownScope: 'mailbox',
    ...overrides,
  });
}

/** Preferences (name, color, order, unified inbox); edits are optimistic commands. */
export function createMailboxPreferenceCollection(
  api: ApiClient,
  scopes: () => Promise<readonly Scope[]>,
  overrides: Overrides<MailboxPreference, Id<'mbx'>> = {},
): MailboxPreferenceCollection {
  return createSyncedCollection<MailboxPreference, Id<'mbx'>>({
    id: MAIL_ENTITIES.mailboxPreference,
    api,
    entity: MAIL_ENTITIES.mailboxPreference,
    scopes,
    parse: (data) => MailboxPreference.parse(data),
    getKey: (preference) => preference.mailboxId,
    commands: {
      update: (row, _original, changes) => ({
        type: MAIL_COMMANDS.updatePreference,
        payload: {
          mailboxId: row.mailboxId,
          ...('displayName' in changes ? { displayName: row.displayName } : {}),
          ...('color' in changes ? { color: row.color } : {}),
          ...('sortOrder' in changes ? { sortOrder: row.sortOrder } : {}),
          ...('includeInUnified' in changes ? { includeInUnified: row.includeInUnified } : {}),
        },
      }),
    },
    ...overrides,
  });
}

/**
 * The user's views, built-in presets included. Inserts, edits and deletes are commands; a
 * preset's query never changes, and presets cannot be deleted (the server rejects both).
 */
export function createViewCollection(
  api: ApiClient,
  scopes: () => Promise<readonly Scope[]>,
  overrides: Overrides<View, Id<'vw'>> = {},
): ViewCollection {
  return createSyncedCollection<View, Id<'vw'>>({
    id: MAIL_ENTITIES.view,
    api,
    entity: MAIL_ENTITIES.view,
    scopes,
    parse: (data) => View.parse(data),
    getKey: (view) => view.id,
    commands: {
      insert: (row) => ({
        type: MAIL_COMMANDS.createView,
        payload: {
          id: row.id,
          name: row.name,
          icon: row.icon,
          color: row.color,
          query: row.query,
          groupBy: row.groupBy,
          position: row.position,
        },
      }),
      update: (row, _original, changes) => ({
        type: MAIL_COMMANDS.updateView,
        payload: {
          id: row.id,
          ...('name' in changes ? { name: row.name } : {}),
          ...('icon' in changes ? { icon: row.icon } : {}),
          ...('color' in changes ? { color: row.color } : {}),
          ...('query' in changes && row.presetKey === null ? { query: row.query } : {}),
          ...('groupBy' in changes ? { groupBy: row.groupBy } : {}),
          ...('hidden' in changes ? { hidden: row.hidden } : {}),
          ...('position' in changes ? { position: row.position } : {}),
        },
      }),
      delete: (original) => ({ type: MAIL_COMMANDS.deleteView, payload: { id: original.id } }),
    },
    ...overrides,
  });
}

/** Per-thread app state (snooze, done, screening, check-in hold); read-only here. */
export function createThreadStateCollection(
  api: ApiClient,
  scopes: () => Promise<readonly Scope[]>,
  overrides: Overrides<ThreadState, Id<'thr'>> = {},
): ThreadStateCollection {
  return createSyncedCollection<ThreadState, Id<'thr'>>({
    id: MAIL_ENTITIES.threadState,
    api,
    entity: MAIL_ENTITIES.threadState,
    scopes,
    parse: (data) => ThreadState.parse(data),
    getKey: (state) => state.threadId,
    ...overrides,
  });
}
