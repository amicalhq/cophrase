// SPDX-License-Identifier: AGPL-3.0-only

// OAuth scopes the adapters need, and the helpers the mail module uses to derive a mailbox's
// capabilities from the scope its stored grant carries.
import type { MailProvider } from '@cophrase/contracts';
import { ProviderError, type WriteOp } from './adapter.ts';

export const GMAIL_SCOPES = {
  readonly: 'https://www.googleapis.com/auth/gmail.readonly',
  /** Read plus label changes, trash and untrash; no permanent delete. */
  modify: 'https://www.googleapis.com/auth/gmail.modify',
  /** Drafts and sending only; accepted, never requested. */
  compose: 'https://www.googleapis.com/auth/gmail.compose',
  /** Sending only (no drafts); accepted, never requested. */
  send: 'https://www.googleapis.com/auth/gmail.send',
  /** Full access (includes permanent delete); accepted, never requested. */
  full: 'https://mail.google.com/',
  /** Signatures, filters and vacation replies. */
  settingsBasic: 'https://www.googleapis.com/auth/gmail.settings.basic',
} as const;

export const GOOGLE_SCOPES = {
  /** Calendars and events, read and write (calendar list included). */
  calendar: 'https://www.googleapis.com/auth/calendar',
  /** Read-only calendars; accepted, never requested. */
  calendarReadonly: 'https://www.googleapis.com/auth/calendar.readonly',
  contacts: 'https://www.googleapis.com/auth/contacts',
  /** Read-only contacts; accepted, never requested. */
  contactsReadonly: 'https://www.googleapis.com/auth/contacts.readonly',
  otherContacts: 'https://www.googleapis.com/auth/contacts.other.readonly',
  /** Workspace directory. */
  directory: 'https://www.googleapis.com/auth/directory.readonly',
} as const;

export const GRAPH_SCOPES = {
  read: 'https://graph.microsoft.com/Mail.Read',
  readWrite: 'https://graph.microsoft.com/Mail.ReadWrite',
  /** Sending (`POST /messages/{id}/send`); drafts need `Mail.ReadWrite`. */
  send: 'https://graph.microsoft.com/Mail.Send',
  readWriteShared: 'https://graph.microsoft.com/Mail.ReadWrite.Shared',
  sendShared: 'https://graph.microsoft.com/Mail.Send.Shared',
  user: 'https://graph.microsoft.com/User.Read',
  usersBasic: 'https://graph.microsoft.com/User.ReadBasic.All',
  offline: 'offline_access',
  /** Read-only calendars; accepted, never requested. */
  calendarsRead: 'https://graph.microsoft.com/Calendars.Read',
  calendarsReadWrite: 'https://graph.microsoft.com/Calendars.ReadWrite',
  calendarsReadWriteShared: 'https://graph.microsoft.com/Calendars.ReadWrite.Shared',
  /** Working hours, time zone and automatic replies. */
  mailboxSettings: 'https://graph.microsoft.com/MailboxSettings.ReadWrite',
  contacts: 'https://graph.microsoft.com/Contacts.ReadWrite',
  /** Read-only contacts; accepted, never requested. */
  contactsRead: 'https://graph.microsoft.com/Contacts.Read',
  /** Every user's full profile; accepted, never requested (`User.ReadBasic.All` is enough). */
  usersAll: 'https://graph.microsoft.com/User.Read.All',
  contactsShared: 'https://graph.microsoft.com/Contacts.ReadWrite.Shared',
  people: 'https://graph.microsoft.com/People.Read',
} as const;

/**
 * What a link requests: every scope the product needs, asked once so consent does not change
 * later. A capability is derived only from what was granted: a declined scope switches its
 * feature off, it never fails the link (only missing mail access does).
 */
export const REQUESTED_SCOPES: Record<Exclude<MailProvider, 'imap'>, readonly string[]> = {
  gmail: [
    GMAIL_SCOPES.modify,
    GMAIL_SCOPES.settingsBasic,
    GOOGLE_SCOPES.calendar,
    GOOGLE_SCOPES.contacts,
    GOOGLE_SCOPES.otherContacts,
    GOOGLE_SCOPES.directory,
  ],
  microsoft: [
    GRAPH_SCOPES.offline,
    GRAPH_SCOPES.user,
    GRAPH_SCOPES.usersBasic,
    GRAPH_SCOPES.readWrite,
    GRAPH_SCOPES.send,
    GRAPH_SCOPES.readWriteShared,
    GRAPH_SCOPES.sendShared,
    GRAPH_SCOPES.calendarsReadWrite,
    GRAPH_SCOPES.calendarsReadWriteShared,
    GRAPH_SCOPES.mailboxSettings,
    GRAPH_SCOPES.contacts,
    GRAPH_SCOPES.contactsShared,
    GRAPH_SCOPES.people,
  ],
};

/**
 * What "Connect calendar" requests for an account that declined calendar. Google adds the
 * calendar scope alone (incremental consent; `include_granted_scopes=true` keeps the mail
 * scopes in the new grant). Microsoft asks for the whole set again: a Graph refresh token
 * renews the scopes its authorization asked for, so a calendar-only grant would lose mail. The
 * consent screen shows only what is still missing.
 */
export const CALENDAR_CONSENT_SCOPES: Record<Exclude<MailProvider, 'imap'>, readonly string[]> = {
  gmail: [GOOGLE_SCOPES.calendar],
  microsoft: REQUESTED_SCOPES.microsoft,
};

/** A token response's or stored grant's `scope`: space-delimited, or already split. */
export type GrantedScopes = string | readonly string[] | null | undefined;

function scopeSet(scopes: GrantedScopes): Set<string> {
  const list = typeof scopes === 'string' ? scopes.split(/\s+/) : (scopes ?? []);
  const set = new Set<string>();
  for (const entry of list) {
    const lower = entry.trim().toLowerCase();
    if (!lower) continue;
    set.add(lower);
    // Microsoft reports Graph scopes with or without the resource prefix.
    if (lower.startsWith('https://graph.microsoft.com/')) {
      set.add(lower.slice('https://graph.microsoft.com/'.length));
    }
  }
  return set;
}

const GMAIL_WRITE = [GMAIL_SCOPES.modify, GMAIL_SCOPES.full].map((s) => s.toLowerCase());
const GMAIL_READ = [GMAIL_SCOPES.readonly.toLowerCase(), ...GMAIL_WRITE];
const GRAPH_WRITE = ['mail.readwrite'];
const GRAPH_READ = ['mail.read', ...GRAPH_WRITE];
const GMAIL_SEND = [
  GMAIL_SCOPES.modify,
  GMAIL_SCOPES.compose,
  GMAIL_SCOPES.send,
  GMAIL_SCOPES.full,
].map((s) => s.toLowerCase());
const GMAIL_DRAFTS = [GMAIL_SCOPES.modify, GMAIL_SCOPES.compose, GMAIL_SCOPES.full].map((s) =>
  s.toLowerCase(),
);
const GRAPH_SEND = ['mail.send'];

/**
 * Whether the granted scopes allow reading mail: the read-only set or the write set.
 * IMAP has no OAuth scopes and always answers true.
 */
export function hasReadScope(provider: MailProvider, scopes: GrantedScopes): boolean {
  if (provider === 'imap') return true;
  const granted = scopeSet(scopes);
  return (provider === 'gmail' ? GMAIL_READ : GRAPH_READ).some((scope) => granted.has(scope));
}

/**
 * Whether the granted scopes allow provider write-back (`capabilities.write`): Gmail
 * `gmail.modify` (or full access), Graph `Mail.ReadWrite`. A read-only grant stays valid for
 * reading and answers false here until the user re-links. A missing scope (`null`)
 * answers false: the grant cannot prove it. IMAP has no OAuth scopes and answers true (its
 * read-write select decides).
 */
export function hasWriteScope(provider: MailProvider, scopes: GrantedScopes): boolean {
  if (provider === 'imap') return true;
  const granted = scopeSet(scopes);
  return (provider === 'gmail' ? GMAIL_WRITE : GRAPH_WRITE).some((scope) => granted.has(scope));
}

/**
 * Whether the granted scopes allow sending (`capabilities.send`): Gmail `gmail.modify`,
 * `gmail.compose`, `gmail.send` or full access; Graph `Mail.Send`. A grant without them answers
 * false until the user re-consents. A missing scope answers false. IMAP has no OAuth
 * scopes and answers true (a configured, verified SMTP login decides).
 */
export function hasSendScope(provider: MailProvider, scopes: GrantedScopes): boolean {
  if (provider === 'imap') return true;
  const granted = scopeSet(scopes);
  return (provider === 'gmail' ? GMAIL_SEND : GRAPH_SEND).some((scope) => granted.has(scope));
}

/**
 * Whether the granted scopes allow provider drafts (`capabilities.draftSync = 'provider'`):
 * Gmail `gmail.modify`, `gmail.compose` or full access (not `gmail.send` alone); Graph
 * `Mail.ReadWrite`. IMAP answers true (its Drafts folder decides).
 */
export function hasDraftScope(provider: MailProvider, scopes: GrantedScopes): boolean {
  if (provider === 'imap') return true;
  const granted = scopeSet(scopes);
  return (provider === 'gmail' ? GMAIL_DRAFTS : GRAPH_WRITE).some((scope) => granted.has(scope));
}

const GOOGLE_CALENDAR_WRITE = [GOOGLE_SCOPES.calendar.toLowerCase()];
const GOOGLE_CALENDAR_READ = [GOOGLE_SCOPES.calendarReadonly.toLowerCase()];
const GRAPH_CALENDAR_WRITE = ['calendars.readwrite'];
const GRAPH_CALENDAR_READ = ['calendars.read'];

export type CalendarAccess = 'none' | 'read' | 'write';

/**
 * Calendar access the granted scopes allow: Google `calendar` (write) or `calendar.readonly`
 * (read); Graph `Calendars.ReadWrite` (write) or `Calendars.Read` (read). Narrower Google scopes
 * (`calendar.events` alone) cannot list calendars and answer `none`, as do the `.Shared` Graph
 * scopes alone (other people's calendars are out of scope). A missing scope (`null`) answers
 * `none`. IMAP has no calendar.
 */
export function hasCalendarScope(provider: MailProvider, scopes: GrantedScopes): CalendarAccess {
  if (provider === 'imap') return 'none';
  const granted = scopeSet(scopes);
  const [write, read] =
    provider === 'gmail'
      ? [GOOGLE_CALENDAR_WRITE, GOOGLE_CALENDAR_READ]
      : [GRAPH_CALENDAR_WRITE, GRAPH_CALENDAR_READ];
  if (write.some((scope) => granted.has(scope))) return 'write';
  if (read.some((scope) => granted.has(scope))) return 'read';
  return 'none';
}

/** `capabilities.calendar` for a mailbox. */
export interface CalendarCapability {
  read: boolean;
  write: boolean;
  conference: 'meet' | 'teams' | null;
  sendUpdatesChoice: boolean;
}

/**
 * `capabilities.calendar` from the granted scopes, or undefined when they allow no calendar.
 * Conference links need write access: Google Meet on Google. Microsoft answers null here: Teams
 * exists only for work and school accounts, and the grant does not say which kind this is (no
 * tenant id without an ID token), so each calendar's own capabilities
 * (`allowedOnlineMeetingProviders`) decide. Only a writer chooses whether Google emails guests;
 * Graph always does.
 */
export function calendarCapability(
  provider: MailProvider,
  scopes: GrantedScopes,
): CalendarCapability | undefined {
  const access = hasCalendarScope(provider, scopes);
  if (access === 'none') return undefined;
  const write = access === 'write';
  return {
    read: true,
    write,
    conference: write && provider === 'gmail' ? 'meet' : null,
    sendUpdatesChoice: write && provider === 'gmail',
  };
}

/**
 * Whether a provider error says the grant lacks calendar scopes (the user declined or revoked
 * calendar alone): the account's calendar switches off, its mail keeps working. Calendar
 * adapters mark such errors with `scope: 'calendar'`.
 */
export function isCalendarScopeRefusal(error: unknown): boolean {
  return (
    error instanceof ProviderError &&
    error.code === 'auth_revoked' &&
    (error as { scope?: unknown }).scope === 'calendar'
  );
}

/** Which contact photo sources a grant allows. */
export interface ContactSources {
  /** The user's own contacts (Google `contacts`/`contacts.readonly`, Graph `Contacts.Read*`). */
  contacts: boolean;
  /** Google other contacts (`contacts.other.readonly`); Graph has none. */
  otherContacts: boolean;
  /**
   * The organization's directory: Google `directory.readonly` (Workspace accounts only),
   * Graph `User.ReadBasic.All` or `User.Read.All` (work and school accounts only).
   */
  directory: boolean;
}

const GOOGLE_CONTACTS = [GOOGLE_SCOPES.contacts, GOOGLE_SCOPES.contactsReadonly].map((s) =>
  s.toLowerCase(),
);
const GRAPH_CONTACTS = ['contacts.read', 'contacts.readwrite'];
const GRAPH_DIRECTORY = ['user.readbasic.all', 'user.read.all'];

/** The contact photo sources the granted scopes allow. IMAP has none. */
export function contactSources(provider: MailProvider, scopes: GrantedScopes): ContactSources {
  if (provider === 'imap') return { contacts: false, otherContacts: false, directory: false };
  const granted = scopeSet(scopes);
  const any = (list: readonly string[]) => list.some((scope) => granted.has(scope));
  if (provider === 'gmail') {
    return {
      contacts: any(GOOGLE_CONTACTS),
      otherContacts: granted.has(GOOGLE_SCOPES.otherContacts.toLowerCase()),
      directory: granted.has(GOOGLE_SCOPES.directory.toLowerCase()),
    };
  }
  return { contacts: any(GRAPH_CONTACTS), otherContacts: false, directory: any(GRAPH_DIRECTORY) };
}

/**
 * `capabilities.contacts`: whether the grant lets contact photos show. Google: a contacts or
 * other-contacts scope; Graph: `Contacts.Read` or `Contacts.ReadWrite`. A grant without those
 * scopes answers false (the UI offers a reconnect), as does a missing scope. The
 * directory scope alone does not count: Graph grants have long carried `User.ReadBasic.All`. IMAP
 * answers false.
 */
export function hasContactsScope(provider: MailProvider, scopes: GrantedScopes): boolean {
  const sources = contactSources(provider, scopes);
  return sources.contacts || sources.otherContacts;
}

/**
 * `capabilities.autoReplies`: whether the grant lets the app read and change automatic replies.
 * Gmail `gmail.settings.basic` (vacation settings); Graph `MailboxSettings.ReadWrite`
 * (`automaticRepliesSetting`). A missing scope answers false. IMAP has no automatic replies.
 */
export function hasAutoReplyScope(provider: MailProvider, scopes: GrantedScopes): boolean {
  if (provider === 'imap') return false;
  const granted = scopeSet(scopes);
  return provider === 'gmail'
    ? granted.has(GMAIL_SCOPES.settingsBasic.toLowerCase())
    : granted.has('mailboxsettings.readwrite');
}

/**
 * `capabilities.contactsWrite`: whether the grant lets the app create and edit the user's own
 * contacts. Google `contacts` (not `contacts.readonly`); Graph `Contacts.ReadWrite` (not
 * `Contacts.Read`). A missing scope answers false. IMAP has no contacts.
 */
export function hasContactWriteScope(provider: MailProvider, scopes: GrantedScopes): boolean {
  if (provider === 'imap') return false;
  const granted = scopeSet(scopes);
  return provider === 'gmail'
    ? granted.has(GOOGLE_SCOPES.contacts.toLowerCase())
    : granted.has('contacts.readwrite');
}

/**
 * `capabilities.calendarManage`: whether the grant lets the app create, rename and delete the
 * user's calendars. Google `calendar` (calendars, not just events); Graph `Calendars.ReadWrite`.
 * Read-only grants answer false. IMAP answers false (CalDAV calendars are not created here).
 */
export function hasCalendarManageScope(provider: MailProvider, scopes: GrantedScopes): boolean {
  return hasCalendarScope(provider, scopes) === 'write';
}

/** Gmail API quota units per call (per user: 250 per second). */
export const GMAIL_QUOTA_UNITS = {
  batchModify: 50,
  modify: 5,
  trash: 5,
  untrash: 5,
  get: 5,
} as const;

/**
 * Gmail writes to at most this many messages go as one request per message (`messages.modify`,
 * `trash`, `untrash`: 5 units each) instead of `batchModify` (50 units): never more quota than
 * one `batchModify`, a tenth of it for a single message.
 */
export const GMAIL_SMALL_SET_LIMIT = GMAIL_QUOTA_UNITS.batchModify / GMAIL_QUOTA_UNITS.modify;

/** Largest total attachment size per message the product allows (`capabilities.maxAttachmentBytes`). */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** Gmail uploads up to this size go as one `uploadType=multipart` request; larger ones resumable. */
export const GMAIL_MULTIPART_UPLOAD_LIMIT = 5 * 1024 * 1024;
/** Gmail's API ceiling for one raw message. */
export const GMAIL_MAX_RAW_BYTES = 35 * 1024 * 1024;
/** Graph attachments under this size go inline as `fileAttachment` (a JSON request stays under 4 MB). */
export const GRAPH_SMALL_ATTACHMENT_LIMIT = 3_000_000;
/** Graph upload sessions take attachments up to this size. */
export const GRAPH_MAX_ATTACHMENT_BYTES = 150 * 1024 * 1024;
/** Bytes per Graph upload-session range: under 4 MB, a multiple of 320 KiB. */
export const GRAPH_UPLOAD_CHUNK_BYTES = 12 * 320 * 1024;

/** Gmail `messages.batchModify` accepts at most this many IDs. */
export const GMAIL_BATCH_MODIFY_LIMIT = 1000;
/** Calls per Gmail HTTP batch request (the API allows 100; Google advises 50). */
export const GMAIL_HTTP_BATCH_LIMIT = 50;
/** Sub-requests per Graph JSON batch. */
export const GRAPH_JSON_BATCH_LIMIT = 20;

export interface WriteCost {
  /**
   * Provider quota units: Gmail API units (5 per message for sets of up to
   * `GMAIL_SMALL_SET_LIMIT`, else batchModify 50 per ≤ 1000 IDs, trash/untrash 5 per message); Graph one per sub-request (Graph throttles each batched request individually);
   * IMAP one per op.
   */
  units: number;
  /** HTTP requests (Gmail and Graph batches count once) or IMAP commands, roughly. */
  requests: number;
}

function uniqueTargets(op: WriteOp): number {
  return new Set(op.targets.map((t) => t.providerMessageId)).size;
}

/** The cost of `applyChanges(ops)`, for a token bucket; matches what the adapters send. */
export function writeCost(provider: MailProvider, ops: readonly WriteOp[]): WriteCost {
  let units = 0;
  let requests = 0;
  let graphItems = 0;
  for (const op of ops) {
    const n = uniqueTargets(op);
    if (n === 0) continue;
    if (provider === 'imap') {
      units += 1;
      requests += 1;
    } else if (provider === 'microsoft') {
      graphItems += n;
    } else if (n <= GMAIL_SMALL_SET_LIMIT) {
      // One request per message (`modify`, `trash` or `untrash`).
      units += GMAIL_QUOTA_UNITS.modify * n;
      requests += n;
    } else if (op.kind === 'trash' || op.kind === 'untrash') {
      units += GMAIL_QUOTA_UNITS.trash * n;
      requests += Math.ceil(n / GMAIL_HTTP_BATCH_LIMIT);
    } else {
      const calls = Math.ceil(n / GMAIL_BATCH_MODIFY_LIMIT);
      units += GMAIL_QUOTA_UNITS.batchModify * calls;
      requests += calls;
    }
  }
  if (provider === 'microsoft') {
    units = graphItems;
    requests = Math.ceil(graphItems / GRAPH_JSON_BATCH_LIMIT);
  }
  return { units, requests };
}

/** The cost of `getWriteState` for `count` messages. */
export function writeStateCost(provider: MailProvider, count: number): WriteCost {
  if (count <= 0) return { units: 0, requests: 0 };
  if (provider === 'imap') return { units: 1, requests: 1 };
  if (provider === 'microsoft') {
    return { units: count, requests: Math.ceil(count / GRAPH_JSON_BATCH_LIMIT) };
  }
  return {
    units: GMAIL_QUOTA_UNITS.get * count,
    requests: Math.ceil(count / GMAIL_HTTP_BATCH_LIMIT),
  };
}
