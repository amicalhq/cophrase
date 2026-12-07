// SPDX-License-Identifier: AGPL-3.0-only

// The avatar map on the client: the synced `avatar` entity held in memory (no request per row),
// and the rule that turns an address into a picture URL under the user's privacy settings.
// Screens subscribe to the map's version and call `resolveAvatar` for the rows they render, so
// only rendered rows load images.
import {
  AVATAR_ENTITY,
  Avatar,
  AvatarsCapability,
  avatarInitialsOverride,
  pickAvatar,
  type AvatarKind,
  type CapabilitiesResponse,
  type Scope,
  type UserSettingValue,
} from '@cophrase/contracts';
import type { ApiClient } from '../api.ts';
import {
  createSyncedCollection,
  type SyncedCollection,
  type SyncedCollectionConfig,
} from '../sync/synced-collection.ts';

export type AvatarCollection = SyncedCollection<Avatar, string>;

/** The user's avatar settings (`privacy.avatars`). */
export type AvatarPrivacy = UserSettingValue<'privacy'>['avatars'];

/** The per-user avatar map (`avatar` entity, read only), keyed by address or domain. */
export function createAvatarCollection(
  api: ApiClient,
  scopes: () => Promise<readonly Scope[]>,
  overrides: Partial<SyncedCollectionConfig<Avatar, string>> = {},
): AvatarCollection {
  return createSyncedCollection<Avatar, string>({
    id: AVATAR_ENTITY,
    api,
    entity: AVATAR_ENTITY,
    scopes,
    parse: (data) => Avatar.parse(data),
    getKey: (row) => row.key,
    ...overrides,
  });
}

/** The server's `avatars` capability, or undefined (none, or turned off: monograms only). */
export function avatarsCapability(
  capabilities: Pick<CapabilitiesResponse, 'capabilities'> | undefined,
): AvatarsCapability | undefined {
  const raw = capabilities?.capabilities.avatars;
  if (!raw || raw.enabled === false) return undefined;
  const parsed = AvatarsCapability.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/** Whether any picture source is on. With all off the app makes no avatar request at all. */
export function anyAvatarSource(privacy: AvatarPrivacy): boolean {
  return privacy.accountPhotos || privacy.gravatar || privacy.companyLogos;
}

/** Which switch shows each kind of entry. */
function kindAllowed(kind: AvatarKind, privacy: AvatarPrivacy): boolean {
  if (kind === 'person') return privacy.accountPhotos;
  if (kind === 'public') return privacy.gravatar;
  return privacy.companyLogos;
}

/** The route of a per-user image (`person` entries). */
export function personAvatarPath(image: string): string {
  return `/v1/mail/avatars/image/${encodeURIComponent(image)}`;
}

/**
 * A public image's URL: the capability's base plus the sha256. A base that is a server path
 * (`/v1/public/avatars/i/`) loads like a blob (`cophrase://` on desktop); an absolute base
 * (a CDN in front of the image store) is used as is.
 */
export function publicAvatarUrl(
  base: string,
  sha256: string,
  blobUrl: (path: string) => string,
): string {
  return base.startsWith('/') ? blobUrl(`${base}${sha256}`) : `${base}${sha256}`;
}

/** A picture for `SenderAvatar` (`@cophrase/ui`), or null for the monogram. */
export type ResolvedAvatar = { kind: 'photo' | 'logo'; src: string } | null;

export interface ResolveAvatarInput {
  address: string | null | undefined;
  /**
   * A brand logo may show: the message's From authenticated and it is not Spam. Surfaces with
   * no message (attendees, palette, composer) pass false.
   */
  brandAllowed: boolean;
  privacy: AvatarPrivacy;
  /** Map lookup by key. */
  lookup: (key: string) => Avatar | undefined;
  /** The server's capability; without it every sender is a monogram. */
  capability: AvatarsCapability | undefined;
  /** Server path → loadable URL (the transport's `blobUrl`). */
  blobUrl: (path: string) => string;
}

/**
 * The picture for an address: `pickAvatar` over the map with switched-off kinds hidden and the
 * user's "Use initials" overrides applied. Reads only the in-memory map.
 */
export function resolveAvatar(input: ResolveAvatarInput): ResolvedAvatar {
  const { address, privacy, capability } = input;
  if (!address || !capability || !anyAvatarSource(privacy)) return null;
  const picked = pickAvatar({
    address,
    lookup: (key) => {
      const entry = input.lookup(key);
      return entry && kindAllowed(entry.kind, privacy) ? entry : undefined;
    },
    brandAllowed: input.brandAllowed && privacy.companyLogos,
    initialsOnly: avatarInitialsOverride(address, privacy.initials),
  });
  switch (picked.kind) {
    case 'monogram':
      return null;
    case 'person':
      return { kind: 'photo', src: input.blobUrl(personAvatarPath(picked.image)) };
    case 'public':
      return {
        kind: 'photo',
        src: publicAvatarUrl(capability.publicImageBase, picked.image, input.blobUrl),
      };
    case 'brand':
      return {
        kind: 'logo',
        src: publicAvatarUrl(capability.publicImageBase, picked.image, input.blobUrl),
      };
  }
}

/**
 * The map in memory, with a version that changes whenever an entry does (for
 * `useSyncExternalStore`). The collection starts syncing only when `start` is called, after the
 * app's first paint and only while some picture source is on.
 */
export interface AvatarMap {
  get: (key: string) => Avatar | undefined;
  /** Bumped on every change. */
  version: () => number;
  subscribe: (listener: () => void) => () => void;
  /** Start syncing (idempotent). */
  start: () => void;
  started: () => boolean;
  /** Started and the first snapshot is in: a missing key means no entry. */
  ready: () => boolean;
}

export function createAvatarMap(collection: AvatarCollection): AvatarMap {
  let version = 0;
  let running = false;
  const listeners = new Set<() => void>();
  const notify = () => {
    version += 1;
    for (const listener of listeners) listener();
  };
  return {
    get: (key) => (running ? collection.state.get(key.trim().toLowerCase()) : undefined),
    version: () => version,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start: () => {
      if (running) return;
      running = true;
      // Changes arrive in batches: one notification per batch, not per entry.
      collection.subscribeChanges(notify);
      void collection.preload().then(notify);
    },
    started: () => running,
    ready: () => running && collection.utils.status.get().ready,
  };
}

/**
 * The on-demand avatar (`GET /v1/mail/avatars/:email`), for a committed composer recipient the
 * map doesn't have: asked once per address per session, never again after a miss.
 */
export function createOnDemandAvatars() {
  const missed = new Set<string>();
  return {
    path(address: string): string | null {
      const key = address.trim().toLowerCase();
      if (!key.includes('@') || missed.has(key)) return null;
      return `/v1/mail/avatars/${encodeURIComponent(key)}`;
    },
    miss(address: string) {
      missed.add(address.trim().toLowerCase());
    },
  };
}
