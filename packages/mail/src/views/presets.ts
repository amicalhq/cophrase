// SPDX-License-Identifier: AGPL-3.0-only

// Built-in views. Every user has them without a seeding write: a preset's id is derived from the
// user and its key, and the `views` row exists only once the user changes it (rename, hide,
// reorder). The view entity merges the stored rows with the presets not stored yet.
import type { VIEW_PRESETS } from '@cophrase/contracts';
import { type View, type ViewQueryShape } from '@cophrase/contracts';
import { idFromUuid, type Id } from '@cophrase/ids';
import { createHash } from 'node:crypto';

export type PresetKey = (typeof VIEW_PRESETS)[number];

/** Presets every user gets (per-mailbox inboxes are reached through the mailbox list). */
export const SEEDED_PRESETS = [
  'inbox',
  'starred',
  'done',
  'snoozed',
  'screener',
  'sent',
  'drafts',
  'all',
  'spam',
  'trash',
] as const satisfies readonly PresetKey[];

const PRESET_DEFAULTS: Record<
  (typeof SEEDED_PRESETS)[number],
  { name: string; icon: string; raw: string; hidden?: boolean }
> = {
  inbox: { name: 'Inbox', icon: 'inbox', raw: 'in:inbox' },
  starred: { name: 'Starred', icon: 'star', raw: 'is:starred' },
  done: { name: 'Done', icon: 'check', raw: '' },
  snoozed: { name: 'Snoozed', icon: 'clock', raw: '' },
  // Shown once the screener is on (its behaviour lives with the senders feature).
  screener: { name: 'Screener', icon: 'filter', raw: '', hidden: true },
  sent: { name: 'Sent', icon: 'send', raw: 'in:sent' },
  drafts: { name: 'Drafts', icon: 'file', raw: 'in:drafts' },
  all: { name: 'All mail', icon: 'archive', raw: '' },
  spam: { name: 'Spam', icon: 'alert-octagon', raw: 'in:spam' },
  trash: { name: 'Trash', icon: 'trash', raw: 'in:trash' },
};

/** A preset's fixed query (its clauses are not editable). */
export function presetQuery(key: PresetKey): ViewQueryShape {
  switch (key) {
    case 'inbox':
    case 'mailbox_inbox':
      return { raw: 'in:inbox', clauses: [{ kind: 'in', value: 'inbox', negated: false }] };
    case 'starred':
      return { raw: 'is:starred', clauses: [{ kind: 'is', value: 'starred', negated: false }] };
    case 'sent':
    case 'drafts':
    case 'spam':
    case 'trash':
      return { raw: `in:${key}`, clauses: [{ kind: 'in', value: key, negated: false }] };
    default:
      return { raw: '', clauses: [] };
  }
}

/** The stable id of a user's preset (a UUIDv8 from a hash, as a `vw_` TypeID). */
export function presetViewId(userId: Id<'usr'>, key: PresetKey): Id<'vw'> {
  const bytes = createHash('sha256')
    .update(`view-preset:${userId}:${key}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  return idFromUuid('vw', uuid);
}

/** The user's presets as views, before any change (revision 0). */
export function presetViews(userId: Id<'usr'>): View[] {
  return SEEDED_PRESETS.map((key, index) => {
    const defaults = PRESET_DEFAULTS[key];
    return {
      id: presetViewId(userId, key),
      userId,
      name: defaults.name,
      icon: defaults.icon,
      color: null,
      query: presetQuery(key),
      mailboxIds: null,
      groupBy: 'none',
      presetKey: key,
      hidden: defaults.hidden ?? false,
      position: index,
      revision: 0,
    };
  });
}

/** The preset a derived id stands for, or undefined. */
export function presetKeyOf(userId: Id<'usr'>, id: string): PresetKey | undefined {
  return SEEDED_PRESETS.find((key) => presetViewId(userId, key) === id);
}
