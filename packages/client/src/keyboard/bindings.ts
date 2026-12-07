// SPDX-License-Identifier: AGPL-3.0-only

// Bindings in canonical form, resolution of a preset plus overrides, conflict detection and
// display labels. The grammar itself (`mod+k`, `shift+i`, `g i`) lives in the contracts.
import {
  parseBinding,
  SHORTCUT_ACTION_IDS,
  SHORTCUT_ACTIONS,
  type Chord,
  type ShortcutActionId,
  type ShortcutPreset,
  type ShortcutScope,
} from '@cophrase/contracts';
import { PRESETS } from './presets.ts';

/** `mod` is ⌘ on macOS and Ctrl elsewhere; the platform also decides how keys are labelled. */
export type KeyboardPlatform = 'mac' | 'other';

export function detectPlatform(
  nav: { platform?: string; userAgent?: string } | undefined = globalThis.navigator,
): KeyboardPlatform {
  const text = `${nav?.platform ?? ''} ${nav?.userAgent ?? ''}`;
  return /Mac|iPhone|iPad|iPod/i.test(text) ? 'mac' : 'other';
}

/** Bindings per action, in canonical form. An empty list means the action is unbound. */
export type ResolvedBindings = Readonly<Record<ShortcutActionId, readonly string[]>>;

const LETTER = /^[a-z]$/;

function canonicalChord(chord: Chord, platform: KeyboardPlatform): string {
  let { mod, ctrl, meta } = chord;
  // `ctrl` is `mod` off macOS and `meta` is `mod` on it, so either spelling matches.
  if (platform === 'mac' && meta) [mod, meta] = [true, false];
  if (platform === 'other' && ctrl) [mod, ctrl] = [true, false];
  // A symbol already says whether Shift was held (`?`, `#`, `!`), so Shift is ignored for it.
  const shift = chord.shift && (LETTER.test(chord.key) || chord.key.length > 1);
  const parts: string[] = [];
  if (mod) parts.push('mod');
  if (ctrl) parts.push('ctrl');
  if (chord.alt) parts.push('alt');
  if (shift) parts.push('shift');
  if (meta) parts.push('meta');
  parts.push(chord.key);
  return parts.join('+');
}

/**
 * The canonical spelling of a binding on a platform (`ctrl+k` and `mod+k` are the same off
 * macOS), or null when it is not valid grammar.
 */
export function canonicalBinding(
  binding: string,
  platform: KeyboardPlatform = 'other',
): string | null {
  const chords = parseBinding(binding);
  if (!chords) return null;
  return chords.map((chord) => canonicalChord(chord, platform)).join(' ');
}

/** The first chord of a binding (for sequences, the prefix that waits for the second). */
export function firstChord(binding: string): string {
  return binding.split(' ')[0]!;
}

/** Whether a binding's first chord holds ⌘/Ctrl, so it may fire while typing in a field. */
export function hasCommandModifier(binding: string): boolean {
  const parts = firstChord(binding).split('+');
  return (
    parts.length > 1 && parts.slice(0, -1).some((p) => p === 'mod' || p === 'ctrl' || p === 'meta')
  );
}

export interface ShortcutsValue {
  preset: ShortcutPreset;
  overrides: Partial<Record<ShortcutActionId, readonly string[] | null>>;
}

/** Whether two actions can be live at the same time (a global action is live everywhere). */
export function scopesOverlap(a: ShortcutActionId, b: ShortcutActionId): boolean {
  const left: readonly ShortcutScope[] = SHORTCUT_ACTIONS[a];
  const right: readonly ShortcutScope[] = SHORTCUT_ACTIONS[b];
  // `calendar` outranks `global` on the calendar screen, so a calendar-only action may reuse a
  // global action's keys (and only a global one's).
  const calendarOnly = (scopes: readonly ShortcutScope[]) =>
    scopes.length > 0 && scopes.every((scope) => scope === 'calendar');
  const globalOnly = (scopes: readonly ShortcutScope[]) =>
    scopes.length > 0 && scopes.every((scope) => scope === 'global');
  if ((calendarOnly(left) && globalOnly(right)) || (calendarOnly(right) && globalOnly(left))) {
    return false;
  }
  if (left.includes('global') || right.includes('global')) return true;
  return left.some((scope) => right.includes(scope));
}

export interface ShortcutConflict {
  /** The binding of `actions[0]` that collides. */
  binding: string;
  /** `same`: identical bindings; `prefix`: one is the first chord of the other's sequence. */
  kind: 'same' | 'prefix';
  actions: readonly [ShortcutActionId, ShortcutActionId];
}

function collides(a: string, b: string): ShortcutConflict['kind'] | null {
  if (a === b) return 'same';
  const aSeq = a.includes(' ');
  const bSeq = b.includes(' ');
  if (aSeq !== bSeq && (aSeq ? firstChord(a) === b : firstChord(b) === a)) return 'prefix';
  return null;
}

/** Pairs of actions whose bindings collide in a scope they share. */
export function findConflicts(
  bindings: Partial<Record<ShortcutActionId, readonly string[]>>,
): ShortcutConflict[] {
  const conflicts: ShortcutConflict[] = [];
  const ids = SHORTCUT_ACTION_IDS.filter((id) => (bindings[id]?.length ?? 0) > 0);
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const a = ids[i]!;
      const b = ids[j]!;
      if (!scopesOverlap(a, b)) continue;
      for (const left of bindings[a]!) {
        for (const right of bindings[b]!) {
          const kind = collides(left, right);
          if (kind) conflicts.push({ binding: left, kind, actions: [a, b] });
        }
      }
    }
  }
  // An action bound twice to the same keys is harmless and not reported.
  return conflicts;
}

/**
 * The actions a new binding for `actionId` would collide with, given the current bindings
 * (the action's own bindings are ignored).
 */
export function conflictsFor(
  actionId: ShortcutActionId,
  binding: string,
  bindings: ResolvedBindings,
): ShortcutActionId[] {
  const out: ShortcutActionId[] = [];
  for (const other of SHORTCUT_ACTION_IDS) {
    if (other === actionId || !scopesOverlap(actionId, other)) continue;
    if (bindings[other].some((existing) => collides(binding, existing))) out.push(other);
  }
  return out;
}

function canonicalList(list: readonly string[], platform: KeyboardPlatform): string[] {
  const out: string[] = [];
  for (const binding of list) {
    const canonical = canonicalBinding(binding, platform);
    if (canonical && !out.includes(canonical)) out.push(canonical);
  }
  return out;
}

/** The preset's own bindings, canonical for the platform. */
export function presetBindings(
  preset: ShortcutPreset,
  platform: KeyboardPlatform = 'other',
): ResolvedBindings {
  const table = PRESETS[preset];
  return Object.fromEntries(
    SHORTCUT_ACTION_IDS.map((id) => [id, canonicalList(table[id] ?? [], platform)]),
  ) as Record<ShortcutActionId, string[]>;
}

export interface ResolvedShortcuts {
  bindings: ResolvedBindings;
  /** Actions whose bindings come from the user rather than the preset. */
  overridden: ReadonlySet<ShortcutActionId>;
  /** Collisions left after resolution (only possible between two user overrides). */
  conflicts: ShortcutConflict[];
}

/**
 * The preset with the user's overrides on top. An override replaces the action's bindings
 * (null unbinds it). A preset binding that collides with a user binding is dropped, so the
 * user's choice wins after switching presets.
 */
export function resolveShortcuts(
  value: ShortcutsValue,
  platform: KeyboardPlatform = 'other',
): ResolvedShortcuts {
  const preset = presetBindings(value.preset, platform);
  const overridden = new Set<ShortcutActionId>();
  const result = {} as Record<ShortcutActionId, string[]>;
  for (const id of SHORTCUT_ACTION_IDS) {
    const override = value.overrides[id];
    if (override === undefined) {
      result[id] = [...preset[id]];
    } else {
      overridden.add(id);
      result[id] = override === null ? [] : canonicalList(override, platform);
    }
  }
  for (const id of SHORTCUT_ACTION_IDS) {
    if (overridden.has(id)) continue;
    result[id] = result[id].filter((binding) =>
      [...overridden].every(
        (other) =>
          !scopesOverlap(id, other) ||
          result[other].every((theirs) => collides(binding, theirs) === null),
      ),
    );
  }
  return { bindings: result, overridden, conflicts: findConflicts(result) };
}

/**
 * The override map after giving `actionId` the bindings `next`: the entry is dropped when
 * `next` equals the preset, and stored as null when `next` is empty.
 */
export function withOverride(
  value: ShortcutsValue,
  actionId: ShortcutActionId,
  next: readonly string[],
  platform: KeyboardPlatform = 'other',
): ShortcutsValue['overrides'] {
  const overrides = { ...value.overrides };
  const preset = presetBindings(value.preset, platform)[actionId];
  const canonical = canonicalList(next, platform);
  const same =
    canonical.length === preset.length && canonical.every((binding, i) => binding === preset[i]);
  if (same) delete overrides[actionId];
  else overrides[actionId] = canonical.length === 0 ? null : canonical;
  return overrides;
}

const NAMED_LABELS: Record<string, { mac: string; other: string; spoken: string }> = {
  enter: { mac: '↵', other: 'Enter', spoken: 'Enter' },
  escape: { mac: 'Esc', other: 'Esc', spoken: 'Escape' },
  tab: { mac: 'Tab', other: 'Tab', spoken: 'Tab' },
  space: { mac: 'Space', other: 'Space', spoken: 'Space' },
  backspace: { mac: '⌫', other: 'Backspace', spoken: 'Backspace' },
  delete: { mac: '⌦', other: 'Del', spoken: 'Delete' },
  up: { mac: '↑', other: '↑', spoken: 'Up arrow' },
  down: { mac: '↓', other: '↓', spoken: 'Down arrow' },
  left: { mac: '←', other: '←', spoken: 'Left arrow' },
  right: { mac: '→', other: '→', spoken: 'Right arrow' },
  home: { mac: 'Home', other: 'Home', spoken: 'Home' },
  end: { mac: 'End', other: 'End', spoken: 'End' },
  pageup: { mac: 'PgUp', other: 'PgUp', spoken: 'Page up' },
  pagedown: { mac: 'PgDn', other: 'PgDn', spoken: 'Page down' },
};

const MODIFIER_LABELS: Record<
  string,
  { mac: string; other: string; spoken: (p: KeyboardPlatform) => string }
> = {
  mod: { mac: '⌘', other: 'Ctrl', spoken: (p) => (p === 'mac' ? 'Command' : 'Control') },
  ctrl: { mac: '⌃', other: 'Ctrl', spoken: () => 'Control' },
  alt: { mac: '⌥', other: 'Alt', spoken: (p) => (p === 'mac' ? 'Option' : 'Alt') },
  shift: { mac: '⇧', other: 'Shift', spoken: () => 'Shift' },
  meta: { mac: '⌘', other: 'Win', spoken: (p) => (p === 'mac' ? 'Command' : 'Windows') },
};

function keyLabel(key: string, platform: KeyboardPlatform): string {
  const named = NAMED_LABELS[key];
  if (named) return named[platform];
  if (/^f\d+$/.test(key)) return key.toUpperCase();
  return key.length === 1 ? key.toUpperCase() : key;
}

/** Key caps per chord, e.g. `mod+k` → [['⌘', 'K']], `g i` → [['G'], ['I']]. */
export function bindingKeys(binding: string, platform: KeyboardPlatform): string[][] {
  return binding.split(' ').map((chord) => {
    const parts = chord.split('+');
    const key = parts.pop()!;
    return [...parts.map((m) => MODIFIER_LABELS[m]?.[platform] ?? m), keyLabel(key, platform)];
  });
}

/** A spoken form for screen readers: `mod+k` → "Command K", `g i` → "G then I". */
export function describeBinding(binding: string, platform: KeyboardPlatform): string {
  return binding
    .split(' ')
    .map((chord) => {
      const parts = chord.split('+');
      const key = parts.pop()!;
      const mods = parts.map((m) => MODIFIER_LABELS[m]?.spoken(platform) ?? m);
      const named = NAMED_LABELS[key]?.spoken;
      return [...mods, named ?? keyLabel(key, platform)].join(' ');
    })
    .join(' then ');
}
