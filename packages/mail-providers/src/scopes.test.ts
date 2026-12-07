// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { ProviderError, type WriteOp } from './adapter.ts';
import {
  CALENDAR_CONSENT_SCOPES,
  GMAIL_SCOPES,
  GOOGLE_SCOPES,
  GRAPH_SCOPES,
  REQUESTED_SCOPES,
  calendarCapability,
  contactSources,
  hasCalendarScope,
  hasAutoReplyScope,
  hasCalendarManageScope,
  hasContactWriteScope,
  hasContactsScope,
  hasDraftScope,
  isCalendarScopeRefusal,
  hasReadScope,
  hasSendScope,
  hasWriteScope,
  writeCost,
  writeStateCost,
} from './scopes.ts';

/** A write op without its id (distributes over the union). */
type OpInput = WriteOp extends infer T ? (T extends WriteOp ? Omit<T, 'id'> : never) : never;

const targets = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ providerMessageId: `m${i}` }));

describe('grant scopes', () => {
  it('derives automatic replies, contact writing and calendar management from the grant', () => {
    expect(hasAutoReplyScope('gmail', REQUESTED_SCOPES.gmail)).toBe(true);
    expect(hasAutoReplyScope('microsoft', REQUESTED_SCOPES.microsoft)).toBe(true);
    expect(hasAutoReplyScope('gmail', [GMAIL_SCOPES.modify])).toBe(false);
    expect(hasAutoReplyScope('microsoft', 'Mail.ReadWrite')).toBe(false);
    expect(hasAutoReplyScope('microsoft', 'MailboxSettings.ReadWrite')).toBe(true);
    expect(hasAutoReplyScope('imap', REQUESTED_SCOPES.gmail)).toBe(false);

    expect(hasContactWriteScope('gmail', REQUESTED_SCOPES.gmail)).toBe(true);
    expect(hasContactWriteScope('microsoft', REQUESTED_SCOPES.microsoft)).toBe(true);
    expect(hasContactWriteScope('gmail', [GOOGLE_SCOPES.contactsReadonly])).toBe(false);
    expect(hasContactWriteScope('microsoft', [GRAPH_SCOPES.contactsRead])).toBe(false);
    expect(hasContactWriteScope('gmail', null)).toBe(false);
    expect(hasContactWriteScope('imap', REQUESTED_SCOPES.gmail)).toBe(false);

    expect(hasCalendarManageScope('gmail', REQUESTED_SCOPES.gmail)).toBe(true);
    expect(hasCalendarManageScope('microsoft', REQUESTED_SCOPES.microsoft)).toBe(true);
    expect(hasCalendarManageScope('gmail', [GOOGLE_SCOPES.calendarReadonly])).toBe(false);
    expect(hasCalendarManageScope('microsoft', [GRAPH_SCOPES.calendarsRead])).toBe(false);
    expect(hasCalendarManageScope('imap', REQUESTED_SCOPES.gmail)).toBe(false);
  });

  it('derives the contacts capability and photo sources from the grant', () => {
    expect(hasContactsScope('gmail', REQUESTED_SCOPES.gmail)).toBe(true);
    expect(hasContactsScope('microsoft', REQUESTED_SCOPES.microsoft)).toBe(true);
    expect(contactSources('gmail', REQUESTED_SCOPES.gmail)).toEqual({
      contacts: true,
      otherContacts: true,
      directory: true,
    });
    expect(contactSources('microsoft', REQUESTED_SCOPES.microsoft)).toEqual({
      contacts: true,
      otherContacts: false,
      directory: true,
    });
    // Grants without the contacts scopes.
    expect(hasContactsScope('gmail', [GMAIL_SCOPES.modify, GOOGLE_SCOPES.calendar])).toBe(false);
    expect(hasContactsScope('microsoft', 'Mail.ReadWrite User.Read User.ReadBasic.All')).toBe(
      false,
    );
    expect(hasContactsScope('gmail', GOOGLE_SCOPES.contactsReadonly)).toBe(true);
    expect(hasContactsScope('microsoft', [GRAPH_SCOPES.contactsRead])).toBe(true);
    expect(hasContactsScope('gmail', null)).toBe(false);
    expect(hasContactsScope('imap', REQUESTED_SCOPES.gmail)).toBe(false);
  });

  it("requests the whole product's scope set for new links", () => {
    expect(REQUESTED_SCOPES.gmail).toEqual([
      'https://www.googleapis.com/auth/gmail.modify',
      'https://www.googleapis.com/auth/gmail.settings.basic',
      'https://www.googleapis.com/auth/calendar',
      'https://www.googleapis.com/auth/contacts',
      'https://www.googleapis.com/auth/contacts.other.readonly',
      'https://www.googleapis.com/auth/directory.readonly',
    ]);
    // The 13 delegated Graph scopes; sending: Gmail's modify scope covers it, Graph needs
    // Mail.Send.
    expect(
      REQUESTED_SCOPES.microsoft.map((scope) => scope.replace('https://graph.microsoft.com/', '')),
    ).toEqual([
      'offline_access',
      'User.Read',
      'User.ReadBasic.All',
      'Mail.ReadWrite',
      'Mail.Send',
      'Mail.ReadWrite.Shared',
      'Mail.Send.Shared',
      'Calendars.ReadWrite',
      'Calendars.ReadWrite.Shared',
      'MailboxSettings.ReadWrite',
      'Contacts.ReadWrite',
      'Contacts.ReadWrite.Shared',
      'People.Read',
    ]);
    // The full set grants every capability.
    for (const provider of ['gmail', 'microsoft'] as const) {
      const all = REQUESTED_SCOPES[provider];
      expect(hasWriteScope(provider, all)).toBe(true);
      expect(hasSendScope(provider, all)).toBe(true);
      expect(hasCalendarScope(provider, all)).toBe('write');
    }
  });

  it('asks only for calendar on Google "Connect calendar", the whole set on Microsoft', () => {
    expect(CALENDAR_CONSENT_SCOPES.gmail).toEqual([GOOGLE_SCOPES.calendar]);
    expect(CALENDAR_CONSENT_SCOPES.microsoft).toEqual(REQUESTED_SCOPES.microsoft);
  });

  it('derives calendar access from the granted scopes only', () => {
    expect(hasCalendarScope('gmail', `${GMAIL_SCOPES.modify} ${GOOGLE_SCOPES.calendar}`)).toBe(
      'write',
    );
    expect(hasCalendarScope('gmail', [GOOGLE_SCOPES.calendarReadonly])).toBe('read');
    // Granular consent: calendar unticked, mail kept.
    const declined = REQUESTED_SCOPES.gmail.filter((scope) => scope !== GOOGLE_SCOPES.calendar);
    expect(hasCalendarScope('gmail', declined)).toBe('none');
    expect(hasWriteScope('gmail', declined)).toBe(true);
    expect(hasCalendarScope('gmail', 'https://www.googleapis.com/auth/calendar.events')).toBe(
      'none',
    );
    expect(hasCalendarScope('microsoft', 'offline_access Calendars.ReadWrite')).toBe('write');
    expect(hasCalendarScope('microsoft', [GRAPH_SCOPES.calendarsRead])).toBe('read');
    expect(hasCalendarScope('microsoft', 'calendars.readwrite.shared mail.readwrite')).toBe('none');
    expect(hasCalendarScope('gmail', null)).toBe('none');
    expect(hasCalendarScope('imap', REQUESTED_SCOPES.gmail)).toBe('none');
  });

  it('builds capabilities.calendar per provider', () => {
    expect(calendarCapability('gmail', [GOOGLE_SCOPES.calendar])).toEqual({
      read: true,
      write: true,
      conference: 'meet',
      sendUpdatesChoice: true,
    });
    expect(calendarCapability('gmail', [GOOGLE_SCOPES.calendarReadonly])).toEqual({
      read: true,
      write: false,
      conference: null,
      sendUpdatesChoice: false,
    });
    expect(calendarCapability('microsoft', 'Calendars.ReadWrite')).toEqual({
      read: true,
      write: true,
      // Teams only on work and school accounts; per-calendar capabilities decide.
      conference: null,
      sendUpdatesChoice: false,
    });
    expect(calendarCapability('gmail', [GMAIL_SCOPES.modify])).toBeUndefined();
    expect(calendarCapability('imap', null)).toBeUndefined();
  });

  it('recognizes a calendar scope refusal, not other auth errors', () => {
    const scoped = Object.assign(new ProviderError('auth_revoked', 'insufficient'), {
      scope: 'calendar' as const,
    });
    expect(isCalendarScopeRefusal(scoped)).toBe(true);
    expect(isCalendarScopeRefusal(new ProviderError('auth_revoked', 'revoked'))).toBe(false);
    const expired = Object.assign(new ProviderError('auth_expired', 'expired'), {
      scope: 'calendar' as const,
    });
    expect(isCalendarScopeRefusal(expired)).toBe(false);
    expect(isCalendarScopeRefusal(new Error('x'))).toBe(false);
  });

  it('derives sending and provider drafts from the grant', () => {
    for (const scope of [
      GMAIL_SCOPES.modify,
      GMAIL_SCOPES.compose,
      GMAIL_SCOPES.send,
      GMAIL_SCOPES.full,
    ]) {
      expect(hasSendScope('gmail', `openid ${scope}`), scope).toBe(true);
    }
    expect(hasSendScope('gmail', GMAIL_SCOPES.readonly)).toBe(false);
    expect(hasDraftScope('gmail', GMAIL_SCOPES.send)).toBe(false);
    expect(hasDraftScope('gmail', GMAIL_SCOPES.compose)).toBe(true);
    expect(hasSendScope('microsoft', 'offline_access Mail.ReadWrite')).toBe(false);
    expect(hasSendScope('microsoft', 'mail.send')).toBe(true);
    expect(hasSendScope('microsoft', [GRAPH_SCOPES.send])).toBe(true);
    expect(hasDraftScope('microsoft', 'Mail.Send')).toBe(false);
    expect(hasSendScope('gmail', null)).toBe(false);
    expect(hasSendScope('imap', null)).toBe(true);
  });

  it('accepts read-only and write grants for reading', () => {
    expect(hasReadScope('gmail', GMAIL_SCOPES.readonly)).toBe(true);
    expect(hasReadScope('gmail', [GMAIL_SCOPES.modify])).toBe(true);
    expect(hasReadScope('gmail', 'openid email')).toBe(false);
    expect(hasReadScope('microsoft', 'Mail.Read User.Read')).toBe(true);
    expect(hasReadScope('microsoft', 'https://graph.microsoft.com/Mail.ReadWrite')).toBe(true);
    expect(hasReadScope('microsoft', 'User.Read')).toBe(false);
    expect(hasReadScope('imap', null)).toBe(true);
  });

  it('allows writes only with the write scopes', () => {
    expect(hasWriteScope('gmail', `${GMAIL_SCOPES.readonly} openid`)).toBe(false);
    expect(hasWriteScope('gmail', `openid ${GMAIL_SCOPES.modify}`)).toBe(true);
    expect(hasWriteScope('gmail', GMAIL_SCOPES.full)).toBe(true);
    expect(hasWriteScope('microsoft', 'offline_access Mail.Read User.Read')).toBe(false);
    expect(hasWriteScope('microsoft', 'offline_access mail.readwrite')).toBe(true);
    expect(hasWriteScope('microsoft', ['https://graph.microsoft.com/Mail.ReadWrite'])).toBe(true);
    expect(hasWriteScope('gmail', null)).toBe(false);
    expect(hasWriteScope('microsoft', undefined)).toBe(false);
    expect(hasWriteScope('imap', null)).toBe(true);
  });
});

describe('write cost', () => {
  const op = (value: OpInput) => ({ ...value, id: 'op' });

  it('charges Gmail 50 units per batchModify of up to 1000 and 5 per trash', () => {
    expect(
      writeCost('gmail', [op({ kind: 'set_flags', targets: targets(1001), unread: false })]),
    ).toEqual({ units: 100, requests: 2 });
    expect(writeCost('gmail', [op({ kind: 'trash', targets: targets(60) })])).toEqual({
      units: 300,
      requests: 2,
    });
    expect(writeStateCost('gmail', 3)).toEqual({ units: 15, requests: 1 });
  });

  it('charges Gmail 5 units per message for sets of up to 10 (one request each)', () => {
    expect(
      writeCost('gmail', [op({ kind: 'set_flags', targets: targets(1), unread: false })]),
    ).toEqual({ units: 5, requests: 1 });
    expect(
      writeCost('gmail', [op({ kind: 'set_flags', targets: targets(10), unread: false })]),
    ).toEqual({ units: 50, requests: 10 });
    expect(
      writeCost('gmail', [op({ kind: 'set_flags', targets: targets(11), unread: false })]),
    ).toEqual({ units: 50, requests: 1 });
    expect(writeCost('gmail', [op({ kind: 'trash', targets: targets(3) })])).toEqual({
      units: 15,
      requests: 3,
    });
  });

  it('charges Graph per sub-request, batched by 20', () => {
    const ops = [
      op({ kind: 'set_flags', targets: targets(15), starred: true }),
      op({
        kind: 'move',
        targets: targets(10),
        fromFolderProviderId: 'a',
        toFolderProviderId: 'b',
      }),
    ];
    expect(writeCost('microsoft', ops)).toEqual({ units: 25, requests: 2 });
    expect(writeStateCost('microsoft', 21)).toEqual({ units: 21, requests: 2 });
  });
});
