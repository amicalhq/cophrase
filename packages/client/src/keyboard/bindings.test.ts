// SPDX-License-Identifier: AGPL-3.0-only

import { parseBinding, SHORTCUT_ACTION_IDS, SHORTCUT_PRESETS } from '@cophrase/contracts';
import { describe, expect, it } from 'vitest';
import { ACTION_INFO } from './actions.ts';
import {
  bindingKeys,
  canonicalBinding,
  conflictsFor,
  describeBinding,
  detectPlatform,
  findConflicts,
  presetBindings,
  resolveShortcuts,
  withOverride,
} from './bindings.ts';
import { fuzzyFilter, fuzzyScore } from './fuzzy.ts';
import { PRESETS } from './presets.ts';

describe('presets', () => {
  for (const preset of SHORTCUT_PRESETS) {
    describe(preset, () => {
      it('binds or explicitly unbinds every action, and nothing else', () => {
        const table = PRESETS[preset];
        expect(Object.keys(table).sort()).toEqual([...SHORTCUT_ACTION_IDS].sort());
        for (const id of SHORTCUT_ACTION_IDS) {
          const entry = table[id];
          expect(entry === null || (Array.isArray(entry) && entry.length > 0), id).toBe(true);
        }
      });

      it('uses valid grammar only', () => {
        for (const id of SHORTCUT_ACTION_IDS) {
          for (const binding of PRESETS[preset][id] ?? []) {
            expect(parseBinding(binding), `${id}: ${binding}`).not.toBeNull();
          }
        }
      });

      it('has no colliding bindings in a shared scope, on either platform', () => {
        expect(findConflicts(presetBindings(preset, 'mac'))).toEqual([]);
        expect(findConflicts(presetBindings(preset, 'other'))).toEqual([]);
      });

      it('binds the core navigation keys', () => {
        const bindings = presetBindings(preset);
        expect(bindings['palette.open']).toEqual(['mod+k']);
        expect(bindings['help.open']).toEqual(['?']);
        expect(bindings['search.focus']).toEqual(['/']);
        expect(bindings['list.next']).toContain('j');
        expect(bindings['list.previous']).toContain('k');
        expect(bindings['nav.inbox']).toEqual(['g i']);
        expect(bindings['nav.starred']).toEqual(['g s']);
        expect(bindings['thread.open']).toContain('enter');
        expect(bindings['thread.close']).toContain('escape');
        expect(bindings['undo']).toEqual(['z']);
      });
    });
  }

  it('gives CoPhrase single-key triage', () => {
    const b = presetBindings('cophrase');
    expect(b['thread.done']).toEqual(['e']);
    expect(b['thread.snooze']).toEqual(['h']);
    expect(b['thread.trash']).toEqual(['#']);
    expect(b['thread.label']).toEqual(['l']);
    expect(b['thread.move']).toEqual(['v']);
    expect(b['thread.spam']).toEqual(['!']);
    expect(b['thread.star']).toEqual(['s']);
    expect(b['thread.read_toggle']).toEqual(['u']);
    expect(b['list.select']).toEqual(['x']);
    expect(b['nav.done']).toEqual(['g d']);
  });

  it("follows Gmail's keys in the Gmail preset", () => {
    const b = presetBindings('gmail');
    expect(b['thread.archive']).toEqual(['e']);
    expect(b['thread.done']).toEqual([]);
    expect(b['thread.snooze']).toEqual(['b']);
    expect(b['thread.mark_read']).toEqual(['shift+i']);
    expect(b['thread.mark_unread']).toEqual(['shift+u']);
    expect(b['thread.close']).toEqual(['u', 'escape']);
    expect(b['list.select_all']).toEqual(['* a']);
    expect(b['thread.trash']).toEqual(['#']);
  });

  it('names every action', () => {
    for (const id of SHORTCUT_ACTION_IDS) expect(ACTION_INFO[id].title.length).toBeGreaterThan(0);
  });
});

describe('canonicalBinding', () => {
  it('normalises the platform modifier and symbol Shift', () => {
    expect(canonicalBinding('ctrl+k', 'other')).toBe('mod+k');
    expect(canonicalBinding('ctrl+k', 'mac')).toBe('ctrl+k');
    expect(canonicalBinding('meta+k', 'mac')).toBe('mod+k');
    expect(canonicalBinding('shift+#', 'other')).toBe('#');
    expect(canonicalBinding('shift+mod+i', 'other')).toBe('mod+shift+i');
    expect(canonicalBinding('g i')).toBe('g i');
    expect(canonicalBinding('G')).toBeNull();
    expect(canonicalBinding('a b c')).toBeNull();
  });

  it('parses the split view binding with a backslash key', () => {
    expect(parseBinding('mod+\\')).toEqual([
      { mod: true, ctrl: false, alt: false, shift: false, meta: false, key: '\\' },
    ]);
    expect(canonicalBinding('mod+\\', 'mac')).toBe('mod+\\');
    expect(canonicalBinding('meta+\\', 'mac')).toBe('mod+\\');
    expect(canonicalBinding('ctrl+\\', 'other')).toBe('mod+\\');
    expect(presetBindings('cophrase', 'mac')['mail.toggle_split']).toEqual(['mod+\\']);
    expect(bindingKeys('mod+\\', 'mac')).toEqual([['⌘', '\\']]);
  });
});

describe('resolveShortcuts', () => {
  it('returns the preset when there are no overrides', () => {
    const resolved = resolveShortcuts({ preset: 'cophrase', overrides: {} });
    expect(resolved.bindings).toEqual(presetBindings('cophrase'));
    expect(resolved.overridden.size).toBe(0);
    expect(resolved.conflicts).toEqual([]);
  });

  it('replaces an action’s bindings and unbinds with null', () => {
    const resolved = resolveShortcuts({
      preset: 'cophrase',
      overrides: { 'thread.done': ['d', 'ctrl+d'], 'thread.star': null },
    });
    expect(resolved.bindings['thread.done']).toEqual(['d', 'mod+d']);
    expect(resolved.bindings['thread.star']).toEqual([]);
    expect([...resolved.overridden].sort()).toEqual(['thread.done', 'thread.star']);
  });

  it('lets an override take a key away from the preset', () => {
    // `s` is star in the preset; the user gives it to snooze.
    const resolved = resolveShortcuts({
      preset: 'cophrase',
      overrides: { 'thread.snooze': ['s'] },
    });
    expect(resolved.bindings['thread.snooze']).toEqual(['s']);
    expect(resolved.bindings['thread.star']).toEqual([]);
    expect(resolved.conflicts).toEqual([]);
  });

  it('reports collisions between two overrides', () => {
    const resolved = resolveShortcuts({
      preset: 'gmail',
      overrides: { 'thread.star': ['q'], 'thread.snooze': ['q'] },
    });
    expect(resolved.conflicts).toEqual([
      { binding: 'q', kind: 'same', actions: ['thread.star', 'thread.snooze'] },
    ]);
  });

  it('keeps overrides when the preset changes', () => {
    const overrides = { 'thread.archive': ['a'] };
    expect(resolveShortcuts({ preset: 'cophrase', overrides }).bindings['thread.archive']).toEqual([
      'a',
    ]);
    expect(resolveShortcuts({ preset: 'gmail', overrides }).bindings['thread.archive']).toEqual([
      'a',
    ]);
  });
});

describe('conflicts', () => {
  const bindings = presetBindings('cophrase');

  it('finds same-scope and global collisions', () => {
    expect(conflictsFor('thread.done', 's', bindings)).toEqual(['thread.star']);
    // `/` is global (search), so a list action cannot take it.
    expect(conflictsFor('thread.done', '/', bindings)).toEqual(['search.focus']);
    expect(conflictsFor('thread.done', 'q', bindings)).toEqual([]);
    // The action’s own key is not a conflict.
    expect(conflictsFor('thread.done', 'e', bindings)).toEqual([]);
  });

  it('treats a key that starts a sequence as a conflict', () => {
    expect(conflictsFor('thread.done', 'g', bindings)).toEqual(
      expect.arrayContaining(['nav.inbox', 'nav.starred']),
    );
    expect(conflictsFor('thread.done', 'e x', { ...bindings, 'thread.star': ['e'] })).toEqual([
      'thread.star',
    ]);
  });

  it('allows the same key in scopes that are never live together', () => {
    // thread.close is reader-only and thread.open list-only; both may use `o`.
    expect(findConflicts({ 'thread.open': ['o'], 'thread.close': ['o'] })).toEqual([]);
    expect(findConflicts({ 'thread.open': ['o'], 'list.next': ['o'] })).toHaveLength(1);
  });
});

describe('withOverride', () => {
  const value = { preset: 'cophrase' as const, overrides: {} };

  it('stores a change, unbinds with an empty list and drops a return to the preset', () => {
    const changed = withOverride(value, 'thread.done', ['d']);
    expect(changed).toEqual({ 'thread.done': ['d'] });
    expect(withOverride({ ...value, overrides: changed }, 'thread.done', [])).toEqual({
      'thread.done': null,
    });
    expect(withOverride({ ...value, overrides: changed }, 'thread.done', ['e'])).toEqual({});
  });
});

describe('labels', () => {
  it('formats key caps per platform', () => {
    expect(bindingKeys('mod+k', 'mac')).toEqual([['⌘', 'K']]);
    expect(bindingKeys('mod+k', 'other')).toEqual([['Ctrl', 'K']]);
    expect(bindingKeys('g i', 'other')).toEqual([['G'], ['I']]);
    expect(bindingKeys('shift+i', 'mac')).toEqual([['⇧', 'I']]);
    expect(bindingKeys('escape', 'other')).toEqual([['Esc']]);
    expect(bindingKeys('#', 'other')).toEqual([['#']]);
  });

  it('describes bindings for screen readers', () => {
    expect(describeBinding('mod+k', 'mac')).toBe('Command K');
    expect(describeBinding('mod+k', 'other')).toBe('Control K');
    expect(describeBinding('g i', 'other')).toBe('G then I');
    expect(describeBinding('escape', 'other')).toBe('Escape');
  });

  it('detects the platform', () => {
    expect(detectPlatform({ platform: 'MacIntel' })).toBe('mac');
    expect(detectPlatform({ platform: 'Win32' })).toBe('other');
    expect(detectPlatform({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' })).toBe('other');
  });
});

describe('fuzzy', () => {
  it('scores prefixes over word starts over scattered letters', () => {
    expect(fuzzyScore('', 'Anything')).toBe(1);
    expect(fuzzyScore('go', 'Go to Inbox')).toBeGreaterThan(fuzzyScore('gi', 'Go to Inbox'));
    expect(fuzzyScore('inbox', 'Go to Inbox')).toBeGreaterThan(fuzzyScore('gtin', 'Go to Inbox'));
    expect(fuzzyScore('gtin', 'Go to Inbox')).toBeGreaterThan(0);
    expect(fuzzyScore('xyz', 'Go to Inbox')).toBe(0);
  });

  it('filters and orders items, matching keywords too', () => {
    const items = [
      { label: 'Move to Trash', keywords: ['delete'] },
      { label: 'Go to Starred' },
      { label: 'Star or unstar' },
    ];
    const text = (item: (typeof items)[number]) => item;
    expect(fuzzyFilter(items, 'star', text).map((i) => i.label)).toEqual([
      'Star or unstar',
      'Go to Starred',
    ]);
    expect(fuzzyFilter(items, 'delete', text).map((i) => i.label)).toEqual(['Move to Trash']);
    expect(fuzzyFilter(items, '', text)).toHaveLength(3);
  });
});
