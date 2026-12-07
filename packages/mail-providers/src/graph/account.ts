// SPDX-License-Identifier: AGPL-3.0-only

// Account features of a Microsoft account: automatic replies (mailbox settings) and the user's
// own contacts.
//
// Checked against the Microsoft Graph v1.0 reference (2026-12-05):
// - `GET /me/mailboxSettings/automaticRepliesSetting`, `PATCH /me/mailboxSettings` with
//   `automaticRepliesSetting`: `status` (`disabled`, `alwaysEnabled`, `scheduled`),
//   `externalAudience` (`none`, `contactsOnly`, `all`), `scheduledStartDateTime` and
//   `scheduledEndDateTime` (`dateTimeTimeZone`; both are needed for `scheduled`),
//   `internalReplyMessage` and `externalReplyMessage` (HTML). Scope `MailboxSettings.ReadWrite`.
//   There is no subject. The app reads the internal message back and writes an edited one to both
//   audiences; a save whose text is unchanged sends neither, so differing or formatted messages
//   stay as stored. `externalAudience: none` stays unless "only my contacts" is turned on. Times
//   are written in UTC; one read back in another zone is converted when it is an IANA name and
//   read as UTC otherwise.
// - `GET /me/contacts?$filter=emailAddresses/any(a:a/address eq '...')`, `POST /me/contacts`,
//   `PATCH /me/contacts/{id}`: `displayName`, `givenName`, `surname`, `emailAddresses`
//   (`{ address, name }`), `mobilePhone`, `businessPhones`, `homePhones`, `companyName`,
//   `personalNotes`. Scope `Contacts.ReadWrite`. Phone types map to those three fields: the first
//   mobile number is `mobilePhone`, other mobile and `other` numbers go to `businessPhones`. An
//   update sends `givenName`/`surname` only when the name changed, and keeps each address's `name`.
import {
  AUTO_REPLY_MESSAGE_MAX,
  type AutoReplySupport,
  type ContactFields,
  type ContactPhone,
  type ProviderContact,
} from '@cophrase/contracts';
import { ProviderError, type ProviderAutoReply } from '../adapter.ts';
import {
  featureRefused,
  normalizeContactFields,
  replyHtmlToText,
  sameReplyText,
  textToReplyHtml,
} from '../account-features.ts';
import { formatWall, instantOfWall, isIanaZone, parseWall } from '../graph-calendar/zones.ts';
import { GraphHttpError, type GraphClient } from './client.ts';

export const GRAPH_AUTO_REPLY_SUPPORT: AutoReplySupport = {
  subject: false,
  contactsOnly: true,
  openSchedule: false,
};

interface DateTimeTimeZone {
  dateTime?: string;
  timeZone?: string;
}

interface GraphAutoReplies {
  status?: 'disabled' | 'alwaysEnabled' | 'scheduled';
  externalAudience?: 'none' | 'contactsOnly' | 'all';
  scheduledStartDateTime?: DateTimeTimeZone;
  scheduledEndDateTime?: DateTimeTimeZone;
  internalReplyMessage?: string;
  externalReplyMessage?: string;
}

interface GraphContact {
  id?: string;
  displayName?: string | null;
  givenName?: string | null;
  surname?: string | null;
  emailAddresses?: Array<{ address?: string | null; name?: string | null }>;
  mobilePhone?: string | null;
  businessPhones?: string[];
  homePhones?: string[];
  companyName?: string | null;
  personalNotes?: string | null;
}

const CONTACT_SELECT =
  'id,displayName,givenName,surname,emailAddresses,mobilePhone,businessPhones,homePhones,companyName,personalNotes';

/** A 403 means the grant lacks the feature's scope; anything else stays as it was. */
async function refusedAs<T>(name: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof GraphHttpError && error.status === 403) {
      throw featureRefused(name, 403);
    }
    if (error instanceof GraphHttpError && error.status === 400) {
      throw new ProviderError('invalid_request', error.message);
    }
    throw error;
  }
}

function instantOf(value: DateTimeTimeZone | undefined): string | null {
  const wall = value?.dateTime ? parseWall(value.dateTime) : null;
  if (wall === null) return null;
  const zone = value?.timeZone?.trim() ?? 'UTC';
  const ms = zone !== 'UTC' && isIanaZone(zone) ? instantOfWall(wall, zone) : wall;
  return new Date(ms).toISOString();
}

const utc = (iso: string): DateTimeTimeZone => ({
  dateTime: formatWall(Date.parse(iso)),
  timeZone: 'UTC',
});

function toAutoReply(settings: GraphAutoReplies): ProviderAutoReply {
  const scheduled = settings.status === 'scheduled';
  return {
    enabled: settings.status === 'alwaysEnabled' || scheduled,
    subject: null,
    message: replyHtmlToText(
      settings.internalReplyMessage || settings.externalReplyMessage || '',
    ).slice(0, AUTO_REPLY_MESSAGE_MAX),
    startAt: scheduled ? instantOf(settings.scheduledStartDateTime) : null,
    endAt: scheduled ? instantOf(settings.scheduledEndDateTime) : null,
    contactsOnly: settings.externalAudience === 'contactsOnly',
  };
}

export function toGraphContact(contact: GraphContact): ProviderContact | null {
  if (!contact.id) return null;
  const name =
    contact.displayName?.trim() ||
    [contact.givenName, contact.surname].filter((part) => part?.trim()).join(' ') ||
    null;
  const phones: ContactPhone[] = [
    ...(contact.mobilePhone?.trim()
      ? [{ number: contact.mobilePhone.trim(), type: 'mobile' as const }]
      : []),
    ...(contact.businessPhones ?? []).map((number) => ({ number, type: 'work' as const })),
    ...(contact.homePhones ?? []).map((number) => ({ number, type: 'home' as const })),
  ].filter((phone) => phone.number.trim() !== '');
  return {
    id: contact.id,
    name,
    emails: (contact.emailAddresses ?? [])
      .map((entry) => entry.address?.trim() ?? '')
      .filter((address) => address !== ''),
    phones,
    company: contact.companyName?.trim() || null,
    note: contact.personalNotes || null,
  };
}

function contactBody(fields: ContactFields, current?: GraphContact): GraphContact {
  let mobile: string | null = null;
  const business: string[] = [];
  const home: string[] = [];
  for (const phone of fields.phones) {
    if (phone.type === 'mobile' && mobile === null) mobile = phone.number;
    else if (phone.type === 'home') home.push(phone.number);
    else business.push(phone.number);
  }
  const currentName = current
    ? (toGraphContact({ id: 'current', ...current })?.name ?? null)
    : null;
  const renamed = !current || (fields.name ?? null) !== currentName;
  const [given, ...rest] = (fields.name ?? '').split(/\s+/).filter(Boolean);
  return {
    ...(renamed
      ? { displayName: fields.name ?? '', givenName: given ?? '', surname: rest.join(' ') }
      : {}),
    // An address already on the contact keeps its own display name.
    emailAddresses: fields.emails.map((address) => {
      const same = current?.emailAddresses?.find(
        (entry) => entry.address?.trim().toLowerCase() === address.toLowerCase(),
      );
      return same ? { ...same, address } : { address, name: fields.name ?? address };
    }),
    mobilePhone: mobile,
    businessPhones: business,
    homePhones: home,
    companyName: fields.company ?? '',
    personalNotes: fields.note ?? '',
  };
}

/** An OData string literal (single quotes doubled). */
const literal = (value: string) => `'${value.replace(/'/g, "''")}'`;

const contactPath = (id: string) => `/me/contacts/${encodeURIComponent(id)}`;

/**
 * `client` retries throttles inside the call; `once` never repeats a request (a create whose
 * response was lost may have made the contact).
 */
export function createGraphAccountFeatures(clients: { client: GraphClient; once: GraphClient }) {
  const { client, once } = clients;

  const readAutoReplies = () =>
    refusedAs('Graph mailboxSettings', () =>
      client.json<GraphAutoReplies>('/me/mailboxSettings/automaticRepliesSetting'),
    );

  const json = async <T>(
    target: GraphClient,
    path: string,
    method: 'POST' | 'PATCH',
    body: unknown,
  ): Promise<T> => {
    const response = await target.request(path, { method, body: JSON.stringify(body) });
    return (await response.json()) as T;
  };

  return {
    autoReplySupport: GRAPH_AUTO_REPLY_SUPPORT,

    async getAutoReply(): Promise<ProviderAutoReply> {
      return toAutoReply(await readAutoReplies());
    },

    async setAutoReply(settings: ProviderAutoReply): Promise<ProviderAutoReply> {
      if (Boolean(settings.startAt) !== Boolean(settings.endAt)) {
        throw new ProviderError(
          'invalid_request',
          'Graph automatic replies need both a start and an end, or neither',
        );
      }
      const current = await readAutoReplies();
      const status = !settings.enabled
        ? 'disabled'
        : settings.startAt
          ? 'scheduled'
          : 'alwaysEnabled';
      // "Only my contacts" on: contacts only. Off: `none` (nobody outside the organization)
      // stays `none`; contacts only becomes everyone.
      const externalAudience = settings.contactsOnly
        ? 'contactsOnly'
        : current.externalAudience === 'none'
          ? 'none'
          : 'all';
      const html = textToReplyHtml(settings.message);
      const edited = !sameReplyText(settings.message, toAutoReply(current).message);
      const body: GraphAutoReplies = {
        status,
        externalAudience,
        ...(edited ? { internalReplyMessage: html, externalReplyMessage: html } : {}),
        ...(settings.startAt && settings.endAt
          ? {
              scheduledStartDateTime: utc(settings.startAt),
              scheduledEndDateTime: utc(settings.endAt),
            }
          : {}),
      };
      await refusedAs('Graph mailboxSettings', () =>
        client.request('/me/mailboxSettings', {
          method: 'PATCH',
          body: JSON.stringify({ automaticRepliesSetting: body }),
        }),
      );
      // PATCH answers the whole mailbox settings; read the replies back as stored.
      return toAutoReply(await readAutoReplies());
    },

    async findContact(address: string): Promise<ProviderContact | null> {
      const wanted = address.trim().toLowerCase();
      if (!wanted) return null;
      const filter = `emailAddresses/any(a:a/address eq ${literal(wanted)})`;
      const query = new URLSearchParams({ $filter: filter, $select: CONTACT_SELECT, $top: '10' });
      const page = await refusedAs('Graph contacts', () =>
        client.json<{ value?: GraphContact[] }>(`/me/contacts?${query.toString()}`),
      );
      for (const entry of page.value ?? []) {
        const contact = toGraphContact(entry);
        if (contact?.emails.some((email) => email.toLowerCase() === wanted)) return contact;
      }
      return null;
    },

    async createContact(fields: ContactFields): Promise<ProviderContact> {
      const created = await refusedAs('Graph contacts', () =>
        json<GraphContact>(
          once,
          '/me/contacts',
          'POST',
          contactBody(normalizeContactFields(fields)),
        ),
      );
      const contact = toGraphContact(created);
      if (!contact) throw new ProviderError('provider', 'Graph contact create: no id');
      return contact;
    },

    async updateContact(id: string, fields: ContactFields): Promise<ProviderContact> {
      const query = new URLSearchParams({ $select: CONTACT_SELECT });
      const current = await refusedAs('Graph contacts', () =>
        client.json<GraphContact>(`${contactPath(id)}?${query.toString()}`),
      );
      const updated = await refusedAs('Graph contacts', () =>
        json<GraphContact>(
          client,
          contactPath(id),
          'PATCH',
          contactBody(normalizeContactFields(fields), current),
        ),
      );
      const contact = toGraphContact(updated);
      if (!contact) throw new ProviderError('provider', 'Graph contact update: no id');
      return contact;
    },
  };
}
