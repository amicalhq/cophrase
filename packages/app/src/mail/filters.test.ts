// SPDX-License-Identifier: AGPL-3.0-only

import { parseFilterView, type Label } from '@cophrase/contracts';
import { describe, expect, it } from 'vitest';
import { filterableLabels, filteredView, filterFields, parseFilters } from './filters.ts';

const LBL = 'lbl_0123456789abcdefghijklmnop';
const NOW = new Date(2026, 10, 10, 15, 30);
const midnightDaysAgo = (days: number) => new Date(2026, 10, 10 - days).toISOString();
const spec = (view: string | undefined) => (view ? parseFilterView(view) : undefined);

describe('parseFilters', () => {
  it('keeps known values and drops the rest', () => {
    expect(parseFilters({ label: 'Receipts', read: 'unread', since: '7d' })).toEqual({
      label: 'Receipts',
      read: 'unread',
      since: '7d',
    });
    expect(parseFilters({ label: ' ', read: 'maybe', since: 'forever' })).toEqual({});
  });
});

describe('filteredView', () => {
  it('is undefined with no filters', () => {
    expect(filteredView('inbox', {}, NOW)).toBeUndefined();
  });

  it('keeps the base view and adds each filter', () => {
    const view = filteredView(
      'inbox',
      { label: 'Client "A" work', read: 'unread', since: '7d' },
      NOW,
    );
    expect(spec(view)).toEqual({
      base: 'inbox',
      clauses: [
        { kind: 'label', value: 'Client "A" work', negated: false },
        { kind: 'is', value: 'unread', negated: false },
        { kind: 'since', value: midnightDaysAgo(7), negated: false },
      ],
    });
  });

  it('starts today at local midnight', () => {
    expect(spec(filteredView('sent', { since: 'today' }, NOW))?.clauses).toEqual([
      { kind: 'since', value: midnightDaysAgo(0), negated: false },
    ]);
  });

  it('ignores a second label on a label view, and read state on Unread', () => {
    expect(spec(filteredView(`label:${LBL}`, { label: 'Receipts', read: 'read' }, NOW))).toEqual({
      base: `label:${LBL}`,
      clauses: [{ kind: 'is', value: 'read', negated: false }],
    });
    expect(filteredView(`label:${LBL}`, { label: 'Receipts' }, NOW)).toBeUndefined();
    expect(filteredView('unread', { read: 'read' }, NOW)).toBeUndefined();
  });

  it('leaves views the filter bar can’t narrow alone', () => {
    expect(filteredView('view:vw_0123456789abcdefghijklmnop', { read: 'unread' }, NOW)).toBe(
      undefined,
    );
    expect(filterFields('trash')).toEqual({ label: false, read: false, since: false });
    expect(filterFields('held')).toEqual({ label: false, read: false, since: false });
  });
});

describe('filterableLabels', () => {
  const label = (name: string, extra: Partial<Label> = {}) =>
    ({ id: LBL, name, type: 'user', mailboxId: null, ...extra }) as Label;

  it('offers user label names of the scoped mailbox, once each, sorted', () => {
    const labels = [
      label('Receipts'),
      label('Receipts', { mailboxId: 'mbx_a' }),
      label('INBOX', { type: 'system' }),
      label('Clients', { mailboxId: 'mbx_a' }),
      label('Other box', { mailboxId: 'mbx_b' }),
    ];
    expect(filterableLabels(labels, 'mbx_a')).toEqual(['Clients', 'Receipts']);
  });
});
