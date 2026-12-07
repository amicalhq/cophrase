// SPDX-License-Identifier: AGPL-3.0-only

// An in-process fake of the People API subset the contact photo index uses, and of Google's
// photo host. `GmailFake.fetch` routes `people.googleapis.com` and `*.googleusercontent.com`
// here; it can also be used on its own through `fetch`.
//
// Served: `GET /v1/people/me/connections` (`personFields`), `GET /v1/otherContacts`
// (`readMask`; `sources` with PROFILE requires CONTACT), `GET /v1/people:listDirectoryPeople`
// (`readMask`, `sources`; a consumer account answers 400 FAILED_PRECONDITION), `GET
// /v1/people/me`. Lists take `pageSize` (1..1000), `pageToken`, `requestSyncToken` and
// `syncToken`: a changes round returns people changed since the token, deleted ones as
// `metadata.deleted`; an expired token answers 400 with `ErrorInfo` reason `EXPIRED_SYNC_TOKEN`.
// Contacts the user saves: `GET /v1/people:searchContacts` (`query` prefix over names, addresses
// and phones; `readMask`; contacts only), `POST /v1/people:createContact`, `GET /v1/people/c<n>`
// (`personFields`) and `PATCH /v1/people/c<n>:updateContact` (`updatePersonFields`; a stale or
// missing `etag` answers 400 FAILED_PRECONDITION). `refuseContactWrites()` makes the writes answer
// 403 (a `contacts.readonly` grant). Searches before a warm-up (an empty `query`) are counted in
// `coldSearches`.
// Photos are served from `https://lh3.googleusercontent.com/fake/<id>=s<px>` without auth (a
// request carrying an Authorization header is recorded in `photoRequestsWithAuth`).
import { testPhoto, type TestPhotoKind } from '../photo-fixtures.ts';

export const FAKE_PHOTO_ORIGIN = 'https://lh3.googleusercontent.com';

export type PeopleFakeSource = 'contact' | 'other_contact' | 'directory';

export interface PeopleFakePerson {
  source: PeopleFakeSource;
  emails: string[];
  /** The photo served, or null for none; `placeholder` serves Google's `default: true` picture. */
  photo: TestPhotoKind | 'placeholder' | null;
  name?: string | null;
  phones?: Array<{ value: string; type?: string }>;
  /** Address types as stored (lowercased address → `home`, `work`, …). */
  emailTypes?: Record<string, string>;
  organizations?: Array<{ name?: string; title?: string }>;
  note?: string | null;
}

interface StoredPerson extends PeopleFakePerson {
  resourceName: string;
  version: number;
  deleted: boolean;
  photoId: string | null;
}

const LIST_PATHS: Record<string, { source: PeopleFakeSource; key: string }> = {
  '/v1/people/me/connections': { source: 'contact', key: 'connections' },
  '/v1/otherContacts': { source: 'other_contact', key: 'otherContacts' },
  '/v1/people:listDirectoryPeople': { source: 'directory', key: 'people' },
};

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function googleError(
  status: number,
  apiStatus: string,
  message: string,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Response {
  return json(status, { error: { code: status, status: apiStatus, message, ...extra } }, headers);
}

export interface PeopleFakeOptions {
  /** False: a consumer account, refused by the directory listing. Default true. */
  directory?: boolean;
}

export class PeopleFake {
  readonly #people = new Map<string, StoredPerson>();
  readonly #photos = new Map<string, Uint8Array>();
  #version = 0;
  #epoch = 0;
  #next = 0;
  #throttles: number[] = [];
  #directory: boolean;
  #own: StoredPerson | null = null;
  #writesRefused = false;
  #warm = false;
  /** Searches sent before a warm-up request. */
  coldSearches = 0;
  #lag = 0;
  #lagging = 0;
  /** Requests served, oldest first (path and query only). */
  readonly requests: Array<{ path: string; query: URLSearchParams }> = [];
  /** Photo requests that carried an Authorization header (the token must not go there). */
  photoRequestsWithAuth = 0;

  constructor(options: PeopleFakeOptions = {}) {
    this.#directory = options.directory ?? true;
  }

  /** Adds a person; returns its resource name. */
  add(person: PeopleFakePerson): string {
    this.#next += 1;
    const prefix = person.source === 'other_contact' ? 'otherContacts/c' : 'people/c';
    const resourceName = `${prefix}${this.#next}`;
    this.#people.set(resourceName, {
      ...person,
      emails: [...person.emails],
      resourceName,
      version: ++this.#version,
      deleted: false,
      photoId: this.#storePhoto(person.photo),
    });
    return resourceName;
  }

  /** Replaces a person's photo (a new photo gets a new URL, as Google's do). */
  setPhoto(resourceName: string, photo: PeopleFakePerson['photo']): void {
    const person = this.#require(resourceName);
    // The old URL stops serving, as a removed photo's does.
    if (person.photoId) this.#photos.delete(person.photoId);
    person.photo = photo;
    person.photoId = this.#storePhoto(photo);
    person.version = ++this.#version;
  }

  /** Deletes a person (sync rounds report it as deleted). */
  remove(resourceName: string): void {
    const person = this.#require(resourceName);
    person.deleted = true;
    person.version = ++this.#version;
  }

  /** The account owner's profile photo. */
  setOwnPhoto(photo: PeopleFakePerson['photo']): void {
    this.#own =
      photo === null
        ? null
        : {
            source: 'contact',
            emails: [],
            photo,
            resourceName: 'people/me',
            version: 0,
            deleted: false,
            photoId: this.#storePhoto(photo),
          };
  }

  /** Every outstanding sync token expires (as 7 days after a full sync). */
  expireSyncTokens(): void {
    this.#epoch += 1;
  }

  /** The next `count` requests answer 429 with `Retry-After: retryAfterSeconds`. */
  throttle(count: number, retryAfterSeconds = 2): void {
    for (let i = 0; i < count; i += 1) this.#throttles.push(retryAfterSeconds);
  }

  /** Off: a consumer account without a directory. */
  setDirectory(on: boolean): void {
    this.#directory = on;
  }

  /** The person as stored (tests). */
  person(resourceName: string): PeopleFakePerson | null {
    const person = this.#people.get(resourceName);
    if (!person || person.deleted) return null;
    return {
      source: person.source,
      emails: [...person.emails],
      photo: person.photo,
      name: person.name ?? null,
      phones: [...(person.phones ?? [])],
      organizations: [...(person.organizations ?? [])],
      note: person.note ?? null,
      ...(person.emailTypes ? { emailTypes: { ...person.emailTypes } } : {}),
    };
  }

  /** Contact writes answer 403 (a read-only grant). */
  /**
   * After each warm-up, the next `searches` searches answer empty, as Google's search cache can
   * for a moment after the warm-up request.
   */
  lagAfterWarmup(searches: number): void {
    this.#lag = searches;
  }

  refuseContactWrites(on = true): void {
    this.#writesRefused = on;
  }

  reset(): void {
    this.#writesRefused = false;
    this.#warm = false;
    this.coldSearches = 0;
    this.#lag = 0;
    this.#lagging = 0;
    this.#people.clear();
    this.#photos.clear();
    this.#own = null;
    this.#throttles = [];
    this.#epoch += 1;
  }

  handles(url: URL): boolean {
    return (
      url.hostname === 'people.googleapis.com' ||
      url.hostname === 'googleusercontent.com' ||
      url.hostname.endsWith('.googleusercontent.com')
    );
  }

  readonly fetch: typeof globalThis.fetch = (input, init) => this.handle(new Request(input, init));

  handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    this.requests.push({ path: url.pathname, query: url.searchParams });
    const retryAfter = this.#throttles.shift();
    if (retryAfter !== undefined) {
      return Promise.resolve(
        googleError(
          429,
          'RESOURCE_EXHAUSTED',
          'Quota exceeded',
          { errors: [{ reason: 'rateLimitExceeded' }] },
          { 'retry-after': String(retryAfter) },
        ),
      );
    }
    if (url.hostname !== 'people.googleapis.com') return Promise.resolve(this.#photo(request, url));
    if (!request.headers.get('authorization')?.startsWith('Bearer ')) {
      return Promise.resolve(googleError(401, 'UNAUTHENTICATED', 'Missing credentials'));
    }
    if (url.pathname === '/v1/people:searchContacts' && request.method === 'GET') {
      return Promise.resolve(this.#search(url.searchParams));
    }
    if (url.pathname === '/v1/people:createContact' && request.method === 'POST') {
      return request.text().then((text) => this.#create(text, url.searchParams));
    }
    const update = /^\/v1\/(people\/c\d+):updateContact$/.exec(url.pathname);
    if (update && request.method === 'PATCH') {
      return request.text().then((text) => this.#update(update[1]!, text, url.searchParams));
    }
    if (request.method !== 'GET') {
      return Promise.resolve(googleError(405, 'INVALID_ARGUMENT', 'Unsupported method'));
    }
    const single = /^\/v1\/(people\/c\d+)$/.exec(url.pathname);
    if (single) {
      if (!url.searchParams.get('personFields')) {
        return Promise.resolve(googleError(400, 'INVALID_ARGUMENT', 'personFields required'));
      }
      const person = this.#people.get(single[1]!);
      if (!person || person.deleted) {
        return Promise.resolve(googleError(404, 'NOT_FOUND', 'Requested entity was not found.'));
      }
      return Promise.resolve(json(200, this.#json(person)));
    }
    if (url.pathname === '/v1/people/me') {
      if (!url.searchParams.get('personFields')) {
        return Promise.resolve(googleError(400, 'INVALID_ARGUMENT', 'personFields required'));
      }
      return Promise.resolve(
        json(200, {
          resourceName: 'people/me',
          photos: this.#own ? this.#photosOf(this.#own) : this.#photosOf(null),
        }),
      );
    }
    const list = LIST_PATHS[url.pathname];
    if (!list) return Promise.resolve(googleError(404, 'NOT_FOUND', 'Not found'));
    return Promise.resolve(this.#list(list.source, list.key, url.searchParams));
  }

  #list(source: PeopleFakeSource, key: string, query: URLSearchParams): Response {
    const mask = source === 'contact' ? query.get('personFields') : query.get('readMask');
    if (!mask) return googleError(400, 'INVALID_ARGUMENT', 'Field mask required');
    const sources = query.getAll('sources');
    if (source === 'other_contact' && sources.includes('READ_SOURCE_TYPE_PROFILE')) {
      if (!sources.includes('READ_SOURCE_TYPE_CONTACT')) {
        return googleError(400, 'INVALID_ARGUMENT', 'PROFILE requires CONTACT');
      }
    }
    if (source === 'directory') {
      if (!sources.includes('DIRECTORY_SOURCE_TYPE_DOMAIN_PROFILE')) {
        return googleError(400, 'INVALID_ARGUMENT', 'sources required');
      }
      if (!this.#directory) {
        return googleError(400, 'FAILED_PRECONDITION', 'Must be a G Suite domain user.');
      }
    }
    const pageSize = Number(query.get('pageSize') ?? '100') || 100;
    if (pageSize < 1 || pageSize > 1000) {
      return googleError(400, 'INVALID_ARGUMENT', 'pageSize out of range');
    }
    const syncToken = query.get('syncToken');
    let since = -1;
    if (syncToken) {
      const [tokenSource, epoch, version] = syncToken.split('.');
      if (tokenSource !== source || Number(epoch) !== this.#epoch) {
        return googleError(
          400,
          'FAILED_PRECONDITION',
          'Sync token is expired. Clear local cache and retry call without the sync token.',
          {
            details: [
              {
                '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                reason: 'EXPIRED_SYNC_TOKEN',
                domain: 'people.googleapis.com',
              },
            ],
          },
        );
      }
      since = Number(version);
    }
    const people = [...this.#people.values()]
      .filter((p) => p.source === source && p.version > since && (syncToken || !p.deleted))
      .sort((a, b) => a.version - b.version || (a.resourceName < b.resourceName ? -1 : 1));
    const offset = Number(query.get('pageToken') ?? '0') || 0;
    const page = people.slice(offset, offset + pageSize);
    const more = offset + pageSize < people.length;
    const wantsToken = Boolean(syncToken) || query.get('requestSyncToken') === 'true';
    return json(200, {
      [key]: page.map((person) => this.#json(person)),
      ...(more ? { nextPageToken: String(offset + pageSize) } : {}),
      ...(!more && wantsToken
        ? { nextSyncToken: `${source}.${this.#epoch}.${this.#version}` }
        : {}),
      totalItems: people.length,
    });
  }

  #search(query: URLSearchParams): Response {
    if (!query.get('readMask')) return googleError(400, 'INVALID_ARGUMENT', 'readMask required');
    const pageSize = Number(query.get('pageSize') ?? '10') || 10;
    if (pageSize < 1 || pageSize > 30) {
      return googleError(400, 'INVALID_ARGUMENT', 'pageSize out of range');
    }
    const q = (query.get('query') ?? '').trim().toLowerCase();
    if (q === '') {
      this.#warm = true;
      this.#lagging = this.#lag;
      return json(200, {});
    }
    if (!this.#warm) this.coldSearches += 1;
    if (this.#lagging > 0) {
      // The search cache is still being built after the warm-up.
      this.#lagging -= 1;
      return json(200, {});
    }
    const words = (person: StoredPerson) => [
      ...person.emails.map((email) => email.toLowerCase()),
      ...(person.name ?? '').toLowerCase().split(/\s+/),
      ...(person.phones ?? []).map((phone) => phone.value),
    ];
    const results = [...this.#people.values()]
      .filter((p) => p.source === 'contact' && !p.deleted)
      .filter((p) => words(p).some((word) => word.startsWith(q)))
      .slice(0, pageSize)
      .map((person) => ({ person: this.#json(person) }));
    return json(200, results.length > 0 ? { results } : {});
  }

  #parsePerson(text: string): Record<string, unknown> | null {
    try {
      const body = JSON.parse(text) as unknown;
      return body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  #fields(person: StoredPerson, body: Record<string, unknown>, mask: Set<string>): void {
    const list = <T>(key: string) => (Array.isArray(body[key]) ? (body[key] as T[]) : []);
    if (mask.has('names')) {
      const name = list<{ unstructuredName?: string; givenName?: string; familyName?: string }>(
        'names',
      )[0];
      person.name =
        name?.unstructuredName ??
        ([name?.givenName, name?.familyName].filter(Boolean).join(' ') || null);
    }
    if (mask.has('emailAddresses')) {
      const entries = list<{ value?: string; type?: string }>('emailAddresses').filter(
        (entry) => entry.value,
      );
      person.emails = entries.map((entry) => entry.value!);
      const types = Object.fromEntries(
        entries.filter((entry) => entry.type).map((e) => [e.value!.toLowerCase(), e.type!]),
      );
      if (Object.keys(types).length > 0) person.emailTypes = types;
      else delete person.emailTypes;
    }
    if (mask.has('phoneNumbers')) {
      person.phones = list<{ value?: string; type?: string }>('phoneNumbers')
        .filter((phone) => phone.value)
        .map((phone) => ({ value: phone.value!, ...(phone.type ? { type: phone.type } : {}) }));
    }
    if (mask.has('organizations')) {
      person.organizations = list<{ name?: string; title?: string }>('organizations');
    }
    if (mask.has('biographies')) {
      person.note = list<{ value?: string }>('biographies')[0]?.value ?? null;
    }
  }

  #create(text: string, query: URLSearchParams): Response {
    if (this.#writesRefused) {
      return googleError(
        403,
        'PERMISSION_DENIED',
        'Request had insufficient authentication scopes.',
      );
    }
    const body = this.#parsePerson(text);
    if (!body) return googleError(400, 'INVALID_ARGUMENT', 'Invalid JSON');
    if (!query.get('personFields')) {
      return googleError(400, 'INVALID_ARGUMENT', 'personFields required');
    }
    this.#next += 1;
    const resourceName = `people/c${this.#next}`;
    const person: StoredPerson = {
      source: 'contact',
      emails: [],
      photo: null,
      resourceName,
      version: ++this.#version,
      deleted: false,
      photoId: null,
    };
    this.#fields(
      person,
      body,
      new Set(['names', 'emailAddresses', 'phoneNumbers', 'organizations', 'biographies']),
    );
    this.#people.set(resourceName, person);
    return json(200, this.#json(person));
  }

  #update(resourceName: string, text: string, query: URLSearchParams): Response {
    if (this.#writesRefused) {
      return googleError(
        403,
        'PERMISSION_DENIED',
        'Request had insufficient authentication scopes.',
      );
    }
    const person = this.#people.get(resourceName);
    if (!person || person.deleted || person.source !== 'contact') {
      return googleError(404, 'NOT_FOUND', 'Requested entity was not found.');
    }
    const body = this.#parsePerson(text);
    if (!body) return googleError(400, 'INVALID_ARGUMENT', 'Invalid JSON');
    const mask = new Set((query.get('updatePersonFields') ?? '').split(',').filter(Boolean));
    if (mask.size === 0) {
      return googleError(400, 'INVALID_ARGUMENT', 'updatePersonFields required');
    }
    if (body.etag !== this.#etag(person)) {
      return googleError(
        400,
        'FAILED_PRECONDITION',
        'Request person.etag is different than the current person.etag.',
      );
    }
    this.#fields(person, body, mask);
    person.version = ++this.#version;
    return json(200, this.#json(person));
  }

  #etag(person: StoredPerson): string {
    return `%Etag${person.version}`;
  }

  #json(person: StoredPerson): unknown {
    if (person.deleted) return { resourceName: person.resourceName, metadata: { deleted: true } };
    return {
      resourceName: person.resourceName,
      etag: this.#etag(person),
      ...(person.name
        ? { names: [{ displayName: person.name, unstructuredName: person.name }] }
        : {}),
      ...(person.phones?.length ? { phoneNumbers: person.phones.map((p) => ({ ...p })) } : {}),
      ...(person.organizations?.length
        ? { organizations: person.organizations.map((o) => ({ ...o })) }
        : {}),
      ...(person.note ? { biographies: [{ value: person.note, contentType: 'TEXT_PLAIN' }] } : {}),
      metadata: {},
      emailAddresses: person.emails.map((value, i) => {
        const type = person.emailTypes?.[value.toLowerCase()];
        return { value, ...(type ? { type } : {}), metadata: { primary: i === 0 } };
      }),
      photos: this.#photosOf(person),
    };
  }

  /** Google always returns a photo: the person's own, else a `default: true` placeholder. */
  #photosOf(person: StoredPerson | null): unknown[] {
    if (person?.photoId && person.photo !== 'placeholder') {
      return [
        {
          metadata: { primary: true, source: { type: 'CONTACT' } },
          url: `${FAKE_PHOTO_ORIGIN}/fake/${person.photoId}=s100`,
        },
      ];
    }
    return [
      {
        metadata: { primary: true, source: { type: 'PROFILE' } },
        url: `${FAKE_PHOTO_ORIGIN}/fake/placeholder=s100`,
        default: true,
      },
    ];
  }

  #photo(request: Request, url: URL): Response {
    if (request.headers.get('authorization')) this.photoRequestsWithAuth += 1;
    const match = /^\/fake\/([^=/]+)(?:=s\d+(?:-c)?)?$/.exec(url.pathname);
    const bytes = match ? this.#photos.get(match[1]!) : undefined;
    if (!bytes) return new Response('Not found', { status: 404 });
    return new Response(bytes.slice().buffer, {
      status: 200,
      headers: { 'content-type': 'image/jpeg', 'content-length': String(bytes.length) },
    });
  }

  #storePhoto(photo: PeopleFakePerson['photo']): string | null {
    if (photo === null || photo === 'placeholder') return null;
    const id = `p${++this.#version}`;
    this.#photos.set(id, testPhoto(photo, this.#version));
    return id;
  }

  #require(resourceName: string): StoredPerson {
    const person = this.#people.get(resourceName);
    if (!person) throw new Error(`No fake person ${resourceName}`);
    return person;
  }
}
