// SPDX-License-Identifier: Apache-2.0

import { newId } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import { foldLabelName, ThreadAnchorQuery, ThreadCountQuery, ThreadPositionQuery } from './mail.ts';

describe('list scope on count, position and anchor', () => {
  const a = newId('mbx');
  const b = newId('mbx');
  const query = JSON.stringify({ raw: '', clauses: [] });

  it('accepts mailboxIds and an inline query', () => {
    expect(ThreadCountQuery.parse({ view: 'inbox', mailboxIds: `${a},${b}`, query })).toMatchObject(
      { view: 'inbox', mailboxIds: [a, b] },
    );
    const position = ThreadPositionQuery.parse({
      mailboxIds: a,
      threadId: newId('thr'),
    });
    expect(position).toMatchObject({ view: 'all', mailboxIds: [a] });
    const anchor = ThreadAnchorQuery.parse({ view: 'all', mailboxIds: `${a},${b}`, index: '3' });
    expect(anchor).toMatchObject({ mailboxIds: [a, b], index: 3 });
  });

  it('rejects malformed scope', () => {
    expect(ThreadCountQuery.safeParse({ mailboxIds: 'nope' }).success).toBe(false);
    expect(ThreadAnchorQuery.safeParse({ view: 'all', query: '{', index: 1 }).success).toBe(false);
  });
});

describe('foldLabelName', () => {
  it('folds case, whitespace and Unicode forms', () => {
    expect(foldLabelName('  To   Do ')).toBe('to do');
    expect(foldLabelName('Straße')).toBe(foldLabelName('STRASSE'));
    expect(foldLabelName('ẞ')).toBe('ss');
    expect(foldLabelName('ΟΔΟΣ')).toBe(foldLabelName('οδος'));
    // Composed and decomposed accents compare equal (NFC).
    expect(foldLabelName('Café')).toBe(foldLabelName('Café'));
    // Compatibility forms stay distinct (NFC, not NFKC).
    expect(foldLabelName('Ｔｏ do')).not.toBe(foldLabelName('To do'));
    expect(foldLabelName('ﬁle')).not.toBe(foldLabelName('file'));
    // No locale: dotted capital I folds the same everywhere.
    expect(foldLabelName('İ')).toBe('i̇');
  });
});
