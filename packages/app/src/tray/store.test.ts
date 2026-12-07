// SPDX-License-Identifier: AGPL-3.0-only

import { newId } from '@cophrase/ids';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addTrayItem,
  getTrayItems,
  parseTrayItems,
  reloadTrayItems,
  removeTrayItem,
  TRAY_MAX_ITEMS,
  TRAY_STORAGE_KEY,
} from './store.ts';

class MemoryStorage {
  data = new Map<string, string>();
  getItem(key: string) {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.data.set(key, value);
  }
  removeItem(key: string) {
    this.data.delete(key);
  }
}

const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
let storage: MemoryStorage;

beforeEach(() => {
  storage = new MemoryStorage();
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
  reloadTrayItems();
});

afterEach(() => {
  if (original) Object.defineProperty(globalThis, 'localStorage', original);
  else Reflect.deleteProperty(globalThis, 'localStorage');
});

describe('tray store', () => {
  it('falls back to an empty tray for missing or unreadable values', () => {
    for (const raw of [null, '', 'not json', '{}', '"draft"', 'null']) {
      expect(parseTrayItems(raw), String(raw)).toEqual([]);
    }
  });

  it('keeps valid items and drops invalid ones and duplicates', () => {
    const draft = newId('drf');
    const raw = JSON.stringify([
      { kind: 'draft', id: draft },
      { kind: 'draft', id: 'thr_nope' },
      { kind: 'ai', id: 'conversation-1' },
      { kind: 'ai', id: '' },
      { kind: 'note', id: 'x' },
      { kind: 'draft', id: draft, extra: true },
      'draft',
    ]);
    expect(parseTrayItems(raw)).toEqual([
      { kind: 'draft', id: draft },
      { kind: 'ai', id: 'conversation-1' },
    ]);
  });

  it('adds, removes and persists items, capped to the newest', () => {
    const first = newId('drf');
    addTrayItem({ kind: 'draft', id: first });
    addTrayItem({ kind: 'draft', id: first });
    addTrayItem({ kind: 'ai', id: 'chat' });
    expect(getTrayItems()).toEqual([
      { kind: 'draft', id: first },
      { kind: 'ai', id: 'chat' },
    ]);
    expect(parseTrayItems(storage.getItem(TRAY_STORAGE_KEY))).toEqual(getTrayItems());

    removeTrayItem({ kind: 'draft', id: first });
    expect(getTrayItems()).toEqual([{ kind: 'ai', id: 'chat' }]);

    for (let i = 0; i < TRAY_MAX_ITEMS + 2; i++) addTrayItem({ kind: 'ai', id: `c${i}` });
    expect(getTrayItems()).toHaveLength(TRAY_MAX_ITEMS);
    expect(getTrayItems().at(-1)).toEqual({ kind: 'ai', id: `c${TRAY_MAX_ITEMS + 1}` });
  });

  it('reads what an earlier session stored', () => {
    const draft = newId('drf');
    storage.setItem(TRAY_STORAGE_KEY, JSON.stringify([{ kind: 'draft', id: draft }]));
    reloadTrayItems();
    expect(getTrayItems()).toEqual([{ kind: 'draft', id: draft }]);
  });
});
