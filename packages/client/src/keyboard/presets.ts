// SPDX-License-Identifier: AGPL-3.0-only

// Built-in shortcut presets. Every action appears in every preset: a list of bindings, or null
// when the preset leaves it unbound (it stays reachable from the command palette).
import type { ShortcutActionId, ShortcutPreset } from '@cophrase/contracts';

export type PresetTable = Readonly<Record<ShortcutActionId, readonly string[] | null>>;

/** Calendar bindings, the same in every preset (`calendar` shadows `global`, so `c` is free). */
const CALENDAR = {
  'nav.calendar': ['g c'],
  'calendar.today': ['t'],
  'calendar.next': ['j', 'n'],
  'calendar.previous': ['k', 'p'],
  'calendar.view_day': ['d'],
  'calendar.view_week': ['w'],
  'calendar.view_month': ['m'],
  'calendar.view_agenda': ['a'],
  'calendar.go_to_date': ['g d'],
  'calendar.create': ['c'],
  'event.open': ['enter'],
  'event.edit': ['e'],
  'event.delete': ['#', 'backspace'],
  'event.respond_yes': ['y'],
  'event.respond_maybe': ['shift+m'],
  'event.respond_no': ['shift+n'],
  'event.join': ['mod+j'],
  'event.next': [']'],
  'event.previous': ['['],
  'thread.schedule_meeting': null,
} as const satisfies Partial<PresetTable>;

/**
 * AI bindings, the same in every preset. `shift+a` ("A for AI") is free in both presets and on
 * the calendar screen (`a` is reply all and agenda; `mod+j` joins a meeting there). Summarize and
 * draft reply stay in the palette and the reader's buttons.
 */
const AI = {
  'ai.dock': ['shift+a'],
  'ai.summarize': null,
  'ai.draft_reply': null,
  'nav.ai_activity': ['g a'],
} as const satisfies Partial<PresetTable>;

/**
 * Layout bindings, the same in every preset. `mod+\` is free in both presets; the reader
 * expands with `shift+enter` (`enter` opens a thread from the list).
 */
const LAYOUT = {
  'mail.toggle_split': ['mod+\\'],
  'mail.expand_reader': ['shift+enter'],
  'shell.focus_tray': ['g t'],
} as const satisfies Partial<PresetTable>;

/** CoPhrase: single keys for triage, `g` sequences for navigation. */
const COPHRASE: PresetTable = {
  'palette.open': ['mod+k'],
  'help.open': ['?'],
  'search.focus': ['/'],
  'home.show': ['g h'],
  'check_in.now': null,
  'nav.inbox': ['g i'],
  'nav.starred': ['g s'],
  'nav.done': ['g d'],
  'nav.snoozed': ['g z'],
  'nav.screener': ['g r'],
  'nav.split_next': [']'],
  'nav.split_previous': ['['],
  'list.next': ['j'],
  'list.previous': ['k'],
  'list.select': ['x'],
  'list.select_all': ['mod+a'],
  'thread.open': ['enter', 'o'],
  'thread.close': ['escape'],
  'thread.done': ['e'],
  'thread.archive': null,
  'thread.unarchive': ['shift+e'],
  'thread.trash': ['#'],
  'thread.spam': ['!'],
  'thread.move': ['v'],
  'thread.label': ['l'],
  'thread.remove_label': ['shift+l'],
  'thread.star': ['s'],
  'thread.read_toggle': ['u'],
  'thread.mark_read': ['shift+i'],
  'thread.mark_unread': ['shift+u'],
  'thread.snooze': ['h'],
  'thread.unsubscribe': ['mod+shift+u'],
  'thread.load_images': null,
  'nav.drafts': null,
  'nav.outbox': null,
  'nav.scheduled': null,
  'compose.new': ['c'],
  'thread.reply': ['r'],
  'thread.reply_all': ['a'],
  'thread.forward': ['f'],
  'thread.remind': null,
  'compose.send': ['mod+enter'],
  'compose.send_later': ['mod+shift+enter'],
  'compose.cc': ['mod+shift+c'],
  'compose.bcc': ['mod+shift+b'],
  'compose.template': ['mod+;'],
  'compose.attach': ['mod+o'],
  'compose.discard': ['mod+shift+d'],
  'compose.fullscreen': ['mod+shift+f'],
  'compose.switch_from': null,
  'compose.remind': null,
  ...CALENDAR,
  ...AI,
  ...LAYOUT,
  undo: ['z'],
};

/** Gmail's documented keyboard shortcuts, where CoPhrase has the action. */
const GMAIL: PresetTable = {
  'palette.open': ['mod+k'],
  'help.open': ['?'],
  'search.focus': ['/'],
  'home.show': null,
  'check_in.now': null,
  'nav.inbox': ['g i'],
  'nav.starred': ['g s'],
  'nav.done': null,
  'nav.snoozed': null,
  'nav.screener': null,
  'nav.split_next': ['`'],
  'nav.split_previous': ['~'],
  'list.next': ['j'],
  'list.previous': ['k'],
  'list.select': ['x'],
  'list.select_all': ['* a'],
  'thread.open': ['o', 'enter'],
  'thread.close': ['u', 'escape'],
  'thread.done': null,
  'thread.archive': ['e'],
  'thread.unarchive': null,
  'thread.trash': ['#'],
  'thread.spam': ['!'],
  'thread.move': ['v'],
  'thread.label': ['l'],
  'thread.remove_label': ['y'],
  'thread.star': ['s'],
  'thread.read_toggle': null,
  'thread.mark_read': ['shift+i'],
  'thread.mark_unread': ['shift+u'],
  'thread.snooze': ['b'],
  'thread.unsubscribe': null,
  'thread.load_images': null,
  'nav.drafts': ['g d'],
  'nav.outbox': null,
  'nav.scheduled': null,
  'compose.new': ['c'],
  'thread.reply': ['r'],
  'thread.reply_all': ['a'],
  'thread.forward': ['f'],
  'thread.remind': null,
  'compose.send': ['mod+enter'],
  'compose.send_later': ['mod+shift+enter'],
  'compose.cc': ['mod+shift+c'],
  'compose.bcc': ['mod+shift+b'],
  'compose.template': ['mod+;'],
  'compose.attach': ['mod+o'],
  'compose.discard': ['mod+shift+d'],
  'compose.fullscreen': ['mod+shift+f'],
  'compose.switch_from': null,
  'compose.remind': null,
  ...CALENDAR,
  ...AI,
  ...LAYOUT,
  undo: ['z'],
};

export const PRESETS: Readonly<Record<ShortcutPreset, PresetTable>> = {
  cophrase: COPHRASE,
  gmail: GMAIL,
};

export const PRESET_LABELS: Readonly<Record<ShortcutPreset, string>> = {
  cophrase: 'CoPhrase',
  gmail: 'Gmail',
};
