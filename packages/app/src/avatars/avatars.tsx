// SPDX-License-Identifier: AGPL-3.0-only

// Sender avatars in the app: the synced avatar map (loaded after first paint, in memory), the
// hooks screens use to pick a picture for an address, and the composer's on-demand fallback.
// Desktop and web share this code; image URLs go through the transport, so the desktop loads
// them through `cophrase://` and the web from the server.
import {
  anyAvatarSource,
  avatarsCapability,
  createAvatarCollection,
  createAvatarMap,
  createOnDemandAvatars,
  ownUserScopes,
  resolveAvatar,
  type AvatarMap,
  type AvatarPrivacy,
  type SystemLabels,
} from '@cophrase/client';
import {
  avatarDomainOf,
  avatarInitialsOverride,
  defaultUserSetting,
  type ThreadSummary,
} from '@cophrase/contracts';
import { SenderAvatar, type SenderAvatarImage, type SenderAvatarSize } from '@cophrase/ui';
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { serverConnection } from '../api.ts';
import { useCapabilities } from '../data.ts';
import { useUserSetting } from '../settings.ts';
import { apiFor, isMultiWorkspace, workspaceSet, type WorkspaceStores } from '../workspace/set.ts';

const DEFAULT_PRIVACY = defaultUserSetting('privacy');

let map: WorkspaceAvatarMap | undefined;

/** The avatar map, and which workspace an entry came from (several workspaces). */
export interface WorkspaceAvatarMap extends AvatarMap {
  /** The workspace whose map holds `key` (undefined with one workspace). */
  ownerOf: (key: string) => string | undefined;
}

function workspaceAvatars(stores: WorkspaceStores): AvatarMap {
  return stores.get('avatars', () =>
    createAvatarMap(
      createAvatarCollection(
        stores.api,
        async () => ownUserScopes(await stores.api.session.get()),
        {
          id: `avatar:${stores.organizationId}`,
          gcTime: 0,
        },
      ),
    ),
  );
}

/**
 * Several workspaces: every workspace's avatar map at once, the home first. Each picture loads
 * through the workspace that has it (`?workspace=` on its blob URL).
 */
function mergedAvatarMap(): WorkspaceAvatarMap {
  const set = workspaceSet();
  let running = false;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  const attached = new Map<AvatarMap, () => void>();
  const maps = () =>
    set.entries().map((entry) => ({
      organizationId: entry.organizationId,
      avatars: workspaceAvatars(entry.stores),
    }));
  const sync = () => {
    if (!running) return;
    for (const { avatars } of maps()) {
      if (attached.has(avatars)) continue;
      attached.set(avatars, avatars.subscribe(notify));
      avatars.start();
    }
    notify();
  };
  set.subscribe(sync);
  const find = (key: string) => {
    for (const entry of maps()) {
      const hit = entry.avatars.get(key);
      if (hit) return { organizationId: entry.organizationId, hit };
    }
    return undefined;
  };
  return {
    get: (key) => find(key)?.hit,
    ownerOf: (key) => find(key)?.organizationId,
    version: () => maps().reduce((n, entry) => n + entry.avatars.version(), set.version()),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start: () => {
      if (running) return;
      running = true;
      sync();
    },
    started: () => running,
    ready: () => running && maps().every((entry) => entry.avatars.ready()),
  };
}

/** The page's avatar map, created on first use; it syncs only once started. */
export function avatarMap(): WorkspaceAvatarMap {
  if (map) return map;
  if (isMultiWorkspace()) {
    map = mergedAvatarMap();
    return map;
  }
  const { api } = serverConnection();
  map = {
    ...createAvatarMap(
      createAvatarCollection(api, async () => ownUserScopes(await api.session.get()), {
        gcTime: 0,
      }),
    ),
    ownerOf: () => undefined,
  };
  return map;
}

/** A server path's loadable URL, through the workspace that has the avatar for `key`. */
function avatarBlobUrl(path: string, key: string | undefined): string {
  return apiFor(key ? avatarMap().ownerOf(key) : undefined).transport.blobUrl(path);
}

/** The user's avatar settings and the server's capability, and whether both are known. */
export function useAvatarSettings(): {
  privacy: AvatarPrivacy;
  capability: ReturnType<typeof avatarsCapability>;
  ready: boolean;
} {
  const setting = useUserSetting('privacy', DEFAULT_PRIVACY);
  const capabilities = useCapabilities();
  return {
    privacy: setting.value.avatars,
    capability: avatarsCapability(capabilities.data),
    ready: setting.ready && capabilities.isSuccess,
  };
}

/**
 * Starts the map once the settings are known, after the first paint, and only while the
 * server keeps one and some picture source is on: with every switch off nothing is requested.
 */
function useStartedMap(
  settings: ReturnType<typeof useAvatarSettings> = useAvatarSettings(),
): AvatarMap {
  const { privacy, capability, ready } = settings;
  const avatars = avatarMap();
  const wanted = ready && capability !== undefined && anyAvatarSource(privacy);
  useEffect(() => {
    if (!wanted || avatars.started()) return;
    // Effects run after paint; yield once more so the first frame never waits on the map.
    const timer = setTimeout(() => avatars.start(), 0);
    return () => clearTimeout(timer);
  }, [wanted, avatars]);
  return avatars;
}

/** Picks the picture for an address (null: the monogram); a new function when anything changes. */
export type AvatarResolver = (
  address: string | null | undefined,
  brandAllowed: boolean,
) => SenderAvatarImage | null;

/**
 * The resolver for many avatars at once (a mail list): the settings, the capability and the map
 * are read and subscribed to once here, not once per row.
 */
export function useAvatarResolver(): AvatarResolver {
  const settings = useAvatarSettings();
  const { privacy, capability } = settings;
  const avatars = useStartedMap(settings);
  const version = useSyncExternalStore(avatars.subscribe, avatars.version);
  return useMemo(
    () => {
      void version;
      return (address, brandAllowed) => {
        // The entry found decides whose client loads its picture (several workspaces).
        let found: string | undefined;
        return resolveAvatar({
          address,
          brandAllowed,
          privacy,
          capability,
          lookup: (key) => {
            const hit = avatars.get(key);
            if (hit) found = key;
            return hit;
          },
          blobUrl: (path) => avatarBlobUrl(path, found),
        });
      };
    },
    // `version` stands for the map's contents.
    [privacy, capability, avatars, version],
  );
}

/** The picture for an address (null: the monogram), from the in-memory map. */
export function useAvatarImage(
  address: string | null | undefined,
  { brandAllowed }: { brandAllowed: boolean },
): SenderAvatarImage | null {
  const resolve = useAvatarResolver();
  return useMemo(() => resolve(address, brandAllowed), [resolve, address, brandAllowed]);
}

/** The map has a company logo for the address's domain (shown or not). */
export function useHasBrand(address: string | null | undefined): boolean {
  const avatars = useStartedMap();
  useSyncExternalStore(avatars.subscribe, avatars.version);
  return address ? avatars.get(avatarDomainOf(address))?.kind === 'brand' : false;
}

/** A logo may show for a thread's last sender: it authenticated and the thread isn't Spam. */
export function threadBrandAllowed(thread: ThreadSummary, system: SystemLabels): boolean {
  return (
    thread.lastSenderAuthenticated === true &&
    !thread.labelIds.some((id) => system.systemOf(id) === 'spam')
  );
}

export interface AddressAvatarProps {
  email: string;
  name?: string | null | undefined;
  size?: SenderAvatarSize;
  /** Brand logos may show (list rows and reader headers only). Default false. */
  brandAllowed?: boolean;
  className?: string;
}

/** `SenderAvatar` with the picture from the map. */
export function AddressAvatar({
  email,
  name,
  size = 20,
  brandAllowed = false,
  className,
}: AddressAvatarProps) {
  const image = useAvatarImage(email, { brandAllowed });
  return <SenderAvatar email={email} name={name} size={size} image={image} className={className} />;
}

const onDemand = createOnDemandAvatars();

/**
 * A composer recipient's avatar. Suggestions show map pictures only; a committed chip whose
 * address the loaded map doesn't have asks the server once per session
 * (`GET /v1/mail/avatars/:email`), never for a domain logo.
 */
export function RecipientAvatar({
  email,
  name,
  place,
}: {
  email: string;
  name?: string | undefined;
  place: 'chip' | 'suggestion';
}) {
  const { privacy, capability } = useAvatarSettings();
  const avatars = useStartedMap();
  const mapped = useAvatarImage(email, { brandAllowed: false });
  const known = avatars.ready() && avatars.get(email) !== undefined;
  let image = mapped;
  if (
    !image &&
    place === 'chip' &&
    capability !== undefined &&
    avatars.ready() &&
    !known &&
    (privacy.accountPhotos || privacy.gravatar) &&
    !avatarInitialsOverride(email, privacy.initials)
  ) {
    const path = onDemand.path(email);
    if (path) image = { kind: 'photo', src: serverConnection().transport.blobUrl(path) };
  }
  return (
    <SenderAvatar
      email={email}
      name={name}
      size={16}
      image={image}
      onImageError={image && !mapped ? () => onDemand.miss(email) : undefined}
    />
  );
}
