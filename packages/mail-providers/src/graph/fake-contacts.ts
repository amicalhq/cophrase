// SPDX-License-Identifier: AGPL-3.0-only

// Contacts, directory users and profile photos for the Graph fake (`GraphFake.contacts`).
//
// Served (GET): `me/contactFolders/contacts/contacts/delta` (rounds of `$skiptoken` pages ending
// in a `$deltatoken` link; `Prefer: odata.maxpagesize`; removed contacts as `@removed`; tokens
// from before `expireDeltaTokens` answer 410 `syncStateNotFound`), `me/contacts/{id}/photo`
// (metadata: `@odata.mediaEtag`, 404 without a photo, 1x1 with an empty etag for a placeholder)
// and `/photo/$value`, `organization` (`verifiedDomains`), `users` (`$top`, `$skiptoken`),
// `users/{id}/photo`, `users/{id}/photos/96x96/$value`, `users/{id}/photo/$value`, and the same
// for `me`. A personal account refuses `organization` and `users` (403) and has no sized photos.
// Contacts the user saves: `GET me/contacts` with `$filter=emailAddresses/any(a:a/address eq
// '...')` (case-insensitive), `POST me/contacts`, `PATCH me/contacts/{id}` (through `write`);
// `refuseWrites()` answers writes with 403 (a `Contacts.Read` grant).
import { testPhoto, type TestPhotoKind } from '../photo-fixtures.ts';

export interface GraphContactsFakeResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
  bytes?: Uint8Array;
}

type FakePhoto = TestPhotoKind | 'placeholder' | null;

interface StoredPhoto {
  kind: Exclude<FakePhoto, null>;
  etag: string;
  bytes: Uint8Array | null;
}

/** The contact fields the fake keeps besides addresses. */
export interface GraphFakeContactFields {
  displayName?: string;
  givenName?: string;
  surname?: string;
  mobilePhone?: string | null;
  businessPhones?: string[];
  homePhones?: string[];
  companyName?: string;
  personalNotes?: string;
  /** Per address (lowercased): its own display name; default the contact's `displayName`. */
  emailNames?: Record<string, string>;
}

interface StoredContact {
  id: string;
  emails: string[];
  fields: GraphFakeContactFields;
  photo: StoredPhoto | null;
  version: number;
  removed: boolean;
}

interface StoredUser {
  id: string;
  mail: string | null;
  photo: StoredPhoto | null;
}

const error = (status: number, code: string, message: string): GraphContactsFakeResponse => ({
  status,
  headers: {},
  body: { error: { code, message } },
});
const ok = (body: unknown): GraphContactsFakeResponse => ({ status: 200, headers: {}, body });

export interface GraphContactsFakeOptions {
  baseUrl: string;
  /** A personal Microsoft account: no organization, no directory. */
  personal?: boolean;
  /** The tenant's verified domains (default: the mailbox's domain). */
  domains?: string[];
}

export class GraphContactsFake {
  readonly #baseUrl: string;
  #personal: boolean;
  #domains: string[];
  #contacts = new Map<string, StoredContact>();
  #users = new Map<string, StoredUser>();
  #own: StoredPhoto | null = null;
  #writesRefused = false;
  #version = 0;
  #epoch = 0;
  #next = 0;

  constructor(options: GraphContactsFakeOptions) {
    this.#baseUrl = options.baseUrl;
    this.#personal = options.personal ?? false;
    this.#domains = options.domains ?? [];
  }

  reset(): void {
    this.#writesRefused = false;
    this.#contacts.clear();
    this.#users.clear();
    this.#own = null;
    this.#epoch += 1;
  }

  setPersonal(on: boolean): void {
    this.#personal = on;
  }

  setDomains(domains: string[]): void {
    this.#domains = [...domains];
  }

  /** Invalidates every contacts delta and skip token. */
  expireDeltaTokens(): void {
    this.#epoch += 1;
  }

  /** Contact writes answer 403 (a read-only grant). */
  refuseWrites(on = true): void {
    this.#writesRefused = on;
  }

  /** The contact as stored (tests); null when removed or unknown. */
  contact(id: string): ({ emails: string[] } & GraphFakeContactFields) | null {
    const contact = this.#contacts.get(id);
    return contact && !contact.removed ? { emails: [...contact.emails], ...contact.fields } : null;
  }

  addContact(emails: string[], photo: FakePhoto, fields: GraphFakeContactFields = {}): string {
    const id = `AAMkContact${++this.#next}`;
    this.#contacts.set(id, {
      id,
      emails: [...emails],
      fields: { ...fields },
      photo: this.#photo(photo),
      version: ++this.#version,
      removed: false,
    });
    return id;
  }

  /** A changed photo gets a new etag and changes the contact (it shows in delta). */
  setContactPhoto(id: string, photo: FakePhoto): void {
    const contact = this.#contact(id);
    contact.photo = this.#photo(photo);
    contact.version = ++this.#version;
  }

  removeContact(id: string): void {
    const contact = this.#contact(id);
    contact.removed = true;
    contact.version = ++this.#version;
  }

  addUser(mail: string | null, photo: FakePhoto): string {
    const id = `00000000-0000-0000-0000-${String(++this.#next).padStart(12, '0')}`;
    this.#users.set(id, { id, mail, photo: this.#photo(photo) });
    return id;
  }

  setUserPhoto(id: string, photo: FakePhoto): void {
    const user = this.#users.get(id);
    if (!user) throw new Error(`No fake user ${id}`);
    user.photo = this.#photo(photo);
  }

  setOwnPhoto(photo: FakePhoto): void {
    this.#own = this.#photo(photo);
  }

  /** Answers a GET this fake serves, or null for any other path. */
  route(segments: string[], url: URL, headers: Headers): GraphContactsFakeResponse | null {
    const [first, second, third, fourth, fifth, sixth] = segments;
    if (first === 'organization' && second === undefined) {
      if (this.#personal) return error(403, 'Authorization_RequestDenied', 'Not a tenant.');
      return ok({
        value: [{ id: 'tenant', verifiedDomains: this.#domains.map((name) => ({ name })) }],
      });
    }
    if (first === 'users') {
      if (this.#personal) return error(403, 'Authorization_RequestDenied', 'No directory.');
      if (second === undefined) return this.#listUsers(url);
      const user = this.#users.get(second);
      if (!user) return error(404, 'Request_ResourceNotFound', 'No such user.');
      return this.#photoRoute(user.photo, segments.slice(2), true);
    }
    if (first !== 'me') return null;
    if (second === 'contactFolders' && third === 'contacts' && fourth === 'contacts') {
      if (fifth === 'delta' && sixth === undefined) return this.#delta(url, headers);
      return null;
    }
    if (second === 'contacts' && third === undefined) return this.#findContacts(url);
    if (second === 'contacts' && third !== undefined && fourth === undefined) {
      const contact = this.#contacts.get(third);
      if (!contact || contact.removed) {
        return error(404, 'ErrorItemNotFound', 'The specified object was not found.');
      }
      return ok(this.#contactJson(contact));
    }
    if (second === 'contacts' && third !== undefined && fourth === 'photo') {
      const contact = this.#contacts.get(third);
      if (!contact || contact.removed) {
        return error(404, 'ErrorItemNotFound', 'The specified object was not found.');
      }
      return this.#photoRoute(contact.photo, segments.slice(3), false);
    }
    if (second === 'photo' || second === 'photos') {
      return this.#photoRoute(this.#own, segments.slice(1), !this.#personal);
    }
    return null;
  }

  /** Answers a contact create or update, or null for any other write. */
  write(method: string, segments: string[], body: unknown): GraphContactsFakeResponse | null {
    const [first, second, third, fourth] = segments;
    if (first !== 'me' || second !== 'contacts' || fourth !== undefined) return null;
    if (!(method === 'POST' && third === undefined) && !(method === 'PATCH' && third)) return null;
    if (this.#writesRefused) return error(403, 'ErrorAccessDenied', 'Access is denied.');
    const input = (body ?? {}) as Record<string, unknown>;
    const known = new Set([
      'displayName',
      'givenName',
      'surname',
      'emailAddresses',
      'mobilePhone',
      'businessPhones',
      'homePhones',
      'companyName',
      'personalNotes',
    ]);
    if (Object.keys(input).some((key) => !known.has(key))) {
      return error(400, 'ErrorInvalidProperty', 'The fake writes contact fields only.');
    }
    let contact: StoredContact;
    if (method === 'POST') {
      const id = `AAMkContact${++this.#next}`;
      contact = { id, emails: [], fields: {}, photo: null, version: 0, removed: false };
      this.#contacts.set(id, contact);
    } else {
      const found = this.#contacts.get(third!);
      if (!found || found.removed) {
        return error(404, 'ErrorItemNotFound', 'The specified object was not found.');
      }
      contact = found;
    }
    const fields = { ...input } as GraphFakeContactFields & { emailAddresses?: unknown };
    delete fields.emailAddresses;
    contact.fields = { ...contact.fields, ...fields };
    if (Array.isArray(input.emailAddresses)) {
      const entries = (input.emailAddresses as Array<{ address?: string; name?: string }>).filter(
        (entry) => entry.address,
      );
      contact.emails = entries.map((entry) => entry.address!);
      contact.fields.emailNames = Object.fromEntries(
        entries.map((entry) => [entry.address!.toLowerCase(), entry.name ?? entry.address!]),
      );
    }
    contact.version = ++this.#version;
    return { status: method === 'POST' ? 201 : 200, headers: {}, body: this.#contactJson(contact) };
  }

  #findContacts(url: URL): GraphContactsFakeResponse {
    const filter = url.searchParams.get('$filter') ?? '';
    const match = /^emailAddresses\/any\(a:a\/address eq '((?:[^']|'')*)'\)$/.exec(filter);
    if (filter && !match) return error(400, 'ErrorInvalidUrlQueryFilter', 'Unsupported filter.');
    const wanted = match ? match[1]!.replace(/''/g, "'").toLowerCase() : null;
    const top = Number(url.searchParams.get('$top') ?? '10') || 10;
    const value = [...this.#contacts.values()]
      .filter((c) => !c.removed)
      .filter((c) => wanted === null || c.emails.some((email) => email.toLowerCase() === wanted))
      .slice(0, top)
      .map((contact) => this.#contactJson(contact));
    return ok({ value });
  }

  #contactJson(contact: StoredContact): unknown {
    const { fields } = contact;
    return {
      id: contact.id,
      displayName: fields.displayName ?? '',
      givenName: fields.givenName ?? null,
      surname: fields.surname ?? null,
      emailAddresses: contact.emails.map((address) => ({
        name: fields.emailNames?.[address.toLowerCase()] ?? fields.displayName ?? address,
        address,
      })),
      mobilePhone: fields.mobilePhone ?? null,
      businessPhones: fields.businessPhones ?? [],
      homePhones: fields.homePhones ?? [],
      companyName: fields.companyName ?? null,
      personalNotes: fields.personalNotes ?? '',
    };
  }

  #photoRoute(
    photo: StoredPhoto | null,
    path: string[],
    sized: boolean,
  ): GraphContactsFakeResponse | null {
    const [kind, size, value] = path;
    const missing = error(404, 'ImageNotFound', 'The photo wasn’t found.');
    if (kind === 'photo' && size === undefined) {
      if (!photo) return missing;
      if (photo.kind === 'placeholder') {
        return ok({ '@odata.mediaEtag': '', id: '1x1', width: 1, height: 1 });
      }
      return ok({ '@odata.mediaEtag': photo.etag, id: '96x96', width: 96, height: 96 });
    }
    const bytes = (): GraphContactsFakeResponse =>
      photo?.bytes
        ? { status: 200, headers: { 'Content-Type': 'image/jpeg' }, body: null, bytes: photo.bytes }
        : missing;
    if (kind === 'photo' && size === '$value') return bytes();
    if (kind === 'photos' && size === '96x96' && value === '$value') {
      return sized ? bytes() : missing;
    }
    return null;
  }

  #delta(url: URL, headers: Headers): GraphContactsFakeResponse {
    const params = url.searchParams;
    const pageSize = Number(
      /odata\.maxpagesize=(\d+)/.exec(headers.get('prefer') ?? '')?.[1] ?? 10,
    );
    let since = -1;
    let offset = 0;
    let round = this.#version;
    const skip = params.get('$skiptoken');
    const delta = params.get('$deltatoken');
    const token = skip ?? delta;
    if (token) {
      const parts = token.split('.').map(Number);
      if (parts[0] !== this.#epoch) {
        return error(410, 'syncStateNotFound', 'The sync state is no longer valid.');
      }
      since = parts[1]!;
      if (skip) {
        offset = parts[2]!;
        round = parts[3]!;
      }
    }
    const changed = [...this.#contacts.values()]
      .filter((c) => c.version > since && c.version <= round && (since >= 0 || !c.removed))
      .sort((a, b) => a.version - b.version);
    const page = changed.slice(offset, offset + pageSize);
    const more = offset + pageSize < changed.length;
    const link = `${this.#baseUrl}/me/contactFolders/contacts/contacts/delta`;
    return ok({
      value: page.map((contact) =>
        contact.removed
          ? { id: contact.id, '@removed': { reason: 'deleted' } }
          : {
              id: contact.id,
              emailAddresses: contact.emails.map((address) => ({ name: address, address })),
            },
      ),
      ...(more
        ? {
            '@odata.nextLink': `${link}?$skiptoken=${this.#epoch}.${since}.${offset + pageSize}.${round}`,
          }
        : { '@odata.deltaLink': `${link}?$deltatoken=${this.#epoch}.${round}` }),
    });
  }

  #listUsers(url: URL): GraphContactsFakeResponse {
    const top = Number(url.searchParams.get('$top') ?? '100') || 100;
    const offset = Number(url.searchParams.get('$skiptoken') ?? '0') || 0;
    const users = [...this.#users.values()];
    const page = users.slice(offset, offset + top);
    const more = offset + top < users.length;
    return ok({
      value: page.map((user) => ({ id: user.id, mail: user.mail })),
      ...(more
        ? {
            '@odata.nextLink': `${this.#baseUrl}/users?$select=id,mail&$top=${top}&$skiptoken=${offset + top}`,
          }
        : {}),
    });
  }

  #photo(photo: FakePhoto): StoredPhoto | null {
    if (photo === null) return null;
    const version = ++this.#version;
    return {
      kind: photo,
      etag: `"etag-${version}"`,
      bytes: photo === 'placeholder' ? null : testPhoto(photo, version),
    };
  }

  #contact(id: string): StoredContact {
    const contact = this.#contacts.get(id);
    if (!contact) throw new Error(`No fake contact ${id}`);
    return contact;
  }
}
