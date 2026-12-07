// SPDX-License-Identifier: AGPL-3.0-only

// The view query compiler without a database: which clauses are index-backed, which index a
// view walks, and how label names resolve.
import type { ViewClause } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import {
  chooseDriver,
  includesHidden,
  isInboxView,
  isIndexClause,
  labelsNamed,
  viewPath,
  type CompileScope,
} from '../src/views/compile.ts';
import { presetKeyOf, presetViewId, presetViews } from '../src/views/presets.ts';

const mbx = 'mbx_01jz0000000000000000000000' as Id<'mbx'>;
const lbl = (n: number) =>
  `lbl_01jz00000000000000000000${n.toString().padStart(2, '0')}` as Id<'lbl'>;
const scope: CompileScope = {
  mailboxIds: [mbx],
  organizationId: 'org_01jz0000000000000000000000',
  labels: [
    { id: lbl(1), mailboxId: mbx, name: 'INBOX', systemId: 'inbox' },
    { id: lbl(2), mailboxId: mbx, name: 'SENT', systemId: 'sent' },
    { id: lbl(3), mailboxId: mbx, name: 'Weekly Updates', systemId: null },
    { id: lbl(4), mailboxId: mbx, name: 'Receipts', systemId: null },
  ],
};

const c = (clause: Partial<ViewClause> & Pick<ViewClause, 'kind'>): ViewClause =>
  ({ negated: false, value: '', ...clause }) as ViewClause;

describe('view compiler', () => {
  it('classifies index-backed and search-path clauses', () => {
    const index: ViewClause[] = [
      c({ kind: 'label', value: 'receipts' }),
      c({ kind: 'label_id', value: lbl(4) }),
      c({ kind: 'mailbox', value: mbx }),
      c({ kind: 'is', value: 'unread' }),
      c({ kind: 'is', value: 'read' }),
      c({ kind: 'is', value: 'starred' }),
      c({ kind: 'has', value: 'attachment' }),
      c({ kind: 'in', value: 'inbox' }),
    ];
    const search: ViewClause[] = [
      c({ kind: 'from', value: 'a@b' }),
      c({ kind: 'to', value: 'a@b' }),
      c({ kind: 'subject', value: 'x' }),
      c({ kind: 'text', value: 'x', phrase: false }),
      c({ kind: 'before', value: '2026-01-01T00:00:00.000Z' }),
      c({ kind: 'after', value: '2026-01-01T00:00:00.000Z' }),
    ];
    for (const clause of index) {
      expect(isIndexClause(clause)).toBe(true);
      expect(isIndexClause({ ...clause, negated: true })).toBe(true);
    }
    for (const clause of search) expect(isIndexClause(clause)).toBe(false);
    expect(viewPath(index)).toBe('index');
    expect(viewPath([])).toBe('index');
    expect(viewPath([...index, search[0]!])).toBe('search');
  });

  it('resolves label names like search does', () => {
    expect(labelsNamed(scope.labels, 'weekly-updates')).toEqual([lbl(3)]);
    expect(labelsNamed(scope.labels, 'WEEKLY UPDATES')).toEqual([lbl(3)]);
    expect(labelsNamed(scope.labels, 'inbox')).toEqual([lbl(1)]);
    expect(labelsNamed(scope.labels, lbl(4))).toEqual([lbl(4)]);
    expect(labelsNamed(scope.labels, 'missing')).toEqual([]);
  });

  it('walks the most specific positive index', () => {
    const inbox = c({ kind: 'in', value: 'inbox' });
    expect(chooseDriver([inbox], scope)).toEqual({
      kind: 'labels',
      labelIds: [lbl(1)],
      system: 'inbox',
    });
    // A user label beats Inbox; a built-in label beats Inbox.
    expect(chooseDriver([inbox, c({ kind: 'label', value: 'receipts' })], scope)).toEqual({
      kind: 'labels',
      labelIds: [lbl(4)],
    });
    expect(chooseDriver([inbox, c({ kind: 'in', value: 'sent' })], scope)).toMatchObject({
      system: 'sent',
    });
    // Negated labels never drive.
    expect(chooseDriver([c({ kind: 'label', value: 'receipts', negated: true })], scope)).toEqual({
      kind: 'threads',
      filter: 'all',
    });
    expect(chooseDriver([c({ kind: 'is', value: 'starred' })], scope)).toEqual({
      kind: 'threads',
      filter: 'starred',
    });
    expect(chooseDriver([c({ kind: 'in', value: 'starred' })], scope)).toMatchObject({
      filter: 'starred',
    });
    expect(chooseDriver([c({ kind: 'is', value: 'unread' })], scope)).toMatchObject({
      filter: 'unread',
    });
    expect(chooseDriver([c({ kind: 'has', value: 'attachment' })], scope)).toMatchObject({
      filter: 'attachments',
    });
    expect(chooseDriver([c({ kind: 'from', value: 'x' })], scope)).toMatchObject({
      filter: 'all',
    });
  });

  it('knows Inbox views and when spam and trash are included', () => {
    expect(isInboxView([c({ kind: 'in', value: 'INBOX' })])).toBe(true);
    expect(isInboxView([c({ kind: 'in', value: 'inbox', negated: true })])).toBe(false);
    expect(includesHidden([c({ kind: 'in', value: 'trash' })])).toBe(true);
    expect(includesHidden([c({ kind: 'in', value: 'anywhere' })])).toBe(true);
    expect(includesHidden([c({ kind: 'in', value: 'spam', negated: true })])).toBe(false);
  });

  it('derives stable preset ids per user', () => {
    const user = 'usr_01jz0000000000000000000000' as Id<'usr'>;
    const other = 'usr_01jz0000000000000000000001' as Id<'usr'>;
    const ids = presetViews(user).map((view) => view.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(presetViewId(user, 'inbox')).toBe(presetViewId(user, 'inbox'));
    expect(presetViewId(user, 'inbox')).not.toBe(presetViewId(other, 'inbox'));
    expect(presetKeyOf(user, presetViewId(user, 'done'))).toBe('done');
    expect(presetKeyOf(other, presetViewId(user, 'done'))).toBeUndefined();
  });
});

describe('saved-search parsing', () => {
  it('turns a search into the same clauses on client and server', async () => {
    const { parseViewQuery } = await import('@cophrase/client');
    const { parseSearchQuery } = await import('../src/search/parser.ts');
    const queries = [
      'from:priya subject:"weekly report" has:attachment',
      '-is:read label:projects in:inbox',
      'before:2026/01/31 after:2025-12-01 "exact phrase" words',
      'is:bogus has:nothing before:never -in:spam to:',
      '-"not this" from:"A B"',
    ];
    for (const raw of queries) {
      const client = parseViewQuery(raw).clauses;
      const server = parseSearchQuery(raw).clauses.map((clause) =>
        clause.value instanceof Date ? { ...clause, value: clause.value.toISOString() } : clause,
      );
      expect(client, raw).toEqual(server);
    }
  });
});
