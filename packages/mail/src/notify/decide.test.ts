// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  decideNewMail,
  inQuietHours,
  newMailData,
  type DecisionContext,
  type NewMailCandidate,
} from './decide.ts';

const base: NewMailCandidate = {
  incremental: true,
  arrival: true,
  outbound: false,
  draft: false,
  unread: true,
  inInbox: true,
  mailboxId: 'mbx_a',
  senderBlocked: false,
  senderVip: false,
  screen: null,
};
const noon = new Date('2026-11-03T12:00:00Z');
const context: DecisionContext = {
  settings: { enabled: true, quietHours: null, mailboxes: {} },
  holdActive: false,
  now: noon,
};

describe('new-mail decision table', () => {
  it.each<[string, Partial<NewMailCandidate>, Partial<DecisionContext>, string | true]>([
    ['notifies new inbound unread Inbox mail', {}, {}, true],
    ['backfill and reconcile listings are silent', { incremental: false }, {}, 'not_incremental'],
    ['a known message is silent', { arrival: false }, {}, 'not_new'],
    ['own mail is silent', { outbound: true }, {}, 'outbound'],
    ['drafts are silent', { draft: true }, {}, 'draft'],
    ['read mail is silent', { unread: false }, {}, 'read'],
    ['mail outside Inbox is silent', { inInbox: false }, {}, 'not_inbox'],
    [
      'notifications off',
      {},
      { settings: { enabled: false, quietHours: null, mailboxes: {} } },
      'disabled',
    ],
    ['blocked senders are silent', { senderBlocked: true }, {}, 'blocked'],
    ['blocked VIP is still silent', { senderBlocked: true, senderVip: true }, {}, 'blocked'],
    ['screened (pending) threads are silent', { screen: 'pending' }, {}, 'screened'],
    ['screened (blocked) threads are silent', { screen: 'blocked' }, {}, 'screened'],
    [
      'mailbox policy none',
      { senderVip: true },
      { settings: { enabled: true, quietHours: null, mailboxes: { mbx_a: 'none' } } },
      'mailbox_off',
    ],
    [
      'mailbox policy vip, sender not VIP',
      {},
      { settings: { enabled: true, quietHours: null, mailboxes: { mbx_a: 'vip' } } },
      'not_vip',
    ],
    [
      'mailbox policy vip, VIP sender',
      { senderVip: true },
      { settings: { enabled: true, quietHours: null, mailboxes: { mbx_a: 'vip' } } },
      true,
    ],
    [
      'other mailbox policies do not apply',
      {},
      { settings: { enabled: true, quietHours: null, mailboxes: { mbx_b: 'none' } } },
      true,
    ],
    ['check-ins hold new mail (summary later)', {}, { holdActive: true }, 'held'],
    ['VIP passes the hold', { senderVip: true }, { holdActive: true }, true],
    [
      'quiet hours silence everyone, VIP included',
      { senderVip: true },
      {
        settings: {
          enabled: true,
          quietHours: { start: '11:00', end: '13:00', timeZone: 'UTC' },
          mailboxes: {},
        },
      },
      'quiet_hours',
    ],
  ])('%s', (_name, candidate, overrides, expected) => {
    const decision = decideNewMail({ ...base, ...candidate }, { ...context, ...overrides });
    expect(decision).toEqual(
      expected === true ? { notify: true } : { notify: false, reason: expected },
    );
  });
});

describe('quiet hours', () => {
  it('wraps past midnight in the given time zone', () => {
    const quiet = { start: '22:00', end: '07:00', timeZone: 'Europe/Berlin' };
    expect(inQuietHours(new Date('2026-11-03T22:30:00Z'), quiet)).toBe(true); // 23:30 Berlin
    expect(inQuietHours(new Date('2026-11-03T05:30:00Z'), quiet)).toBe(true); // 06:30
    expect(inQuietHours(new Date('2026-11-03T06:30:00Z'), quiet)).toBe(false); // 07:30
    expect(inQuietHours(noon, null)).toBe(false);
  });
});

describe('notification content', () => {
  it('uses the display name, else the address, and strips control and bidi characters', () => {
    const data = newMailData({
      mailboxId: 'mbx_01jbx0000000000000000000a0',
      threadId: 'thr_01jbx0000000000000000000a0',
      from: { name: ' Ana‮\u0007 Li ', email: 'ana@example.com' },
      subject: 'Hello\r\nworld'.padEnd(400, '!'),
    });
    expect(data.senderName).toBe('Ana Li');
    expect(data.subject.startsWith('Hello world')).toBe(true);
    expect(data.subject.length).toBe(300);
    const bare = newMailData({ ...data, from: { email: 'x@example.com' }, subject: '' });
    expect(bare.senderName).toBe('x@example.com');
  });
});
