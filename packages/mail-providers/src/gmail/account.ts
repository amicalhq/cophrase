// SPDX-License-Identifier: AGPL-3.0-only

// Account features of a Google account: automatic replies (Gmail vacation settings) and the
// user's own contacts (People API).
//
// Checked against Google's references (2026-12-05):
// - `users.settings.getVacation` (`GET settings/vacation`) and `updateVacation` (`PUT`, the whole
//   `VacationSettings`): `enableAutoReply`, `responseSubject`, `responseBodyPlainText`,
//   `responseBodyHtml` (wins over the plain text when both are set), `restrictToContacts`,
//   `restrictToDomain`, `startTime` and `endTime` (epoch milliseconds, as strings). Scope
//   `gmail.settings.basic`. `restrictToDomain` is kept as stored (the screen does not show it),
//   and so is the message (HTML and plain text) when the text sent is the text the settings read
//   as, so a formatted reply written in Gmail keeps its formatting.
// - `people.searchContacts` (`GET people:searchContacts`): `query` (prefix match over names,
//   addresses and phones), `readMask`, `pageSize` up to 30; searches the user's contacts only.
//   Google asks for a warm-up request with an empty query before the first search and says the
//   cache needs a moment after it: a miss right after the warm-up is searched once more after a
//   short wait, and a create first looks for a contact with one of its addresses and updates that
//   one instead of adding a duplicate. Results are filtered here to an exact address match.
// - `people.createContact` (`POST people:createContact?personFields=`), `people.updateContact`
//   (`PATCH {resourceName}:updateContact?updatePersonFields=&personFields=`, the body carries the
//   person's current `etag`; a stale one answers 400 `FAILED_PRECONDITION`). Scope `contacts`.
import {
  AUTO_REPLY_MESSAGE_MAX,
  AUTO_REPLY_SUBJECT_MAX,
  type AutoReplySupport,
  type ContactFields,
  type ContactPhone,
  type ProviderContact,
} from '@cophrase/contracts';
import { ProviderError, type ProviderAutoReply } from '../adapter.ts';
import {
  featureRefused,
  mergeIntoContact,
  normalizeContactFields,
  replyHtmlToText,
  sameReplyText,
  textToReplyHtml,
} from '../account-features.ts';
import type { GmailHttp, SendOptions } from './http.ts';

export const GMAIL_AUTO_REPLY_SUPPORT: AutoReplySupport = {
  subject: true,
  contactsOnly: true,
  openSchedule: true,
};

interface VacationSettings {
  enableAutoReply?: boolean;
  responseSubject?: string;
  responseBodyPlainText?: string;
  responseBodyHtml?: string;
  restrictToContacts?: boolean;
  restrictToDomain?: boolean;
  startTime?: string;
  endTime?: string;
}

interface GooglePersonFull {
  resourceName?: string;
  etag?: string;
  names?: Array<{ displayName?: string; unstructuredName?: string; metadata?: unknown }>;
  emailAddresses?: Array<{ value?: string; type?: string; [key: string]: unknown }>;
  phoneNumbers?: Array<{ value?: string; type?: string; [key: string]: unknown }>;
  organizations?: Array<{ name?: string; title?: string; [key: string]: unknown }>;
  biographies?: Array<{ value?: string; contentType?: string }>;
}

const PERSON_FIELDS = 'names,emailAddresses,phoneNumbers,organizations,biographies,metadata';
const UPDATE_FIELDS = 'names,emailAddresses,phoneNumbers,organizations,biographies';
const SEARCH_PAGE = 30;
/** How long a lookup waits before searching again when the warm-up was just sent. */
export const WARMUP_RETRY_MS = 1_000;

/** A 403 (not a throttle) means the grant lacks the feature's scope. */
const refusedAs =
  (name: string): NonNullable<SendOptions['mapError']> =>
  (status, _body, refusal) =>
    status === 403 && refusal.throttle === undefined ? featureRefused(name, status) : undefined;

const millis = (value: string | undefined): string | null => {
  if (!value) return null;
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
};

function toAutoReply(settings: VacationSettings): ProviderAutoReply {
  const text =
    settings.responseBodyPlainText !== undefined && settings.responseBodyPlainText !== ''
      ? settings.responseBodyPlainText
      : replyHtmlToText(settings.responseBodyHtml ?? '');
  return {
    enabled: settings.enableAutoReply === true,
    subject: settings.responseSubject
      ? settings.responseSubject.slice(0, AUTO_REPLY_SUBJECT_MAX)
      : null,
    message: text.slice(0, AUTO_REPLY_MESSAGE_MAX),
    startAt: millis(settings.startTime),
    endAt: millis(settings.endTime),
    contactsOnly: settings.restrictToContacts === true,
  };
}

const PHONE_TYPES = new Set(['mobile', 'work', 'home']);

function phoneType(type: string | undefined): ContactPhone['type'] {
  const lower = (type ?? '').toLowerCase();
  if (PHONE_TYPES.has(lower)) return lower as ContactPhone['type'];
  if (lower === 'workmobile') return 'mobile';
  return 'other';
}

export function toGoogleContact(person: GooglePersonFull): ProviderContact | null {
  if (!person.resourceName) return null;
  const name = person.names?.[0];
  const emails = (person.emailAddresses ?? [])
    .map((entry) => entry.value?.trim() ?? '')
    .filter((value) => value !== '');
  return {
    id: person.resourceName,
    name: name?.displayName?.trim() || name?.unstructuredName?.trim() || null,
    emails,
    phones: (person.phoneNumbers ?? [])
      .filter((phone) => phone.value?.trim())
      .map((phone) => ({ number: phone.value!.trim(), type: phoneType(phone.type) })),
    company: person.organizations?.[0]?.name?.trim() || null,
    note: person.biographies?.[0]?.value ?? null,
  };
}

/** The person body for create or update; `current` keeps what the editor does not show. */
function personBody(fields: ContactFields, current?: GooglePersonFull): GooglePersonFull {
  const organizations = current?.organizations ?? [];
  const [firstOrg, ...otherOrgs] = organizations;
  return {
    ...(current?.etag ? { etag: current.etag } : {}),
    names: fields.name ? [{ unstructuredName: fields.name }] : [],
    // An entry whose value is unchanged is sent back as read (its type, label and metadata).
    emailAddresses: fields.emails.map(
      (value) =>
        current?.emailAddresses?.find(
          (entry) => entry.value?.trim().toLowerCase() === value.toLowerCase(),
        ) ?? { value },
    ),
    phoneNumbers: fields.phones.map((phone) => {
      const same = current?.phoneNumbers?.find(
        (entry) => entry.value?.trim() === phone.number && phoneType(entry.type) === phone.type,
      );
      return same ?? { value: phone.number, type: phone.type };
    }),
    organizations: fields.company
      ? [{ ...firstOrg, name: fields.company }, ...otherOrgs]
      : firstOrg?.title
        ? [{ ...firstOrg, name: '' }, ...otherOrgs]
        : otherOrgs,
    biographies: fields.note ? [{ value: fields.note, contentType: 'TEXT_PLAIN' }] : [],
  };
}

/**
 * `gmail`: the Gmail API client (vacation settings). `people`: a People API client (contacts).
 */
export function createGmailAccountFeatures(clients: {
  gmail: GmailHttp;
  people: GmailHttp;
  sleep?: (ms: number) => Promise<void>;
}) {
  const { gmail, people } = clients;
  const sleep = clients.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  let warmedUp = false;

  const readVacation = async (): Promise<VacationSettings> => {
    const response = await gmail.request(
      'GET',
      gmail.url('settings/vacation'),
      'settings.vacation',
      {
        mapError: refusedAs('Gmail settings.getVacation'),
      },
    );
    return (await response!.json()) as VacationSettings;
  };

  const peopleJson = async <T>(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    name: string,
    query: Record<string, string | number>,
    body?: unknown,
  ): Promise<T> => {
    const response = await people.request(method, people.url(path, query), name, {
      mapError: refusedAs(`People ${name}`),
      ...(body !== undefined
        ? { body: JSON.stringify(body), contentType: 'application/json' }
        : {}),
    });
    return (await response!.json()) as T;
  };

  const search = async (query: string) =>
    peopleJson<{ results?: Array<{ person?: GooglePersonFull }> }>(
      'GET',
      // `./` keeps `people:` from parsing as a URL scheme.
      './people:searchContacts',
      'people.searchContacts',
      { query, readMask: PERSON_FIELDS, pageSize: SEARCH_PAGE },
    );

  const features = {
    autoReplySupport: GMAIL_AUTO_REPLY_SUPPORT,

    async getAutoReply(): Promise<ProviderAutoReply> {
      return toAutoReply(await readVacation());
    },

    async setAutoReply(settings: ProviderAutoReply): Promise<ProviderAutoReply> {
      const current = await readVacation();
      const unchanged = sameReplyText(settings.message, toAutoReply(current).message);
      const body: VacationSettings = {
        enableAutoReply: settings.enabled,
        responseSubject: settings.subject ?? '',
        ...(unchanged
          ? {
              ...(current.responseBodyPlainText !== undefined
                ? { responseBodyPlainText: current.responseBodyPlainText }
                : {}),
              ...(current.responseBodyHtml !== undefined
                ? { responseBodyHtml: current.responseBodyHtml }
                : {}),
            }
          : {
              responseBodyPlainText: settings.message,
              responseBodyHtml: textToReplyHtml(settings.message),
            }),
        restrictToContacts: settings.contactsOnly,
        restrictToDomain: current.restrictToDomain === true,
        ...(settings.startAt ? { startTime: String(Date.parse(settings.startAt)) } : {}),
        ...(settings.endAt ? { endTime: String(Date.parse(settings.endAt)) } : {}),
      };
      const response = await gmail.request(
        'PUT',
        gmail.url('settings/vacation'),
        'settings.vacation',
        {
          body: JSON.stringify(body),
          contentType: 'application/json',
          mapError: refusedAs('Gmail settings.updateVacation'),
        },
      );
      return toAutoReply((await response!.json()) as VacationSettings);
    },

    findContact,

    async createContact(fields: ContactFields): Promise<ProviderContact> {
      const normalized = normalizeContactFields(fields);
      // A lookup that missed while the search cache was building must not make a duplicate: the
      // form is merged into the existing contact, which keeps everything it had.
      for (const email of normalized.emails) {
        const existing = await findContact(email);
        if (existing) return updateContact(existing.id, mergeIntoContact(existing, normalized));
      }
      const person = await peopleJson<GooglePersonFull>(
        'POST',
        './people:createContact',
        'people.createContact',
        { personFields: PERSON_FIELDS },
        personBody(normalized),
      );
      const contact = toGoogleContact(person);
      if (!contact) throw new ProviderError('provider', 'People createContact: no resource name');
      return contact;
    },

    updateContact,
  };
  return features;

  async function findContact(address: string): Promise<ProviderContact | null> {
    const wanted = address.trim().toLowerCase();
    if (!wanted) return null;
    const justWarmed = !warmedUp;
    if (justWarmed) {
      await search('');
      warmedUp = true;
    }
    const match = async () => {
      const response = await search(wanted);
      for (const result of response.results ?? []) {
        const contact = result.person ? toGoogleContact(result.person) : null;
        if (contact?.emails.some((email) => email.toLowerCase() === wanted)) return contact;
      }
      return null;
    };
    const found = await match();
    if (found || !justWarmed) return found;
    await sleep(WARMUP_RETRY_MS);
    return match();
  }

  async function updateContact(id: string, fields: ContactFields): Promise<ProviderContact> {
    if (!/^people\/[A-Za-z0-9_-]+$/.test(id)) {
      throw new ProviderError('not_found', 'People updateContact: not a contact');
    }
    const normalized = normalizeContactFields(fields);
    // The person's current etag (and the fields the editor keeps); one retry on a stale etag.
    for (let attempt = 0; ; attempt += 1) {
      const current = await peopleJson<GooglePersonFull>('GET', id, 'people.get', {
        personFields: PERSON_FIELDS,
      });
      try {
        const person = await peopleJson<GooglePersonFull>(
          'PATCH',
          `${id}:updateContact`,
          'people.updateContact',
          { updatePersonFields: UPDATE_FIELDS, personFields: PERSON_FIELDS },
          personBody(normalized, current),
        );
        const contact = toGoogleContact(person);
        if (!contact) throw new ProviderError('provider', 'People updateContact: no resource');
        return contact;
      } catch (error) {
        const stale =
          error instanceof ProviderError &&
          error.code === 'invalid_request' &&
          error.refusal?.apiStatus === 'FAILED_PRECONDITION';
        if (!stale || attempt >= 1) throw error;
      }
    }
  }
}
