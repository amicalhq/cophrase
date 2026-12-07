// SPDX-License-Identifier: AGPL-3.0-only

import { firstName as givenName } from '@cophrase/client';
import type { Address, MailView, ThreadSummary } from '@cophrase/contracts';

/** The built-in list views (everything but `label:<id>`). */
export const BUILT_IN_VIEWS = [
  'inbox',
  'starred',
  'unread',
  'sent',
  'drafts',
  'all',
  'spam',
  'trash',
] as const;
export type BuiltInView = (typeof BUILT_IN_VIEWS)[number];

export function isBuiltInView(view: string): view is BuiltInView {
  return (BUILT_IN_VIEWS as readonly string[]).includes(view);
}

/** `label:<id>` views carry a label id. */
export function viewLabelId(view: MailView): string | undefined {
  return view.startsWith('label:') ? view.slice(6) : undefined;
}

const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const dayMonth = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const full = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
});
const long = new Intl.DateTimeFormat(undefined, {
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

/** List time: today → 9:41 AM, this year → Oct 3, older → Oct 3, 2024. */
export function listTime(iso: string, now = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  if (date.toDateString() === now.toDateString()) return time.format(date);
  if (date.getFullYear() === now.getFullYear()) return dayMonth.format(date);
  return full.format(date);
}

/** Message time in the reader: like the list, plus the time for older days. */
export function messageTime(iso: string, now = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  if (date.toDateString() === now.toDateString()) return time.format(date);
  return `${listTime(iso, now)}, ${time.format(date)}`;
}

export function longTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : long.format(date);
}

/**
 * A participant's first name: "Last, First" gives First and quotes are dropped (the shared
 * `firstName`); a name that gives none falls back to its first word without a trailing comma,
 * and no name to the address's local part.
 */
export function firstName(address: Pick<Address, 'name' | 'email'>): string {
  const given = givenName(address.name);
  if (given) return given;
  const name = address.name?.trim();
  if (!name) return address.email.split('@')[0] || address.email;
  // A trailing comma would read as a separator in "Doe,, me".
  return name.split(/\s+/)[0]?.replace(/,+$/, '') || name;
}

export function displayName(address: Address | null | undefined): string {
  if (!address) return 'Unknown sender';
  return address.name?.trim() || address.email;
}

/**
 * The sender column: one participant by full name, several by first names ("Priya,
 * Marcus, me"), the account owner as "me".
 */
export function participantsLabel(thread: ThreadSummary, myAddresses: ReadonlySet<string>): string {
  const people = thread.participants;
  if (people.length === 0) return '(no sender)';
  const isMe = (a: Address) => myAddresses.has(a.email.toLowerCase());
  if (people.length === 1) return isMe(people[0]!) ? 'me' : displayName(people[0]);
  const shown = people.slice(-3).map((a) => (isMe(a) ? 'me' : firstName(a)));
  return shown.join(', ');
}

export function recipientsLabel(
  to: Address[],
  cc: Address[],
  myAddresses: ReadonlySet<string>,
): string {
  const names = [...to, ...cc].map((a) =>
    myAddresses.has(a.email.toLowerCase()) ? 'me' : firstName(a),
  );
  return names.length ? `to ${names.join(', ')}` : '';
}

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const VIEW_TITLES: Record<BuiltInView, string> = {
  inbox: 'Inbox',
  starred: 'Starred',
  unread: 'Unread',
  sent: 'Sent',
  drafts: 'Drafts',
  all: 'All mail',
  spam: 'Spam',
  trash: 'Trash',
};

export const EMPTY_VIEW: Record<BuiltInView, [string, string]> = {
  inbox: ['Inbox zero', 'Nothing new. Enjoy the quiet.'],
  starred: ['No starred threads', 'Star a thread in your mail app and it shows up here.'],
  unread: ['All caught up', 'There is nothing unread.'],
  sent: ['Nothing sent yet', 'Mail you send appears here.'],
  drafts: ['No drafts', 'Drafts you start appear here.'],
  all: ['No mail yet', 'Mail appears here as your accounts sync.'],
  spam: ['No spam', 'Your provider has not flagged anything.'],
  trash: ['Trash is empty', 'Deleted mail appears here.'],
};

export function formatCount(n: number): string {
  return n.toLocaleString();
}

/** A shortcut as compact key caps for a hint (`⌘↵`, `⇧↵`, `G I`), or undefined without one. */
export function keyCaps(
  shortcut: { keys: readonly (readonly string[])[] } | undefined,
): string | undefined {
  return shortcut?.keys.map((chord) => chord.join('')).join(' ');
}
