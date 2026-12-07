// SPDX-License-Identifier: AGPL-3.0-only

// Contact photos for Google accounts through the People API.
//
// Checked against Google's People API reference (2026-11-11):
// - `people.connections.list` (`GET people/me/connections`): `personFields` required
//   (`emailAddresses,photos,metadata`), `pageSize` 1..1000, `requestSyncToken` returns
//   `nextSyncToken` on the last page only; `syncToken` lists changes, deleted people come back
//   with `metadata.deleted: true`; every page of a round must repeat the first call's params.
//   Scope `contacts` or `contacts.readonly`.
// - `otherContacts.list` (`GET otherContacts`): `readMask` required; `sources` defaults to
//   `READ_SOURCE_TYPE_CONTACT`, and `READ_SOURCE_TYPE_PROFILE` (the person's own profile photo
//   instead of none) is allowed only together with it. Supports `requestSyncToken`/`syncToken`
//   like connections. Scope `contacts.other.readonly`.
// - `people.listDirectoryPeople` (`GET people:listDirectoryPeople`): Workspace domains only;
//   `readMask` and `sources` required (`DIRECTORY_SOURCE_TYPE_DOMAIN_PROFILE`), `pageSize`
//   1..1000, sync tokens supported (expiry not documented). Scope `directory.readonly`. A
//   consumer account is refused; the listing then skips the directory for good.
// - Sync tokens expire 7 days after the full sync; an expired one fails with an `ErrorInfo`
//   reason `EXPIRED_SYNC_TOKEN` (HTTP 400 `FAILED_PRECONDITION` in practice): `cursor_expired`.
// - `Photo.default: true` marks a placeholder (skipped). Sizing: the reference documents
//   `?sz=<px>`; current photo URLs end in `=s<px>` (replaced), older ones carry `/s<px>/`.
// - `people.get` on `people/me` with `personFields=photos` needs one of the contacts or profile
//   scopes; the contacts scopes this product requests cover it.
// - Photo URLs are on `*.googleusercontent.com` and need no token: the token is never sent there.
import {
  ProviderError,
  type ContactPhotoBytes,
  type ContactPhotoEntry,
  type ContactPhotoPage,
  type ContactPhotoRef,
  type ProviderRefusal,
} from '../adapter.ts';
import { contactSources, type GrantedScopes } from '../scopes.ts';
import { PHOTO_SIZE_PX, decodeCursor, encodeCursor, photoAddresses, readPhoto } from '../photos.ts';
import type { GmailHttp, QueryValue } from './http.ts';
import type { GmailErrorBody } from './types.ts';

export const DEFAULT_PEOPLE_BASE_URL = 'https://people.googleapis.com/v1/';
/** Hosts Google serves contact photos from (the host or a subdomain). */
export const GOOGLE_PHOTO_HOSTS = ['googleusercontent.com'] as const;

/** People per page (the API's maximum). */
const PAGE_SIZE = 1000;
/** Directory pages read per listing; a larger directory is cut off (and listed in full again). */
const DIRECTORY_MAX_PAGES = 20;
const PHOTO_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 3;

type Phase = 'contact' | 'other_contact' | 'directory';
const PHASES: readonly Phase[] = ['contact', 'other_contact', 'directory'];

interface PhaseSpec {
  path: string;
  listKey: 'connections' | 'otherContacts' | 'people';
  query: Record<string, string | readonly string[]>;
}

const FIELDS = 'emailAddresses,photos,metadata';
const SPECS: Record<Phase, PhaseSpec> = {
  contact: {
    path: 'people/me/connections',
    listKey: 'connections',
    query: { personFields: FIELDS },
  },
  other_contact: {
    path: 'otherContacts',
    listKey: 'otherContacts',
    query: {
      readMask: FIELDS,
      sources: ['READ_SOURCE_TYPE_CONTACT', 'READ_SOURCE_TYPE_PROFILE'],
    },
  },
  directory: {
    // `./` keeps `people:` from parsing as a URL scheme.
    path: './people:listDirectoryPeople',
    listKey: 'people',
    query: { readMask: FIELDS, sources: ['DIRECTORY_SOURCE_TYPE_DOMAIN_PROFILE'] },
  },
};

interface GooglePhoto {
  url?: string;
  default?: boolean;
  metadata?: { primary?: boolean };
}

interface GooglePerson {
  resourceName?: string;
  metadata?: { deleted?: boolean };
  emailAddresses?: Array<{ value?: string }>;
  photos?: GooglePhoto[];
}

type ListResponse = {
  [key in PhaseSpec['listKey']]?: GooglePerson[];
} & { nextPageToken?: string; nextSyncToken?: string };

/** Sync tokens per source; `false` marks a directory the account does not have. */
type Tokens = Partial<Record<Phase, string | false>>;

interface SyncState {
  v: 1;
  kind: 'sync';
  tokens: Tokens;
}

interface PageState {
  v: 1;
  kind: 'page';
  /** `changes`: phases with a token in `tokens` list changes only. */
  mode: 'full' | 'changes';
  phase: Phase;
  page: string | null;
  pages: number;
  tokens: Tokens;
  /** Tokens collected for the next changes listing. */
  next: Tokens;
}

const isState = (value: unknown): value is SyncState | PageState => {
  const state = value as Partial<SyncState | PageState> | null;
  if (!state || state.v !== 1 || typeof state.tokens !== 'object' || state.tokens === null) {
    return false;
  }
  if (state.kind === 'sync') return true;
  return (
    state.kind === 'page' &&
    PHASES.includes(state.phase as Phase) &&
    typeof (state as PageState).next === 'object'
  );
};

/** A photo URL at about `PHOTO_SIZE_PX` pixels. */
export function sizedGooglePhotoUrl(url: string): string {
  if (/=s\d+(-[a-z0-9-]+)?$/i.test(url))
    return url.replace(/=s\d+(-[a-z0-9-]+)?$/i, `=s${PHOTO_SIZE_PX}`);
  if (/\/s\d+(-c)?\//.test(url)) return url.replace(/\/s\d+(-c)?\//, `/s${PHOTO_SIZE_PX}-c/`);
  const parsed = new URL(url);
  parsed.searchParams.set('sz', String(PHOTO_SIZE_PX));
  return parsed.toString();
}

/** The person's real photo (primary first), or null when there are only placeholders. */
function realPhoto(person: GooglePerson): ContactPhotoRef | null {
  const photos = (person.photos ?? []).filter((photo) => photo.url && photo.default !== true);
  const photo = photos.find((p) => p.metadata?.primary) ?? photos[0];
  if (!photo?.url) return null;
  try {
    return { ref: sizedGooglePhotoUrl(photo.url), version: photo.url };
  } catch {
    return null;
  }
}

function toEntry(person: GooglePerson, source: Phase, changes: boolean): ContactPhotoEntry | null {
  if (!person.resourceName) return null;
  const id = `${source}:${person.resourceName}`;
  if (person.metadata?.deleted) {
    return changes ? { id, addresses: [], photo: null, source } : null;
  }
  const addresses = photoAddresses((person.emailAddresses ?? []).map((e) => e.value));
  const photo = addresses.length > 0 ? realPhoto(person) : null;
  if (!photo) return changes ? { id, addresses, photo: null, source } : null;
  return { id, addresses, photo, source };
}

const EXPIRED_TOKEN = 'EXPIRED_SYNC_TOKEN';

/** Whether a People API refusal says the sync token expired (only the reason is read). */
export function isExpiredSyncToken(status: number, body: unknown): boolean {
  if (status !== 400 && status !== 410) return false;
  const error = (body as GmailErrorBody | null)?.error;
  if (error?.details?.some((detail) => detail?.reason === EXPIRED_TOKEN)) return true;
  if ((error?.errors ?? []).some((e) => e.reason === EXPIRED_TOKEN)) return true;
  // The message is matched for detection only and never kept.
  return typeof error?.message === 'string' && /sync token.*expired/i.test(error.message);
}

export interface GooglePhotosOptions {
  /** The People API client (base `https://people.googleapis.com/v1/`); throttles surface at once. */
  http: GmailHttp;
  /** Fetches photo bytes, without credentials. */
  fetch: typeof globalThis.fetch;
  scopes: GrantedScopes;
  signal: AbortSignal | undefined;
  /** People per page (1..1000). */
  pageSize?: number;
  directoryMaxPages?: number;
  /** Extra photo hosts (tests); `GOOGLE_PHOTO_HOSTS` always apply. */
  photoHosts?: readonly string[];
}

export function createGooglePhotos(options: GooglePhotosOptions) {
  const pageSize = Math.min(PAGE_SIZE, Math.max(1, options.pageSize ?? PAGE_SIZE));
  const directoryMaxPages = Math.max(1, options.directoryMaxPages ?? DIRECTORY_MAX_PAGES);
  const hosts = [...GOOGLE_PHOTO_HOSTS, ...(options.photoHosts ?? [])].map((h) => h.toLowerCase());
  const sources = contactSources('gmail', options.scopes);
  const enabled: Record<Phase, boolean> = {
    contact: sources.contacts,
    other_contact: sources.otherContacts,
    directory: sources.directory,
  };

  const getJson = async <T>(path: string, query: Record<string, QueryValue>): Promise<T | null> => {
    const response = await options.http.request('GET', options.http.url(path, query), 'people', {
      mapError: peopleRefusal,
    });
    return response ? ((await response.json()) as T) : null;
  };

  const allowedHost = (url: URL): boolean =>
    url.protocol === 'https:' &&
    hosts.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));

  /** The first phase at or after `from` this grant (and account) allows, or null. */
  const nextPhase = (from: number, tokens: Tokens): Phase | null => {
    for (let i = from; i < PHASES.length; i += 1) {
      const phase = PHASES[i]!;
      if (enabled[phase] && tokens[phase] !== false) return phase;
    }
    return null;
  };

  const finish = (entries: ContactPhotoEntry[], next: Tokens): ContactPhotoPage => ({
    entries,
    nextCursor: null,
    syncCursor: encodeCursor({ v: 1, kind: 'sync', tokens: next } satisfies SyncState),
  });

  async function listContactPhotos(cursor: string | null): Promise<ContactPhotoPage> {
    let state: PageState;
    const decoded = cursor === null ? null : decodeCursor(cursor, isState);
    if (decoded === null || decoded.kind === 'sync') {
      const tokens = decoded?.tokens ?? {};
      const first = nextPhase(0, tokens);
      // The directory a previous listing found missing stays skipped.
      const next: Tokens = tokens.directory === false ? { directory: false } : {};
      if (!first) return finish([], next);
      state = {
        v: 1,
        kind: 'page',
        mode: decoded ? 'changes' : 'full',
        phase: first,
        page: null,
        pages: 0,
        tokens,
        next,
      };
    } else {
      state = decoded;
    }

    const phase = state.phase;
    const spec = SPECS[phase];
    const token = state.mode === 'changes' ? state.tokens[phase] : undefined;
    const changes = typeof token === 'string';
    let response: ListResponse | null;
    try {
      response = await getJson<ListResponse>(spec.path, {
        ...spec.query,
        pageSize,
        ...(changes ? { syncToken: token } : { requestSyncToken: true }),
        ...(state.page ? { pageToken: state.page } : {}),
      });
    } catch (error) {
      if (!(error instanceof PeopleRefusal)) throw error;
      if (changes && isExpiredSyncToken(error.status, error.body)) {
        throw new ProviderError('cursor_expired', 'People sync token expired');
      }
      // Not a Workspace account (or the directory is off for it): skip it from now on.
      if (phase === 'directory' && (error.status === 400 || error.status === 403)) {
        return advance(state, [], { ...state.next, directory: false });
      }
      throw error;
    }
    const people = response?.[spec.listKey] ?? [];
    const entries: ContactPhotoEntry[] = [];
    for (const person of people) {
      const entry = toEntry(person, phase, changes);
      if (entry) entries.push(entry);
    }
    const pages = state.pages + 1;
    if (response?.nextPageToken) {
      if (phase === 'directory' && pages >= directoryMaxPages) {
        // Cut off: no sync token for the directory, so the next listing reads it again.
        return advance(state, entries, state.next);
      }
      return {
        entries,
        nextCursor: encodeCursor({ ...state, page: response.nextPageToken, pages }),
        syncCursor: null,
      };
    }
    const next: Tokens = { ...state.next };
    if (response?.nextSyncToken) next[phase] = response.nextSyncToken;
    return advance(state, entries, next);
  }

  /** Moves past the current phase: the next allowed one, or the end of the listing. */
  function advance(state: PageState, entries: ContactPhotoEntry[], next: Tokens): ContactPhotoPage {
    const following = nextPhase(PHASES.indexOf(state.phase) + 1, { ...state.tokens, ...next });
    if (!following) return finish(entries, next);
    const page: PageState = { ...state, phase: following, page: null, pages: 0, next };
    return { entries, nextCursor: encodeCursor(page), syncCursor: null };
  }

  async function getOwnPhoto(): Promise<ContactPhotoRef | null> {
    try {
      const person = await getJson<GooglePerson>('people/me', { personFields: 'photos' });
      return person ? realPhoto(person) : null;
    } catch (error) {
      if (error instanceof PeopleRefusal) {
        // No scope covering the profile: no own photo.
        if (error.status === 403 || error.status === 404) return null;
        throw error;
      }
      throw error;
    }
  }

  async function getContactPhoto(photo: ContactPhotoRef): Promise<ContactPhotoBytes | null> {
    let url: URL;
    try {
      url = new URL(photo.ref);
    } catch {
      return null;
    }
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (!allowedHost(url)) return null;
      const timeout = AbortSignal.timeout(PHOTO_TIMEOUT_MS);
      let response: Response;
      try {
        response = await options.fetch(url.toString(), {
          method: 'GET',
          redirect: 'manual',
          headers: { accept: 'image/*' },
          signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
        });
      } catch (error) {
        if (options.signal?.aborted) throw error;
        throw new ProviderError('network', 'Google photo request failed');
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => {});
        if (!location) return null;
        url = new URL(location, url);
        continue;
      }
      if (response.ok) return readPhoto(response);
      await response.body?.cancel().catch(() => {});
      if (response.status === 404 || response.status === 410 || response.status === 403) {
        return null;
      }
      const retryAfter = retryAfterMs(response.headers.get('retry-after'));
      if (response.status === 429) {
        throw new ProviderError('rate_limited', 'Google photo: 429', retryAfter, {
          status: 429,
          ...(retryAfter !== null ? { retryAfterMs: retryAfter, retryAfterFrom: 'header' } : {}),
          throttle: 'rate',
        });
      }
      throw new ProviderError('provider', `Google photo: ${response.status}`, retryAfter);
    }
    return null;
  }

  return { listContactPhotos, getContactPhoto, getOwnPhoto };
}

function retryAfterMs(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

/**
 * A People API refusal the photo listing decides on itself (an expired sync token, a directory
 * the account lacks, a profile the scope does not cover), raised through `mapError` so the
 * status and body are seen without keeping provider text.
 */
export class PeopleRefusal extends ProviderError {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, body: unknown, refusal: ProviderRefusal) {
    super(status === 404 ? 'not_found' : 'provider', `People API: ${status}`, null, refusal);
    this.name = 'PeopleRefusal';
    this.status = status;
    this.body = body;
  }
}

/** `mapError` for People requests: throttles and 5xx keep the client's own handling. */
function peopleRefusal(status: number, body: unknown, refusal: ProviderRefusal) {
  return refusal.throttle !== undefined || status >= 500
    ? undefined
    : new PeopleRefusal(status, body, refusal);
}
