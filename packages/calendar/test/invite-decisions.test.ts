// SPDX-License-Identifier: AGPL-3.0-only

// Verification and the invite card's decisions as pure functions: every reason, and what each
// state may offer (provider-status-only Updated/Cancelled/Remove; iMIP only for verified
// REQUESTs from raw-MIME mailboxes that can send).
import type { MailboxCapabilities } from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import {
  ImipReplyError,
  decideInvite,
  eventRespondPayload,
  imipReplyRequest,
  verifyInvite,
  type InviteRow,
  type LoadedInvite,
} from '../src/index.ts';
import type { EventRow } from '../src/entities.ts';

describe('verifyInvite', () => {
  const base = {
    method: 'REQUEST' as const,
    fromAuthenticated: true,
    from: 'Olga@Example.com',
    organizer: 'olga@example.com',
  };

  it('is verified when From authenticated and is the organizer (case-insensitive)', () => {
    expect(verifyInvite(base)).toEqual({ verified: true, reasons: [] });
  });

  it('names every failed check', () => {
    expect(verifyInvite({ ...base, fromAuthenticated: null }).reasons).toEqual([
      'unauthenticated_from',
    ]);
    expect(verifyInvite({ ...base, fromAuthenticated: false }).reasons).toEqual([
      'unauthenticated_from',
    ]);
    expect(verifyInvite({ ...base, from: 'mallory@example.net' }).reasons).toEqual([
      'organizer_not_sender',
    ]);
    expect(verifyInvite({ ...base, organizer: null }).reasons).toEqual(['organizer_not_sender']);
    expect(
      verifyInvite({ ...base, linked: true, linkedOrganizer: { email: 'boss@example.com' } })
        .reasons,
    ).toEqual(['organizer_mismatch']);
    expect(verifyInvite({ ...base, linked: true, linkedOrganizer: null }).reasons).toEqual([
      'organizer_mismatch',
    ]);
    expect(
      verifyInvite({
        method: 'REQUEST',
        fromAuthenticated: false,
        from: 'a@x.example',
        organizer: 'b@y.example',
        linked: true,
        linkedOrganizer: { email: 'c@z.example' },
      }).reasons,
    ).toEqual(['unauthenticated_from', 'organizer_not_sender', 'organizer_mismatch']);
  });

  it('checks a REPLY against its one attendee, not the organizer', () => {
    const reply = { ...base, method: 'REPLY' as const, from: 'bob@example.com' };
    expect(verifyInvite({ ...reply, attendees: [{ email: 'bob@example.com' }] }).verified).toBe(
      true,
    );
    expect(verifyInvite({ ...reply, attendees: [{ email: 'eve@example.com' }] }).verified).toBe(
      false,
    );
    expect(
      verifyInvite({
        ...reply,
        attendees: [{ email: 'bob@example.com' }, { email: 'eve@example.com' }],
      }).verified,
    ).toBe(false);
  });
});

const CAPS: MailboxCapabilities = {
  multiLabel: true,
  categories: false,
  folders: false,
  serverSearch: true,
  write: true,
  send: true,
};

function invite(overrides: Partial<InviteRow> = {}): InviteRow {
  return {
    id: newId('civ'),
    organizationId: newId('org'),
    mailboxId: newId('mbx'),
    messageId: newId('msg'),
    state: 'parsed',
    method: 'REQUEST',
    uid: 'uid@example.com',
    recurrenceId: null,
    sequence: 0,
    dtstamp: null,
    organizer: { email: 'olga@example.com', name: 'Olga', self: false },
    summary: 'Planning',
    location: null,
    startAt: new Date('2026-11-10T15:00:00Z'),
    endAt: new Date('2026-11-10T16:00:00Z'),
    startDate: null,
    endDate: null,
    timeZone: null,
    attendees: [],
    selfResponse: 'needsAction',
    repliedResponse: null,
    verified: true,
    unverifiedReasons: [],
    eventId: null,
    revision: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function loaded(
  row: InviteRow,
  options: {
    linked?: Partial<EventRow> | null;
    provider?: 'gmail' | 'microsoft' | 'imap';
    send?: boolean;
    hasEarlier?: boolean;
    cancelledByMail?: boolean;
  } = {},
): LoadedInvite {
  return {
    invite: row,
    mailbox: {
      provider: options.provider ?? 'gmail',
      capabilities: { ...CAPS, send: options.send ?? true },
      address: 'me@example.org',
    } as LoadedInvite['mailbox'],
    message: { from: 'olga@example.com', fromAuthenticated: true, rfcMessageId: null },
    linked: options.linked
      ? ({
          id: newId('cev'),
          status: 'confirmed',
          selfResponse: 'needsAction',
          organizer: { email: 'olga@example.com', name: null, self: false },
          kind: 'single',
          ...options.linked,
        } as EventRow)
      : null,
    linkedCalendar: null,
    hasEarlier: options.hasEarlier ?? false,
    cancelledByMail: options.cancelledByMail ?? false,
  };
}

const ALL = { imip: true };

describe('decideInvite', () => {
  it('answers through the linked event, for verified and unverified invites alike', () => {
    for (const verified of [true, false]) {
      expect(decideInvite(loaded(invite({ verified }), { linked: {} }), ALL)).toEqual({
        state: 'invitation',
        respond: 'event',
        respondRefusal: null,
        remove: false,
      });
    }
    // As the respond command: the organizer of the linked event does not answer it.
    expect(
      decideInvite(
        loaded(invite(), {
          linked: { organizer: { email: 'me@example.org', name: null, self: true } },
        }),
        ALL,
      ),
    ).toMatchObject({ respond: null, respondRefusal: 'not_invited' });
    expect(decideInvite(loaded(invite(), { linked: { selfResponse: null } }), ALL)).toMatchObject({
      respond: null,
      respondRefusal: 'not_invited',
    });
  });

  it('answers by iMIP only for verified REQUESTs the user is invited to, from a sending mailbox', () => {
    expect(decideInvite(loaded(invite()), ALL).respond).toBe('imip');
    expect(decideInvite(loaded(invite(), { provider: 'imap' }), ALL).respond).toBe('imip');
    const refusals: Array<[LoadedInvite, string]> = [
      [loaded(invite({ verified: false })), 'unverified'],
      [loaded(invite({ selfResponse: null })), 'not_invited'],
      [loaded(invite(), { provider: 'microsoft' }), 'cannot_send'],
      [loaded(invite(), { send: false }), 'cannot_send'],
      [loaded(invite(), { cancelledByMail: true }), 'cancelled'],
      [loaded(invite({ method: 'CANCEL' })), 'not_a_request'],
      [loaded(invite({ method: 'PUBLISH' })), 'not_a_request'],
      [loaded(invite({ state: 'unreadable' })), 'unreadable'],
    ];
    for (const [input, reason] of refusals) {
      expect(decideInvite(input, ALL)).toMatchObject({ respond: null, respondRefusal: reason });
    }
    expect(decideInvite(loaded(invite()), { ...ALL, imip: false }).respondRefusal).toBe(
      'cannot_send',
    );
  });

  it('shows Cancelled and Remove only for verified invites whose provider event is cancelled', () => {
    const cancelled = { status: 'cancelled' as const };
    expect(decideInvite(loaded(invite(), { linked: cancelled }), ALL)).toEqual({
      state: 'cancelled',
      respond: null,
      respondRefusal: 'cancelled',
      remove: true,
    });
    expect(
      decideInvite(loaded(invite({ verified: false }), { linked: cancelled }), ALL),
    ).toMatchObject({
      state: 'invitation',
      remove: false,
    });
    // A cancelled meeting the user organizes is not "removed" by them.
    expect(
      decideInvite(
        loaded(invite(), {
          linked: { ...cancelled, organizer: { email: 'me@example.org', name: null, self: true } },
        }),
        ALL,
      ).remove,
    ).toBe(false);
    // The mail's own CANCEL with a live provider event: nothing cancelled.
    expect(decideInvite(loaded(invite({ method: 'CANCEL' }), { linked: {} }), ALL)).toMatchObject({
      state: 'invitation',
      remove: false,
    });
  });

  it('shows Updated only for verified, linked REQUESTs with an earlier one', () => {
    expect(
      decideInvite(loaded(invite({ sequence: 2 }), { linked: {}, hasEarlier: true }), ALL).state,
    ).toBe('updated');
    expect(
      decideInvite(loaded(invite({ verified: false }), { linked: {}, hasEarlier: true }), ALL)
        .state,
    ).toBe('invitation');
    expect(decideInvite(loaded(invite(), { hasEarlier: true }), ALL).state).toBe('invitation');
  });

  it('names REPLY, COUNTER and PUBLISH', () => {
    expect(decideInvite(loaded(invite({ method: 'REPLY' })), ALL).state).toBe('reply');
    expect(decideInvite(loaded(invite({ method: 'COUNTER' })), ALL).state).toBe('counter');
    expect(decideInvite(loaded(invite({ method: 'PUBLISH' })), ALL).state).toBe('published');
  });
});

describe('eventRespondPayload', () => {
  const answer = { inviteId: newId('civ'), response: 'accepted' as const };

  it('answers the series as a whole even when the mail names an occurrence', () => {
    const payload = eventRespondPayload(
      loaded(invite({ recurrenceId: '2026-11-17T15:00:00.000Z' }), { linked: { kind: 'master' } }),
      answer,
    );
    expect(payload).toMatchObject({ scope: 'all', sendResponse: true });
    expect(payload).not.toHaveProperty('instanceKey');
  });

  it('answers the occurrence row the card showed', () => {
    const occurrence = loaded(invite({ recurrenceId: '2026-11-17T15:00:00.000Z' }), {
      linked: {
        kind: 'exception',
        originalStartAt: new Date('2026-11-17T15:00:00Z'),
        originalStartDate: null,
      },
    });
    const payload = eventRespondPayload(occurrence, answer);
    expect(payload).toEqual({
      eventId: occurrence.linked!.id,
      instanceKey: `${occurrence.linked!.id}:2026-11-17T15:00:00.000Z`,
      scope: 'this',
      response: 'accepted',
      sendResponse: true,
    });
  });
});

describe('imipReplyRequest', () => {
  const user = { email: 'me@example.org', name: 'Me' };
  const now = new Date('2026-11-04T12:00:00Z');

  it('goes To the organizer from the user, with the reply content', () => {
    const request = imipReplyRequest(invite({ sequence: 3 }), user, 'accepted', 'Yes', now);
    expect(request).toMatchObject({
      to: { email: 'olga@example.com', name: 'Olga' },
      from: user,
      subject: 'Accepted: Planning',
      icalEvent: { method: 'REPLY' },
    });
    expect(request.text).toBe('Me <me@example.org> has accepted "Planning".\n\nYes');
    expect(request.icalEvent.content).toContain('\r\nSEQUENCE:3\r\n');
  });

  it('refuses anything but a verified, parsed REQUEST with a UID and organizer', () => {
    // Refusals a command stores and the client reads (a conflict with a reason), not crashes.
    const refusals: Array<[InviteRow, string]> = [
      [invite({ verified: false }), 'unverified'],
      [invite({ state: 'unreadable' }), 'unreadable'],
      [invite({ method: 'CANCEL' }), 'not_a_request'],
      [invite({ uid: null }), 'unreadable'],
      [invite({ organizer: null }), 'unreadable'],
    ];
    for (const [row, reason] of refusals) {
      expect(() => imipReplyRequest(row, user, 'accepted', null, now)).toThrow(
        expect.objectContaining({ code: 'conflict', details: { reason } }),
      );
    }
    // A stored value the builder cannot write safely: refused by the builder.
    expect(() =>
      imipReplyRequest(
        invite({ uid: 'x\r\nATTENDEE:mailto:victim@example.com' }),
        user,
        'accepted',
        null,
        now,
      ),
    ).toThrow(ImipReplyError);
  });
});
