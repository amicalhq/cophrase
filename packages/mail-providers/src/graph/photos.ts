// SPDX-License-Identifier: AGPL-3.0-only

// Contact photos for Microsoft accounts through Graph.
//
// Checked against the Microsoft Graph v1.0 reference (2026-11-11):
// - `contact: delta` is documented per folder only (`/me/contactFolders/{id}/contacts/delta`;
//   `/me/contacts/delta` is undocumented). The default Contacts folder is addressed by its
//   well-known name `contacts`. Pages follow `@odata.nextLink` until `@odata.deltaLink`;
//   removed contacts come as `{ id, "@removed" }`; `Prefer: odata.maxpagesize` sizes pages; an
//   unusable delta token answers 410 or a sync-state error code (`cursor_expired`). Contacts in
//   other contact folders are not indexed. Scope `Contacts.Read` (work, school and personal).
// - Contact photos: `GET /me/contacts/{id}/photo` (metadata with `@odata.mediaEtag`) and
//   `/photo/$value`; sized `/photos/{size}` is documented for users and groups, not contacts, so a
//   contact photo comes at the size stored. No photo answers 404 (or 1x1 with an empty etag).
// - Users: `/users/{id}/photos/96x96/$value` (sizes 48..648 on Microsoft 365; a smaller stored
//   photo comes back when 96x96 is missing); readable with `User.ReadBasic.All`. Personal
//   accounts have no directory: `/organization` is refused or empty and the directory is skipped.
//   `User.ReadBasic.All` exposes `id`, `mail`, `userPrincipalName` (not `proxyAddresses`), so
//   users are matched by `mail` within the tenant's verified domains (`/organization`
//   `verifiedDomains`, readable with `User.Read`); guests and other tenants are left out.
// - Own photo: `/me/photo` metadata, `/me/photos/96x96/$value` (falls back to `/me/photo/$value`).
// - JSON `$batch` takes 20 requests; throttling is 429 with `Retry-After` (per sub-request too).
//   The photo client does not retry inside a call: `rate_limited` carries `retryAfterMs`.
// Graph does not say whether a contact's photo change shows in contact delta (the item changes,
// so it is expected to); the directory has no delta here and is listed again weekly.
import {
  ProviderError,
  type ContactPhotoBytes,
  type ContactPhotoEntry,
  type ContactPhotoPage,
  type ContactPhotoRef,
} from '../adapter.ts';
import { contactSources, type GrantedScopes } from '../scopes.ts';
import { PHOTO_SIZE_PX, decodeCursor, encodeCursor, photoAddresses, readPhoto } from '../photos.ts';
import type { GraphClient } from './client.ts';

/** Contacts and users per page (each costs one photo metadata request, in batches of 20). */
const PAGE_SIZE = 100;
/** Users read per directory listing; a larger tenant is cut off there. */
const DIRECTORY_MAX_USERS = 5000;
/** How long a directory listing stays current before a changes listing reads it again. */
export const GRAPH_DIRECTORY_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;

const CONTACTS_DELTA = '/me/contactFolders/contacts/contacts/delta';

type Phase = 'contact' | 'directory';

interface SyncState {
  v: 1;
  kind: 'sync';
  /** The contacts delta link; absent when contacts were not listed. */
  contacts?: string;
  /** When the directory was last listed in full (ms); null: never, or cut off. */
  directoryAt: number | null;
  /** The account has no directory (personal account or no tenant domains). */
  noDirectory?: boolean;
}

interface PageState {
  v: 1;
  kind: 'page';
  mode: 'full' | 'changes';
  phase: Phase;
  /** The next Graph link of this phase, or null to start it. */
  link: string | null;
  /** Directory: the tenant's verified domains (lowercased) and users scanned so far. */
  domains?: string[];
  scanned?: number;
  sync: SyncState;
}

const isState = (value: unknown): value is SyncState | PageState => {
  const state = value as { v?: unknown; kind?: unknown; phase?: unknown; sync?: unknown } | null;
  if (!state || state.v !== 1) return false;
  if (state.kind === 'sync') return true;
  return (
    state.kind === 'page' &&
    (state.phase === 'contact' || state.phase === 'directory') &&
    typeof state.sync === 'object' &&
    state.sync !== null
  );
};

interface GraphPage<T> {
  value?: T[];
  '@odata.nextLink'?: string;
  '@odata.deltaLink'?: string;
}

interface GraphContact {
  id: string;
  '@removed'?: unknown;
  emailAddresses?: Array<{ address?: string | null }>;
}

interface GraphUser {
  id: string;
  mail?: string | null;
}

interface PhotoMetadata {
  '@odata.mediaEtag'?: string;
  width?: number;
  height?: number;
}

/** A real photo's version (its media etag), or null for none or a 1x1 placeholder. */
function photoVersion(metadata: PhotoMetadata | null | undefined): string | null {
  const etag = metadata?.['@odata.mediaEtag'];
  if (!etag) return null;
  if (metadata?.width === 1 && metadata.height === 1) return null;
  return etag;
}

export interface GraphPhotosOptions {
  /** A client that does not retry throttles inside a call. */
  client: GraphClient;
  scopes: GrantedScopes;
  pageSize?: number;
  directoryMaxUsers?: number;
  now?: () => number;
}

export function createGraphPhotos(options: GraphPhotosOptions) {
  const { client } = options;
  const pageSize = Math.max(1, Math.min(999, options.pageSize ?? PAGE_SIZE));
  const directoryMaxUsers = Math.max(1, options.directoryMaxUsers ?? DIRECTORY_MAX_USERS);
  const now = options.now ?? Date.now;
  const sources = contactSources('microsoft', options.scopes);

  /** Photo metadata for many paths: path → version (null: no photo). Other failures throw. */
  async function versions(paths: string[]): Promise<Array<string | null>> {
    if (paths.length === 0) return [];
    const results = await client.batchGet<PhotoMetadata>(paths);
    return results.map((result) => {
      if (result.status === 404) return null;
      if (result.status >= 200 && result.status < 300) return photoVersion(result.body);
      throw new ProviderError('provider', `Graph photo metadata failed (${result.status})`);
    });
  }

  /** Whether `phase` runs in this listing. */
  function runs(phase: Phase, mode: PageState['mode'], sync: SyncState): boolean {
    if (phase === 'contact') return sources.contacts;
    if (!sources.directory || sync.noDirectory) return false;
    if (mode === 'full') return true;
    return sync.directoryAt === null || now() - sync.directoryAt >= GRAPH_DIRECTORY_REFRESH_MS;
  }

  function after(state: PageState, entries: ContactPhotoEntry[]): ContactPhotoPage {
    if (state.phase === 'contact' && runs('directory', state.mode, state.sync)) {
      const next: PageState = {
        v: 1,
        kind: 'page',
        mode: state.mode,
        phase: 'directory',
        link: null,
        sync: state.sync,
      };
      return { entries, nextCursor: encodeCursor(next), syncCursor: null };
    }
    return { entries, nextCursor: null, syncCursor: encodeCursor(state.sync) };
  }

  async function contactsPage(state: PageState): Promise<ContactPhotoPage> {
    // A changes listing reads the delta link (a full listing, or one without a link, reads all).
    const incremental = state.mode === 'changes' && state.sync.contacts !== undefined;
    const link =
      state.link ??
      (incremental ? state.sync.contacts! : `${CONTACTS_DELTA}?$select=id,emailAddresses`);
    const page = await client.json<GraphPage<GraphContact>>(link, [
      `odata.maxpagesize=${pageSize}`,
    ]);
    const live: Array<{ contact: GraphContact; addresses: string[] }> = [];
    const entries: ContactPhotoEntry[] = [];
    for (const contact of page.value ?? []) {
      if (!contact.id) continue;
      const id = `contact:${contact.id}`;
      if (contact['@removed'] !== undefined) {
        if (incremental) entries.push({ id, addresses: [], photo: null, source: 'contact' });
        continue;
      }
      const addresses = photoAddresses((contact.emailAddresses ?? []).map((e) => e.address));
      if (addresses.length === 0) {
        if (incremental) entries.push({ id, addresses, photo: null, source: 'contact' });
        continue;
      }
      live.push({ contact, addresses });
    }
    const found = await versions(
      live.map(({ contact }) => `/me/contacts/${encodeURIComponent(contact.id)}/photo`),
    );
    live.forEach(({ contact, addresses }, i) => {
      const version = found[i] ?? null;
      const id = `contact:${contact.id}`;
      if (version) {
        entries.push({ id, addresses, photo: { ref: id, version }, source: 'contact' });
      } else if (incremental) {
        entries.push({ id, addresses, photo: null, source: 'contact' });
      }
    });
    const nextLink = page['@odata.nextLink'];
    if (nextLink) {
      return {
        entries,
        nextCursor: encodeCursor({ ...state, link: nextLink } satisfies PageState),
        syncCursor: null,
      };
    }
    const deltaLink = page['@odata.deltaLink'];
    const sync: SyncState = { ...state.sync };
    if (deltaLink) sync.contacts = deltaLink;
    else delete sync.contacts;
    return after({ ...state, sync }, entries);
  }

  async function tenantDomains(): Promise<string[] | null> {
    try {
      const organization = await client.json<{
        value?: Array<{ verifiedDomains?: Array<{ name?: string }> }>;
      }>('/organization?$select=verifiedDomains');
      const domains = (organization.value ?? []).flatMap((org) =>
        (org.verifiedDomains ?? []).map((d) => d.name?.trim().toLowerCase() ?? ''),
      );
      const list = domains.filter((d) => d.length > 0);
      return list.length > 0 ? list : null;
    } catch (error) {
      if (
        error instanceof ProviderError &&
        (error.code === 'not_found' || error.code === 'provider')
      ) {
        // A personal account (no organization) or a tenant that refuses: no directory.
        return null;
      }
      throw error;
    }
  }

  async function directoryPage(state: PageState): Promise<ContactPhotoPage> {
    let domains = state.domains;
    if (!domains) {
      const found = await tenantDomains();
      if (!found) {
        return after(
          { ...state, sync: { ...state.sync, noDirectory: true, directoryAt: null } },
          [],
        );
      }
      domains = found;
    }
    const link = state.link ?? `/users?$select=id,mail&$top=${pageSize}`;
    const page = await client.json<GraphPage<GraphUser>>(link);
    const users = (page.value ?? [])
      .map((user) => ({ user, addresses: photoAddresses([user.mail]) }))
      .filter(({ user, addresses }) => {
        const domain = addresses[0]?.split('@')[1];
        return user.id && domain !== undefined && domains.includes(domain);
      });
    const found = await versions(
      users.map(({ user }) => `/users/${encodeURIComponent(user.id)}/photo`),
    );
    const entries: ContactPhotoEntry[] = [];
    users.forEach(({ user, addresses }, i) => {
      const version = found[i] ?? null;
      if (!version) return;
      entries.push({
        id: `directory:${user.id}`,
        addresses,
        photo: { ref: `user:${user.id}`, version },
        source: 'directory',
      });
    });
    const scanned = (state.scanned ?? 0) + (page.value?.length ?? 0);
    const nextLink = page['@odata.nextLink'];
    if (nextLink && scanned < directoryMaxUsers) {
      return {
        entries,
        nextCursor: encodeCursor({
          ...state,
          link: nextLink,
          domains,
          scanned,
        } satisfies PageState),
        syncCursor: null,
      };
    }
    // Cut off: not current, so the next changes listing reads the directory again.
    const directoryAt = nextLink ? null : now();
    return after({ ...state, sync: { ...state.sync, directoryAt } }, entries);
  }

  async function listContactPhotos(cursor: string | null): Promise<ContactPhotoPage> {
    const decoded = cursor === null ? null : decodeCursor(cursor, isState);
    let state: PageState;
    if (decoded === null || decoded.kind === 'sync') {
      const mode = decoded ? 'changes' : 'full';
      const sync: SyncState = decoded ? { ...decoded } : { v: 1, kind: 'sync', directoryAt: null };
      const phase: Phase | null = runs('contact', mode, sync)
        ? 'contact'
        : runs('directory', mode, sync)
          ? 'directory'
          : null;
      if (!phase) return { entries: [], nextCursor: null, syncCursor: encodeCursor(sync) };
      state = { v: 1, kind: 'page', mode, phase, link: null, sync };
    } else {
      state = decoded;
    }
    return state.phase === 'contact' ? contactsPage(state) : directoryPage(state);
  }

  /** `$value` paths for a ref, sized first. */
  function photoPaths(ref: string): string[] | null {
    const size = `${PHOTO_SIZE_PX}x${PHOTO_SIZE_PX}`;
    if (ref === 'me') return [`/me/photos/${size}/$value`, '/me/photo/$value'];
    const [kind, ...rest] = ref.split(':');
    const id = rest.join(':');
    if (!id) return null;
    if (kind === 'contact') return [`/me/contacts/${encodeURIComponent(id)}/photo/$value`];
    if (kind === 'user') {
      const user = `/users/${encodeURIComponent(id)}`;
      return [`${user}/photos/${size}/$value`, `${user}/photo/$value`];
    }
    return null;
  }

  async function getContactPhoto(photo: ContactPhotoRef): Promise<ContactPhotoBytes | null> {
    const paths = photoPaths(photo.ref);
    if (!paths) return null;
    for (const [i, path] of paths.entries()) {
      try {
        return await readPhoto(await client.request(path));
      } catch (error) {
        const last = i === paths.length - 1;
        // A missing size (or sizes unsupported, as on personal accounts): try the stored photo.
        if (
          error instanceof ProviderError &&
          (error.code === 'not_found' || error.code === 'provider')
        ) {
          if (last) {
            if (error.code === 'not_found') return null;
            throw error;
          }
          continue;
        }
        throw error;
      }
    }
    return null;
  }

  async function getOwnPhoto(): Promise<ContactPhotoRef | null> {
    try {
      const version = photoVersion(await client.json<PhotoMetadata>('/me/photo'));
      return version ? { ref: 'me', version } : null;
    } catch (error) {
      if (error instanceof ProviderError && error.code === 'not_found') return null;
      throw error;
    }
  }

  return { listContactPhotos, getContactPhoto, getOwnPhoto };
}
