// SPDX-License-Identifier: AGPL-3.0-only

// Filter-label conditions in memory: every `MessageCondition` kind matches and negates correctly
// without touching the database (first-time senders are covered with a database in
// labeling.test.ts).
import type { MessageCondition } from '@cophrase/contracts';
import type { Executor } from '@cophrase/db';
import { describe, expect, it } from 'vitest';
import type { MessageFacts, MessageRow } from '../src/labeling/facts.ts';
import { FilterEvaluator } from '../src/labeling/filters.ts';

const noDb = new Proxy({} as Executor, {
  get() {
    throw new Error('no database read expected');
  },
});

function facts(
  overrides: Partial<MessageRow> = {},
  extra: Partial<MessageFacts> = {},
): MessageFacts {
  const row = {
    id: 'msg_01',
    organizationId: 'org_01',
    mailboxId: 'mbx_01',
    threadId: 'thr_01',
    providerMessageId: 'p1',
    providerThreadId: 't1',
    rfcMessageId: '<p1@example.com>',
    inReplyTo: null,
    addresses: {
      from: { name: 'Shop', email: 'Orders@Shop.Example.com' },
      to: [{ email: 'me@example.com' }],
      cc: [{ email: 'team@corp.example' }],
      bcc: [],
      replyTo: [],
    },
    subject: 'Your Receipt #42',
    snippet: 'Thanks for shopping',
    internalDate: new Date('2026-11-01T00:00:00Z'),
    listId: null,
    unsubscribe: null,
    fromAuthenticated: true,
    calendarMethod: null,
    hasAttachments: false,
    ...overrides,
  } as unknown as MessageRow;
  return {
    row,
    ownerUserId: 'usr_01',
    labels: [
      { labelId: 'lbl_inbox', source: 'provider', systemId: 'inbox', name: 'INBOX' },
      {
        labelId: 'lbl_promo',
        source: 'provider',
        systemId: 'category_promotions',
        name: 'Promotions',
      },
      { labelId: 'lbl_cat', source: 'provider', systemId: null, name: 'Blue category' },
    ],
    ownAddresses: new Set(['me@example.com']),
    body: { text: 'Total: 12 EUR. Track your parcel here.', html: null },
    direction: 'received',
    ...extra,
  };
}

const cases: [string, MessageCondition, boolean][] = [
  ['label', { kind: 'label', labelId: 'lbl_inbox', negated: false }, true],
  [
    'from address',
    {
      kind: 'from',
      match: { addresses: ['orders@shop.example.com'], domains: [] },
      negated: false,
    },
    true,
  ],
  [
    'from subdomain',
    { kind: 'from', match: { addresses: [], domains: ['example.com'] }, negated: false },
    true,
  ],
  [
    'from other',
    { kind: 'from', match: { addresses: [], domains: ['other.example'] }, negated: false },
    false,
  ],
  [
    'to (cc)',
    { kind: 'to', match: { addresses: [], domains: ['corp.example'] }, negated: false },
    true,
  ],
  ['toMe', { kind: 'toMe', negated: false }, true],
  ['listMail', { kind: 'listMail', negated: false }, false],
  ['authenticated', { kind: 'authenticated', negated: false }, true],
  ['hasAttachment', { kind: 'hasAttachment', negated: false }, false],
  ['hasInvite', { kind: 'hasInvite', negated: false }, false],
  [
    'header subject',
    { kind: 'header', name: 'Subject', contains: 'receipt', negated: false },
    true,
  ],
  ['header unknown', { kind: 'header', name: 'X-Mailer', contains: 'x', negated: false }, false],
  ['subjectContains', { kind: 'subjectContains', value: 'RECEIPT', negated: false }, true],
  ['bodyContains', { kind: 'bodyContains', value: 'parcel', negated: false }, true],
  ['providerCategory id', { kind: 'providerCategory', value: 'promotions', negated: false }, true],
  [
    'providerCategory name',
    { kind: 'providerCategory', value: 'blue category', negated: false },
    true,
  ],
  ['providerCategory other', { kind: 'providerCategory', value: 'social', negated: false }, false],
];

describe('filter conditions', () => {
  for (const [name, condition, expected] of cases) {
    it(`${name} matches ${expected} and negates`, async () => {
      const evaluator = new FilterEvaluator(noDb, facts());
      expect(await evaluator.matches(condition)).toBe(expected);
      expect(await evaluator.matches({ ...condition, negated: true })).toBe(!expected);
    });
  }

  it('reads list, invitation and attachment facts', async () => {
    const evaluator = new FilterEvaluator(
      noDb,
      facts({
        listId: 'news.example.com',
        calendarMethod: 'REQUEST',
        hasAttachments: true,
      }),
    );
    for (const kind of ['listMail', 'hasInvite', 'hasAttachment'] as const) {
      expect(await evaluator.matches({ kind, negated: false })).toBe(true);
    }
    expect(
      await evaluator.matches({
        kind: 'header',
        name: 'list-id',
        contains: 'NEWS',
        negated: false,
      }),
    ).toBe(true);
  });

  it('ANDs conditions and needs at least one', async () => {
    const evaluator = new FilterEvaluator(noDb, facts());
    expect(
      await evaluator.matchesAll([
        { kind: 'toMe', negated: false },
        { kind: 'listMail', negated: true },
      ]),
    ).toBe(true);
    expect(
      await evaluator.matchesAll([
        { kind: 'toMe', negated: false },
        { kind: 'listMail', negated: false },
      ]),
    ).toBe(false);
    expect(await evaluator.matchesAll([])).toBe(false);
  });

  it('takes a phrase in the snippet as a match without a cached body', async () => {
    const evaluator = new FilterEvaluator(noDb, facts({}, { body: null }));
    const condition = { kind: 'bodyContains', value: 'shopping', negated: false } as const;
    expect(await evaluator.matches(condition)).toBe(true);
    expect(await evaluator.matches({ ...condition, negated: true })).toBe(false);
  });

  it('does not decide a phrase beyond the snippet without the body, nor its negation', async () => {
    const evaluator = new FilterEvaluator(noDb, facts({}, { body: null }));
    const condition = { kind: 'bodyContains', value: 'parcel', negated: false } as const;
    expect(await evaluator.matches(condition)).toBe('unknown');
    expect(await evaluator.matches({ ...condition, negated: true })).toBe('unknown');
  });

  it('reads the body when asked and answers from it', async () => {
    const loads: string[] = [];
    const evaluator = new FilterEvaluator(noDb, facts({}, { body: null }), {
      bodies: (loaded) => {
        loads.push(loaded.row.id);
        return Promise.resolve({ text: 'Track your parcel', html: null });
      },
    });
    const condition = { kind: 'bodyContains', value: 'parcel', negated: false } as const;
    expect(await evaluator.matches(condition)).toBe(true);
    expect(await evaluator.matches({ ...condition, value: 'absent' })).toBe(false);
    expect(loads).toHaveLength(1);
  });

  it('settles an AND on a false condition without reading the body', async () => {
    const bodies = () => Promise.reject(new Error('must not be read'));
    const evaluator = new FilterEvaluator(noDb, facts({}, { body: null }), { bodies });
    expect(
      await evaluator.matchesAll([
        { kind: 'bodyContains', value: 'parcel', negated: false },
        { kind: 'hasAttachment', negated: false },
      ]),
    ).toBe(false);
  });

  it('leaves an AND unknown when only the body could decide it', async () => {
    const evaluator = new FilterEvaluator(noDb, facts({}, { body: null }));
    expect(
      await evaluator.matchesAll([
        { kind: 'bodyContains', value: 'parcel', negated: false },
        { kind: 'authenticated', negated: false },
      ]),
    ).toBe('unknown');
  });

  it('treats a held label as undecided, either way', async () => {
    const evaluator = new FilterEvaluator(noDb, facts(), { heldLabels: new Set(['lbl_held']) });
    const condition = { kind: 'label', labelId: 'lbl_held', negated: false } as MessageCondition;
    expect(await evaluator.matches(condition)).toBe('unknown');
    expect(await evaluator.matches({ ...condition, negated: true })).toBe('unknown');
  });

  it('finds a phrase far into a long cached body', async () => {
    const text = `${'word '.repeat(20_000)}parcel`;
    const evaluator = new FilterEvaluator(noDb, facts({}, { body: { text, html: null } }));
    const condition = { kind: 'bodyContains', value: 'parcel', negated: false } as const;
    expect(await evaluator.matches(condition)).toBe(true);
    expect(await evaluator.matches({ ...condition, negated: true })).toBe(false);
  });
});
