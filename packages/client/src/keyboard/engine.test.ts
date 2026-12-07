// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from 'vitest';
import { resolveShortcuts, type ResolvedBindings } from './bindings.ts';
import { chordFromEvent, classifyTarget, ShortcutEngine, type KeyEventLike } from './engine.ts';

function key(
  value: string,
  init: Partial<Omit<KeyEventLike, 'preventDefault'>> = {},
): KeyEventLike & { prevented: boolean } {
  const event = {
    key: value,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    prevented: false,
    ...init,
    preventDefault() {
      event.prevented = true;
    },
  };
  return event;
}

/** A fake DOM element for target classification. */
function element(tagName: string, options: { inside?: string; role?: string; type?: string } = {}) {
  return {
    tagName,
    type: options.type,
    isContentEditable: false,
    closest: (selector: string) =>
      options.inside && selector.includes(options.inside) ? {} : null,
    getAttribute: (name: string) => (name === 'role' ? (options.role ?? null) : null),
  };
}

function setup(
  options: {
    preset?: 'cophrase' | 'gmail';
    bindings?: ResolvedBindings;
    platform?: 'mac' | 'other';
  } = {},
) {
  let now = 0;
  const platform = options.platform ?? 'other';
  const engine = new ShortcutEngine({
    platform,
    bindings:
      options.bindings ??
      resolveShortcuts({ preset: options.preset ?? 'cophrase', overrides: {} }, platform).bindings,
    now: () => now,
  });
  return {
    engine,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('chordFromEvent', () => {
  it('maps letters, Shift and the platform modifier', () => {
    expect(chordFromEvent(key('e'), 'other')).toBe('e');
    expect(chordFromEvent(key('I', { shiftKey: true }), 'other')).toBe('shift+i');
    expect(chordFromEvent(key('k', { ctrlKey: true }), 'other')).toBe('mod+k');
    expect(chordFromEvent(key('k', { metaKey: true }), 'mac')).toBe('mod+k');
    expect(chordFromEvent(key('k', { ctrlKey: true }), 'mac')).toBe('ctrl+k');
    expect(chordFromEvent(key('k', { metaKey: true }), 'other')).toBe('meta+k');
  });

  it('keeps symbols as typed and drops the Shift that produced them', () => {
    expect(chordFromEvent(key('?', { shiftKey: true }), 'other')).toBe('?');
    expect(chordFromEvent(key('#', { shiftKey: true }), 'other')).toBe('#');
    expect(chordFromEvent(key('!', { shiftKey: true }), 'other')).toBe('!');
  });

  it('reads the backslash key with the platform modifier', () => {
    expect(chordFromEvent(key('\\', { code: 'Backslash', metaKey: true }), 'mac')).toBe('mod+\\');
    expect(chordFromEvent(key('\\', { code: 'Backslash', ctrlKey: true }), 'other')).toBe('mod+\\');
  });

  it('names special keys and ignores lone modifiers', () => {
    expect(chordFromEvent(key('Enter'), 'other')).toBe('enter');
    expect(chordFromEvent(key('Escape'), 'other')).toBe('escape');
    expect(chordFromEvent(key('ArrowDown'), 'other')).toBe('down');
    expect(chordFromEvent(key('Tab', { shiftKey: true }), 'other')).toBe('shift+tab');
    expect(chordFromEvent(key(' '), 'other')).toBe('space');
    expect(chordFromEvent(key('F2'), 'other')).toBe('f2');
    expect(chordFromEvent(key('Shift', { shiftKey: true }), 'other')).toBeNull();
    expect(chordFromEvent(key('Meta', { metaKey: true }), 'mac')).toBeNull();
  });

  it('falls back to the physical key on non-Latin layouts and for Option letters', () => {
    expect(chordFromEvent(key('л', { code: 'KeyK', ctrlKey: true }), 'other')).toBe('mod+k');
    expect(chordFromEvent(key('å', { code: 'KeyA', altKey: true }), 'mac')).toBe('alt+a');
    expect(chordFromEvent(key('Dead', { code: 'KeyE', altKey: true }), 'mac')).toBe('alt+e');
    expect(chordFromEvent(key('Dead', { code: 'Equal' }), 'other')).toBeNull();
  });
});

describe('classifyTarget', () => {
  it('tells text fields, overlays and buttons apart', () => {
    expect(classifyTarget(element('INPUT', { type: 'text' })).text).toBe(true);
    expect(classifyTarget(element('INPUT', { type: 'checkbox' })).text).toBe(false);
    expect(classifyTarget(element('TEXTAREA')).text).toBe(true);
    expect(classifyTarget({ ...element('DIV'), isContentEditable: true }).text).toBe(true);
    expect(classifyTarget(element('DIV', { inside: 'role="dialog"' })).overlay).toBe(true);
    expect(classifyTarget(element('BUTTON')).interactive).toBe(true);
    expect(classifyTarget(element('DIV', { role: 'button' })).interactive).toBe(true);
    expect(classifyTarget(element('DIV'))).toEqual({
      text: false,
      overlay: false,
      interactive: false,
    });
    expect(classifyTarget(null).text).toBe(false);
  });
});

describe('ShortcutEngine', () => {
  it('runs the registered handler for a single key in an active scope', () => {
    const { engine } = setup();
    const done = vi.fn();
    engine.register('thread.done', done);
    const ignored = key('e');
    expect(engine.handleKeyDown(ignored)).toBe(false);
    expect(done).not.toHaveBeenCalled();

    const release = engine.activateScope('list');
    const event = key('e');
    expect(engine.handleKeyDown(event)).toBe(true);
    expect(event.prevented).toBe(true);
    expect(done).toHaveBeenCalledWith({ actionId: 'thread.done', source: 'keyboard' });
    release();
    expect(engine.handleKeyDown(key('e'))).toBe(false);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('toggles split view with mod+backslash from the list', () => {
    const { engine } = setup({ platform: 'mac' });
    const toggle = vi.fn();
    engine.register('mail.toggle_split', toggle);
    engine.activateScope('list');
    const event = key('\\', { code: 'Backslash', metaKey: true });
    expect(engine.handleKeyDown(event)).toBe(true);
    expect(event.prevented).toBe(true);
    expect(toggle).toHaveBeenCalledWith({ actionId: 'mail.toggle_split', source: 'keyboard' });
  });

  it('runs a two-key sequence and swallows the first key', () => {
    const { engine } = setup();
    const inbox = vi.fn();
    engine.register('nav.inbox', inbox);
    const g = key('g');
    expect(engine.handleKeyDown(g)).toBe(true);
    expect(g.prevented).toBe(true);
    expect(engine.pendingChord()).toBe('g');
    expect(engine.handleKeyDown(key('i'))).toBe(true);
    expect(inbox).toHaveBeenCalledTimes(1);
    expect(engine.pendingChord()).toBeNull();
  });

  it('drops a sequence after the timeout and treats the next key on its own', () => {
    const { engine, advance } = setup();
    const inbox = vi.fn();
    const star = vi.fn();
    engine.activateScope('list');
    engine.register('nav.inbox', inbox);
    engine.register('thread.star', star);
    engine.handleKeyDown(key('g'));
    advance(1600);
    expect(engine.pendingChord()).toBeNull();
    engine.handleKeyDown(key('i'));
    expect(inbox).not.toHaveBeenCalled();

    // A key that does not complete the sequence runs its own action.
    engine.handleKeyDown(key('g'));
    advance(200);
    engine.handleKeyDown(key('s'));
    // `g s` is Starred; with no handler for it, `s` falls through to star.
    expect(star).toHaveBeenCalledTimes(1);
  });

  it('does not start a sequence nobody implements', () => {
    const { engine } = setup();
    const event = key('g');
    expect(engine.handleKeyDown(event)).toBe(false);
    expect(event.prevented).toBe(false);
  });

  it('ignores single keys in text fields but lets global ⌘/Ctrl combos through', () => {
    const { engine } = setup();
    engine.activateScope('list');
    const done = vi.fn();
    const palette = vi.fn();
    const search = vi.fn();
    const selectAll = vi.fn();
    engine.register('thread.done', done);
    engine.register('palette.open', palette);
    engine.register('search.focus', search);
    engine.register('list.select_all', selectAll);
    const input = element('INPUT', { type: 'search' });
    expect(engine.handleKeyDown(key('e', { target: input }))).toBe(false);
    expect(engine.handleKeyDown(key('/', { target: input }))).toBe(false);
    expect(engine.handleKeyDown(key('g', { target: input }))).toBe(false);
    // ⌘A in a field selects its text: list.select_all is not global.
    expect(engine.handleKeyDown(key('a', { ctrlKey: true, target: input }))).toBe(false);
    expect(engine.handleKeyDown(key('k', { ctrlKey: true, target: input }))).toBe(true);
    expect([done, search, selectAll].every((fn) => fn.mock.calls.length === 0)).toBe(true);
    expect(palette).toHaveBeenCalledTimes(1);
    const editable = { ...element('DIV'), isContentEditable: true };
    expect(engine.handleKeyDown(key('e', { target: editable }))).toBe(false);
  });

  it('lets the composer’s ⌘/Ctrl chords through while typing in it, and nothing else', () => {
    const { engine } = setup();
    const send = vi.fn();
    const cc = vi.fn();
    const reply = vi.fn();
    engine.register('compose.send', send);
    engine.register('compose.cc', cc);
    engine.register('thread.reply', reply);
    engine.activateScope('reader');
    const editable = { ...element('DIV'), isContentEditable: true };
    // Not in compose scope yet: the chord does nothing.
    expect(engine.handleKeyDown(key('Enter', { ctrlKey: true, target: editable }))).toBe(false);
    const release = engine.activateScope('compose');
    expect(engine.handleKeyDown(key('Enter', { ctrlKey: true, target: editable }))).toBe(true);
    expect(
      engine.handleKeyDown(key('C', { ctrlKey: true, shiftKey: true, target: editable })),
    ).toBe(true);
    // Single keys stay text: `r` types an r.
    expect(engine.handleKeyDown(key('r', { target: editable }))).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(cc).toHaveBeenCalledTimes(1);
    expect(reply).not.toHaveBeenCalled();
    release();
    expect(engine.handleKeyDown(key('Enter', { ctrlKey: true, target: editable }))).toBe(false);
  });

  it('stays out of dialogs and menus unless the action allows it', () => {
    const { engine } = setup();
    engine.activateScope('list');
    const done = vi.fn();
    const palette = vi.fn();
    engine.register('thread.done', done);
    engine.register('palette.open', palette, { allowInOverlay: true });
    const inDialog = element('DIV', { inside: 'role="dialog"' });
    expect(engine.handleKeyDown(key('e', { target: inDialog }))).toBe(false);
    const inMenu = element('DIV', { inside: 'role="menu"' });
    expect(engine.handleKeyDown(key('e', { target: inMenu }))).toBe(false);
    const paletteInput = element('INPUT', { type: 'text', inside: 'role="dialog"' });
    expect(engine.handleKeyDown(key('k', { ctrlKey: true, target: paletteInput }))).toBe(true);
    expect(done).not.toHaveBeenCalled();
    expect(palette).toHaveBeenCalledTimes(1);
  });

  it('leaves Enter on a focused button to the button', () => {
    const { engine } = setup();
    engine.activateScope('list');
    const open = vi.fn();
    engine.register('thread.open', open);
    expect(engine.handleKeyDown(key('Enter', { target: element('BUTTON') }))).toBe(false);
    expect(engine.handleKeyDown(key('o', { target: element('BUTTON') }))).toBe(true);
    expect(engine.handleKeyDown(key('Enter', { target: element('BODY') }))).toBe(true);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('ignores keys while an input method composes', () => {
    const { engine } = setup();
    engine.activateScope('list');
    const done = vi.fn();
    engine.register('thread.done', done);
    expect(engine.handleKeyDown(key('e', { isComposing: true }))).toBe(false);
    expect(engine.handleKeyDown(key('Process', { keyCode: 229 }))).toBe(false);
    expect(engine.handleKeyDown(key('e', { keyCode: 229 }))).toBe(false);
    expect(done).not.toHaveBeenCalled();
  });

  it('ignores events another handler already took, and everything while suspended', () => {
    const { engine } = setup();
    engine.activateScope('list');
    const done = vi.fn();
    engine.register('thread.done', done);
    expect(engine.handleKeyDown(key('e', { defaultPrevented: true }))).toBe(false);
    const resume = engine.suspend();
    expect(engine.handleKeyDown(key('e'))).toBe(false);
    resume();
    expect(engine.handleKeyDown(key('e'))).toBe(true);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('repeats only repeatable actions while a key is held', () => {
    const { engine } = setup();
    engine.activateScope('list');
    const next = vi.fn();
    const done = vi.fn();
    engine.register('list.next', next, { repeatable: true });
    engine.register('thread.done', done);
    engine.handleKeyDown(key('j', { repeat: true }));
    engine.handleKeyDown(key('j', { repeat: true }));
    const held = key('e', { repeat: true });
    expect(engine.handleKeyDown(held)).toBe(true);
    expect(held.prevented).toBe(true);
    expect(next).toHaveBeenCalledTimes(2);
    expect(done).not.toHaveBeenCalled();
  });

  it('uses the latest registration and the enabled check', () => {
    const { engine } = setup();
    engine.activateScope('list');
    const outer = vi.fn();
    const inner = vi.fn();
    let enabled = true;
    engine.register('thread.star', outer);
    const unregister = engine.register('thread.star', inner, { enabled: () => enabled });
    engine.handleKeyDown(key('s'));
    expect(inner).toHaveBeenCalledTimes(1);
    enabled = false;
    expect(engine.isAvailable('thread.star')).toBe(false);
    expect(engine.handleKeyDown(key('s'))).toBe(false);
    unregister();
    engine.handleKeyDown(key('s'));
    expect(outer).toHaveBeenCalledTimes(1);
  });

  it('prefers the reader binding when the list and reader share keys', () => {
    const { engine } = setup({ preset: 'gmail' });
    engine.activateScope('list');
    const close = vi.fn();
    const readToggle = vi.fn();
    engine.register('thread.close', close);
    // A user binds `u` to toggle read in the list as well (not a conflict: different scopes).
    const bindings = { ...engine.getBindings(), 'list.select': ['u'] };
    engine.setBindings(bindings);
    engine.register('list.select', readToggle);
    engine.handleKeyDown(key('u'));
    expect(readToggle).toHaveBeenCalledTimes(1);
    engine.activateScope('reader');
    engine.handleKeyDown(key('u'));
    expect(close).toHaveBeenCalledTimes(1);
    expect(readToggle).toHaveBeenCalledTimes(1);
  });

  it('follows new bindings and lists available actions', () => {
    const { engine } = setup();
    engine.activateScope('list');
    const done = vi.fn();
    engine.register('thread.done', done);
    engine.setBindings({ ...engine.getBindings(), 'thread.done': ['d'] });
    expect(engine.handleKeyDown(key('e'))).toBe(false);
    engine.handleKeyDown(key('d'));
    expect(done).toHaveBeenCalledTimes(1);
    expect(engine.availableActions()).toEqual(['thread.done']);
    expect(engine.run('thread.done')).toBe(true);
    expect(done).toHaveBeenLastCalledWith({ actionId: 'thread.done', source: 'palette' });
    expect(engine.run('thread.star')).toBe(false);
  });

  it('matches ⌘ on macOS and Ctrl elsewhere for mod', () => {
    const mac = setup({ platform: 'mac' }).engine;
    const other = setup({ platform: 'other' }).engine;
    const onMac = vi.fn();
    const onOther = vi.fn();
    mac.register('palette.open', onMac);
    other.register('palette.open', onOther);
    expect(mac.handleKeyDown(key('k', { ctrlKey: true }))).toBe(false);
    mac.handleKeyDown(key('k', { metaKey: true }));
    expect(other.handleKeyDown(key('k', { metaKey: true }))).toBe(false);
    other.handleKeyDown(key('k', { ctrlKey: true }));
    expect(onMac).toHaveBeenCalledTimes(1);
    expect(onOther).toHaveBeenCalledTimes(1);
  });

  it('reports handler errors without throwing', async () => {
    const onError = vi.fn();
    const engine = new ShortcutEngine({
      platform: 'other',
      bindings: resolveShortcuts({ preset: 'cophrase', overrides: {} }).bindings,
      onError,
    });
    engine.activateScope('list');
    engine.register('thread.done', () => {
      throw new Error('sync');
    });
    engine.register('thread.star', () => Promise.reject(new Error('async')));
    expect(() => engine.handleKeyDown(key('e'))).not.toThrow();
    engine.handleKeyDown(key('s'));
    await Promise.resolve();
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it('notifies subscribers about scopes, registrations and bindings', () => {
    const { engine } = setup();
    const listener = vi.fn();
    engine.subscribe(listener);
    const release = engine.activateScope('reader');
    const unregister = engine.register('thread.close', () => {});
    engine.setBindings(engine.getBindings());
    unregister();
    release();
    expect(listener).toHaveBeenCalledTimes(5);
  });
});
