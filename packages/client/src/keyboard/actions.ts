// SPDX-License-Identifier: AGPL-3.0-only

// What each action is called and where it is listed (palette, cheat sheet, settings).
import type { ShortcutActionId } from '@cophrase/contracts';

export type ActionGroup =
  'General' | 'Navigation' | 'List' | 'Triage' | 'Reader' | 'Compose' | 'Calendar' | 'AI';

export const ACTION_GROUPS: readonly ActionGroup[] = [
  'General',
  'Navigation',
  'List',
  'Triage',
  'Reader',
  'Compose',
  'Calendar',
  'AI',
];

export interface ActionInfo {
  title: string;
  group: ActionGroup;
  /** Extra words the palette matches on. */
  keywords?: readonly string[];
}

export const ACTION_INFO: Readonly<Record<ShortcutActionId, ActionInfo>> = {
  'palette.open': { title: 'Open command palette', group: 'General', keywords: ['commands'] },
  'help.open': {
    title: 'Show keyboard shortcuts',
    group: 'General',
    keywords: ['help', 'cheat sheet', 'keys'],
  },
  'search.focus': { title: 'Search mail', group: 'General', keywords: ['find'] },
  undo: { title: 'Undo', group: 'General', keywords: ['revert'] },
  'home.show': { title: 'Go to Home', group: 'Navigation' },
  'check_in.now': { title: 'Check in now', group: 'Navigation', keywords: ['held', 'deliver'] },
  'nav.inbox': { title: 'Go to Inbox', group: 'Navigation' },
  'nav.starred': { title: 'Go to Starred', group: 'Navigation' },
  'nav.done': { title: 'Go to Done', group: 'Navigation' },
  'nav.snoozed': { title: 'Go to Snoozed', group: 'Navigation' },
  'nav.screener': { title: 'Go to Screener', group: 'Navigation' },
  'nav.split_next': { title: 'Next inbox tab', group: 'Navigation', keywords: ['split'] },
  'nav.split_previous': { title: 'Previous inbox tab', group: 'Navigation', keywords: ['split'] },
  'list.next': { title: 'Next thread', group: 'List', keywords: ['down', 'older'] },
  'list.previous': { title: 'Previous thread', group: 'List', keywords: ['up', 'newer'] },
  'list.select': { title: 'Select thread', group: 'List', keywords: ['check'] },
  'list.select_all': { title: 'Select all threads', group: 'List' },
  'thread.open': { title: 'Open thread', group: 'List' },
  'thread.close': { title: 'Close thread', group: 'Reader', keywords: ['back'] },
  'thread.done': { title: 'Mark done', group: 'Triage', keywords: ['archive'] },
  'thread.archive': { title: 'Archive', group: 'Triage' },
  'thread.unarchive': { title: 'Move to Inbox', group: 'Triage', keywords: ['unarchive'] },
  'thread.trash': { title: 'Move to Trash', group: 'Triage', keywords: ['delete'] },
  'thread.spam': { title: 'Report spam', group: 'Triage', keywords: ['junk'] },
  'thread.move': { title: 'Move to…', group: 'Triage', keywords: ['folder'] },
  'thread.label': { title: 'Label…', group: 'Triage', keywords: ['tag'] },
  'thread.remove_label': { title: 'Remove label', group: 'Triage' },
  'thread.star': { title: 'Star or unstar', group: 'Triage', keywords: ['flag'] },
  'thread.read_toggle': { title: 'Toggle read', group: 'Triage', keywords: ['unread'] },
  'thread.mark_read': { title: 'Mark as read', group: 'Triage' },
  'thread.mark_unread': { title: 'Mark as unread', group: 'Triage' },
  'thread.snooze': { title: 'Snooze…', group: 'Triage', keywords: ['later', 'remind'] },
  'thread.unsubscribe': { title: 'Unsubscribe', group: 'Reader' },
  'thread.load_images': { title: 'Load remote images', group: 'Reader', keywords: ['pictures'] },
  'nav.drafts': { title: 'Go to Drafts', group: 'Navigation' },
  'nav.outbox': { title: 'Go to Outbox', group: 'Navigation', keywords: ['queued', 'failed'] },
  'nav.scheduled': { title: 'Go to Scheduled', group: 'Navigation', keywords: ['send later'] },
  'compose.new': { title: 'Compose', group: 'Compose', keywords: ['new', 'write'] },
  'thread.reply': { title: 'Reply', group: 'Compose' },
  'thread.reply_all': { title: 'Reply all', group: 'Compose' },
  'thread.forward': { title: 'Forward', group: 'Compose' },
  'thread.remind': {
    title: 'Remind me if no reply…',
    group: 'Compose',
    keywords: ['follow up', 'reminder'],
  },
  'compose.send': { title: 'Send', group: 'Compose' },
  'compose.send_later': { title: 'Send later…', group: 'Compose', keywords: ['schedule'] },
  'compose.cc': { title: 'Add Cc', group: 'Compose' },
  'compose.bcc': { title: 'Add Bcc', group: 'Compose' },
  'compose.template': { title: 'Insert template…', group: 'Compose', keywords: ['snippet'] },
  'compose.attach': { title: 'Attach files…', group: 'Compose', keywords: ['attachment'] },
  'compose.discard': { title: 'Discard draft', group: 'Compose', keywords: ['delete'] },
  'compose.fullscreen': { title: 'Full screen', group: 'Compose', keywords: ['expand'] },
  'compose.switch_from': {
    title: 'Switch From…',
    group: 'Compose',
    keywords: ['alias', 'identity'],
  },
  'compose.remind': {
    title: 'Remind me if no reply…',
    group: 'Compose',
    keywords: ['follow up', 'reminder'],
  },
  'nav.calendar': { title: 'Go to Calendar', group: 'Navigation', keywords: ['events'] },
  'calendar.today': { title: 'Go to today', group: 'Calendar' },
  'calendar.next': { title: 'Next period', group: 'Calendar', keywords: ['forward'] },
  'calendar.previous': { title: 'Previous period', group: 'Calendar', keywords: ['back'] },
  'calendar.view_day': { title: 'Day view', group: 'Calendar' },
  'calendar.view_week': { title: 'Week view', group: 'Calendar' },
  'calendar.view_month': { title: 'Month view', group: 'Calendar' },
  'calendar.view_agenda': { title: 'Agenda view', group: 'Calendar', keywords: ['list'] },
  'calendar.go_to_date': { title: 'Go to date…', group: 'Calendar', keywords: ['jump'] },
  'calendar.create': { title: 'New event', group: 'Calendar', keywords: ['create', 'meeting'] },
  'event.open': { title: 'Open event', group: 'Calendar' },
  'event.edit': { title: 'Edit event', group: 'Calendar' },
  'event.delete': { title: 'Delete event', group: 'Calendar', keywords: ['cancel', 'remove'] },
  'event.respond_yes': { title: 'Accept', group: 'Calendar', keywords: ['rsvp', 'yes'] },
  'event.respond_maybe': { title: 'Maybe', group: 'Calendar', keywords: ['rsvp', 'tentative'] },
  'event.respond_no': { title: 'Decline', group: 'Calendar', keywords: ['rsvp', 'no'] },
  'event.join': { title: 'Join meeting', group: 'Calendar', keywords: ['video', 'call'] },
  'event.next': { title: 'Next event', group: 'Calendar' },
  'event.previous': { title: 'Previous event', group: 'Calendar' },
  'thread.schedule_meeting': {
    title: 'Schedule meeting',
    group: 'Reader',
    keywords: ['calendar', 'event'],
  },
  'ai.dock': {
    title: 'Open AI',
    group: 'AI',
    keywords: ['assistant', 'chat', 'ask', 'dock', 'approvals', 'suggestions'],
  },
  'ai.summarize': { title: 'Summarize thread', group: 'AI', keywords: ['ai', 'summary', 'tldr'] },
  'ai.draft_reply': {
    title: 'Draft reply with AI',
    group: 'AI',
    keywords: ['ai', 'write', 'respond'],
  },
  'nav.ai_activity': {
    title: 'Go to AI Activity',
    group: 'AI',
    keywords: ['ai', 'log', 'history', 'automations'],
  },
  'mail.toggle_split': {
    title: 'Toggle split view',
    group: 'Reader',
    keywords: ['layout', 'preview', 'pane', 'full view'],
  },
  'mail.expand_reader': {
    title: 'Expand to full view',
    group: 'Reader',
    keywords: ['layout', 'maximize', 'open'],
  },
  'shell.focus_tray': {
    title: 'Focus tray',
    group: 'General',
    keywords: ['drafts', 'conversations', 'minimized', 'dock'],
  },
};
