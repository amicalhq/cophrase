// SPDX-License-Identifier: AGPL-3.0-only

import { newId, type Id } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import { draftLabel, trayDrafts } from './drafts.ts';
import { toastOffset, TOAST_BOTTOM, TOAST_LEFT } from './panels.ts';
import type { TrayItem } from './store.ts';

const editing = { state: 'editing', scheduled: false } as const;
const queued = { state: 'queued', scheduled: false } as const;

describe('trayDrafts', () => {
  const a = newId('drf');
  const b = newId('drf');
  const c = newId('drf');
  const items: TrayItem[] = [
    { kind: 'draft', id: a },
    { kind: 'ai', id: 'ai-dock' },
    { kind: 'draft', id: b },
    { kind: 'draft', id: c },
  ];

  it('shows open drafts and restored ones still in Drafts, in tray order', () => {
    const rows = new Map<Id<'drf'>, typeof editing | typeof queued>([[b, editing]]);
    expect(trayDrafts(items, new Set([c]), rows, true)).toEqual({
      shown: [b, c],
      stale: [{ kind: 'draft', id: a }],
    });
  });

  it('drops a restored draft that was sent or queued, once the drafts loaded', () => {
    const rows = new Map([[a, queued]]);
    expect(trayDrafts(items, new Set(), rows, true).stale.map((i) => i.id)).toEqual([a, b, c]);
  });

  it('keeps everything while the drafts are still loading', () => {
    expect(trayDrafts(items, new Set(), new Map(), false)).toEqual({ shown: [], stale: [] });
  });
});

describe('draftLabel', () => {
  it('reads subject and the first recipient', () => {
    expect(
      draftLabel({
        kind: 'reply',
        subject: ' Budget ',
        to: [{ name: 'Ada', email: 'ada@example.com' }, { email: 'b@example.com' }],
      }),
    ).toEqual({ label: 'Budget', hint: 'Ada +1' });
    expect(draftLabel({ kind: 'new', subject: '', to: [] })).toEqual({
      label: 'New message',
      hint: undefined,
    });
    expect(draftLabel({ kind: 'forward', subject: '', to: [{ email: 'x@example.com' }] })).toEqual({
      label: '(no subject)',
      hint: 'x@example.com',
    });
  });
});

describe('toastOffset', () => {
  const viewport = { width: 1280, height: 800 };

  it('sits above the tray with nothing to avoid', () => {
    expect(toastOffset([], viewport)).toEqual({ left: TOAST_LEFT, bottom: TOAST_BOTTOM });
  });

  it('moves beside a panel at the left when there is room', () => {
    const panel = { left: 248, right: 808, top: 120, bottom: 760 };
    expect(toastOffset([panel], viewport)).toEqual({ left: 820, bottom: TOAST_BOTTOM });
  });

  it('goes above a box it cannot pass (a full-width toolbar)', () => {
    const toolbar = { left: 0, right: 1280, top: 750, bottom: 800 };
    expect(toastOffset([toolbar], viewport)).toEqual({ left: TOAST_LEFT, bottom: 62 });
  });

  it('ignores a panel at the right', () => {
    const dock = { left: 852, right: 1272, top: 120, bottom: 760 };
    expect(toastOffset([dock], viewport)).toEqual({ left: TOAST_LEFT, bottom: TOAST_BOTTOM });
  });
});
