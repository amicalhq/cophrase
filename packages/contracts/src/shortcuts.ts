// SPDX-License-Identifier: Apache-2.0

// Keyboard shortcuts. Action IDs and the binding grammar live
// here so the server can validate `user_settings.shortcuts`; presets are client data.
import { z } from 'zod';

/**
 * Where an action is available. `global` bindings apply everywhere outside text fields. In
 * `compose` (the composer has focus) only `mod+` chords fire, as in any text field. `calendar`
 * (the calendar screen) outranks `global` for the same keys; conflict detection allows that
 * shadowing for `calendar` over `global` only (`c` creates an event there, composes elsewhere).
 */
export const SHORTCUT_SCOPES = ['global', 'list', 'reader', 'home', 'compose', 'calendar'] as const;
export type ShortcutScope = (typeof SHORTCUT_SCOPES)[number];

/** Every bindable action and the scopes it runs in. */
export const SHORTCUT_ACTIONS = {
  'palette.open': ['global'],
  'help.open': ['global'],
  'search.focus': ['global'],
  'home.show': ['global'],
  'check_in.now': ['global', 'home'],
  'nav.inbox': ['global'],
  'nav.starred': ['global'],
  'nav.done': ['global'],
  'nav.snoozed': ['global'],
  'nav.screener': ['global'],
  'nav.split_next': ['list'],
  'nav.split_previous': ['list'],
  'list.next': ['list', 'reader'],
  'list.previous': ['list', 'reader'],
  'list.select': ['list'],
  'list.select_all': ['list'],
  'thread.open': ['list'],
  'thread.close': ['reader'],
  'thread.done': ['list', 'reader'],
  'thread.archive': ['list', 'reader'],
  'thread.unarchive': ['list', 'reader'],
  'thread.trash': ['list', 'reader'],
  'thread.spam': ['list', 'reader'],
  'thread.move': ['list', 'reader'],
  'thread.label': ['list', 'reader'],
  'thread.remove_label': ['list', 'reader'],
  'thread.star': ['list', 'reader'],
  'thread.read_toggle': ['list', 'reader'],
  'thread.mark_read': ['list', 'reader'],
  'thread.mark_unread': ['list', 'reader'],
  'thread.snooze': ['list', 'reader'],
  'thread.unsubscribe': ['reader'],
  'thread.load_images': ['reader'],
  'compose.new': ['global'],
  'thread.reply': ['list', 'reader'],
  'thread.reply_all': ['list', 'reader'],
  'thread.forward': ['list', 'reader'],
  'thread.remind': ['reader'],
  'compose.send': ['compose'],
  'compose.send_later': ['compose'],
  'compose.cc': ['compose'],
  'compose.bcc': ['compose'],
  'compose.template': ['compose'],
  'compose.attach': ['compose'],
  'compose.discard': ['compose'],
  'compose.fullscreen': ['compose'],
  'compose.switch_from': ['compose'],
  'compose.remind': ['compose'],
  'nav.drafts': ['global'],
  'nav.outbox': ['global'],
  'nav.scheduled': ['global'],
  'nav.calendar': ['global'],
  'calendar.today': ['calendar'],
  'calendar.next': ['calendar'],
  'calendar.previous': ['calendar'],
  'calendar.view_day': ['calendar'],
  'calendar.view_week': ['calendar'],
  'calendar.view_month': ['calendar'],
  'calendar.view_agenda': ['calendar'],
  'calendar.go_to_date': ['calendar'],
  'calendar.create': ['calendar'],
  'event.open': ['calendar'],
  'event.edit': ['calendar'],
  'event.delete': ['calendar'],
  'event.respond_yes': ['calendar'],
  'event.respond_maybe': ['calendar'],
  'event.respond_no': ['calendar'],
  'event.join': ['calendar'],
  'event.next': ['calendar'],
  'event.previous': ['calendar'],
  'thread.schedule_meeting': ['reader'],
  /** Opens or minimizes the AI dock (bottom right). */
  'ai.dock': ['global'],
  /** Summarizes the thread open in the reader. */
  'ai.summarize': ['reader'],
  /** Drafts a reply to the thread open in the reader with AI. */
  'ai.draft_reply': ['reader'],
  /** Opens AI Activity (what AI ran, why and what changed). */
  'nav.ai_activity': ['global'],
  /** Switches the current mail view between full view and split view (list beside reader). */
  'mail.toggle_split': ['list', 'reader'],
  /** Expands the reader from split view to full view. */
  'mail.expand_reader': ['reader'],
  /** Moves focus to the bottom tray (open drafts and AI conversations). */
  'shell.focus_tray': ['global'],
  undo: ['global'],
} as const satisfies Record<string, readonly ShortcutScope[]>;

export type ShortcutActionId = keyof typeof SHORTCUT_ACTIONS;
export const SHORTCUT_ACTION_IDS = Object.keys(SHORTCUT_ACTIONS) as ShortcutActionId[];
export const ShortcutActionId = z.enum(
  SHORTCUT_ACTION_IDS as [ShortcutActionId, ...ShortcutActionId[]],
);

export const SHORTCUT_MODIFIERS = ['mod', 'ctrl', 'alt', 'shift', 'meta'] as const;
const NAMED_KEYS = [
  'enter',
  'escape',
  'tab',
  'space',
  'backspace',
  'delete',
  'up',
  'down',
  'left',
  'right',
  'home',
  'end',
  'pageup',
  'pagedown',
  ...Array.from({ length: 12 }, (_, i) => `f${i + 1}`),
] as const;
const NAMED = new Set<string>(NAMED_KEYS);

export interface Chord {
  /** ⌘ on macOS, Ctrl elsewhere. */
  mod: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  /** A single printable character (lowercase letter, digit or symbol) or a named key. */
  key: string;
}

function parseChord(text: string): Chord | null {
  const parts = text.split('+');
  const key = parts.pop();
  if (!key) return null;
  const chord: Chord = { mod: false, ctrl: false, alt: false, shift: false, meta: false, key };
  for (const part of parts) {
    if (!(SHORTCUT_MODIFIERS as readonly string[]).includes(part)) return null;
    const name = part as (typeof SHORTCUT_MODIFIERS)[number];
    if (chord[name]) return null;
    chord[name] = true;
  }
  if (chord.mod && (chord.ctrl || chord.meta)) return null;
  const printable = key.length === 1 && key >= '!' && key <= '~' && !/[A-Z]/.test(key);
  if (!printable && !NAMED.has(key)) return null;
  return chord;
}

/**
 * A binding is one chord or a sequence of two separated by a space: `e`, `#`, `shift+i`,
 * `mod+k`, `g i`. Modifiers come first, lowercase, joined by `+`; letters are lowercase (use
 * `shift+` for capitals). Returns null when the binding is not valid.
 */
export function parseBinding(binding: string): Chord[] | null {
  const chords = binding.split(' ');
  if (chords.length < 1 || chords.length > 2) return null;
  const parsed: Chord[] = [];
  for (const text of chords) {
    const chord = parseChord(text);
    if (!chord) return null;
    parsed.push(chord);
  }
  return parsed;
}

export const ShortcutBinding = z
  .string()
  .max(40)
  .refine((value) => parseBinding(value) !== null, 'Invalid shortcut binding');
export type ShortcutBinding = z.infer<typeof ShortcutBinding>;

export const SHORTCUT_PRESETS = ['cophrase', 'gmail'] as const;
export const ShortcutPreset = z.enum(SHORTCUT_PRESETS);
export type ShortcutPreset = z.infer<typeof ShortcutPreset>;
