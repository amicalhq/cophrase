// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { arrange, normalizeSidebarLayout, withHidden, withOrder } from './sidebar-layout.ts';

const items = ['inbox', 'unread', 'starred', 'done'].map((id) => ({ id }));
const ids = (list: { id: string }[]) => list.map((item) => item.id);

describe('sidebar layout', () => {
  it('keeps the default order without a layout', () => {
    expect(ids(arrange(items, { order: [], hidden: [] }))).toEqual([
      'inbox',
      'unread',
      'starred',
      'done',
    ]);
  });

  it('orders by the layout and drops hidden items', () => {
    const layout = { order: ['done', 'inbox', 'unread', 'starred'], hidden: ['unread'] };
    expect(ids(arrange(items, layout))).toEqual(['done', 'inbox', 'starred']);
    expect(ids(arrange(items, layout, { includeHidden: true }))).toEqual([
      'done',
      'inbox',
      'unread',
      'starred',
    ]);
  });

  it('puts items the layout does not know at their default index', () => {
    const layout = { order: ['starred', 'inbox', 'unread'], hidden: [] };
    expect(ids(arrange(items, layout))).toEqual(['starred', 'inbox', 'unread', 'done']);
  });

  it('updates order and hidden items', () => {
    const layout = withOrder({ order: [], hidden: [] }, [['b', 'a'], ['c']]);
    expect(layout.order).toEqual(['b', 'a', 'c']);
    expect(withHidden(layout, 'a', true).hidden).toEqual(['a']);
    expect(withHidden(withHidden(layout, 'a', true), 'a', false).hidden).toEqual([]);
  });
});

describe('saved layouts that place Calendar after the folders', () => {
  // The top group's default order, and a layout that lists Calendar, Notes, Briefs and Activity
  // after the folders (the dialog saves every group's ids, in order).
  const top = ['inbox', 'calendar', 'unread', 'starred', 'done', 'snoozed'].map((id) => ({ id }));
  const folders = ['sent', 'drafts', 'outbox', 'scheduled', 'all', 'spam', 'trash'];
  const saved = {
    order: [
      'inbox',
      'starred',
      'unread',
      'done',
      'snoozed',
      ...folders,
      'notes',
      'calendar',
      'briefs',
      'activity',
    ],
    hidden: ['notes', 'activity', 'spam'],
  };

  it('moves Calendar to just after the inbox', () => {
    const layout = normalizeSidebarLayout(saved);
    expect(layout.order).toEqual([
      'inbox',
      'calendar',
      'starred',
      'unread',
      'done',
      'snoozed',
      ...folders,
    ]);
    expect(ids(arrange(top, layout))).toEqual([
      'inbox',
      'calendar',
      'starred',
      'unread',
      'done',
      'snoozed',
    ]);
  });

  it('keeps a hidden Calendar hidden in the top group', () => {
    const layout = normalizeSidebarLayout({ ...saved, hidden: ['calendar', 'spam'] });
    expect(layout.hidden).toEqual(['calendar', 'spam']);
    expect(ids(arrange(top, layout))).toEqual(['inbox', 'starred', 'unread', 'done', 'snoozed']);
  });

  it('drops the unlisted Notes, Briefs and Activity ids', () => {
    const layout = normalizeSidebarLayout(saved);
    for (const id of ['notes', 'briefs', 'activity']) expect(layout.order).not.toContain(id);
    expect(layout.hidden).toEqual(['spam']);
  });

  it('leaves a fitting layout alone and is idempotent', () => {
    const current = {
      order: ['inbox', 'unread', 'calendar', 'starred', 'done', 'snoozed', ...folders],
      hidden: ['calendar'],
    };
    expect(normalizeSidebarLayout(current)).toEqual(current);
    const once = normalizeSidebarLayout(saved);
    expect(normalizeSidebarLayout(once)).toEqual(once);
  });

  it('places it right after the inbox once mail arrives, for a layout saved without mail', () => {
    const layout = normalizeSidebarLayout({ order: ['notes', 'calendar', 'briefs'], hidden: [] });
    expect(layout.order).toEqual(['calendar']);
    expect(ids(arrange(top, layout))).toEqual([
      'inbox',
      'calendar',
      'unread',
      'starred',
      'done',
      'snoozed',
    ]);
  });
});
