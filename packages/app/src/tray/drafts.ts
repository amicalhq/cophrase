// SPDX-License-Identifier: AGPL-3.0-only

// Which tray drafts show, and how they read: an open draft always shows; one restored after a
// reload shows while its draft is still in Drafts, and leaves the tray once it is gone (sent,
// discarded, moved to the Outbox).
import { draftListOf } from '@cophrase/client';
import type { Draft, DraftKind } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { TrayItem } from './store.ts';

type Row = Pick<Draft, 'state' | 'scheduled'>;

export function trayDrafts(
  items: readonly TrayItem[],
  open: ReadonlySet<Id<'drf'>>,
  rows: ReadonlyMap<Id<'drf'>, Row>,
  rowsLoaded: boolean,
): { shown: Id<'drf'>[]; stale: TrayItem[] } {
  const shown: Id<'drf'>[] = [];
  const stale: TrayItem[] = [];
  for (const item of items) {
    if (item.kind !== 'draft') continue;
    const row = rows.get(item.id);
    if (open.has(item.id) || (row && draftListOf(row) === 'drafts')) shown.push(item.id);
    else if (rowsLoaded) stale.push(item);
  }
  return { shown, stale };
}

export interface DraftLook {
  kind: DraftKind;
  subject: string;
  to: readonly { name?: string | null | undefined; email: string }[];
}

/** The item's label (subject, or "New message") and hint (the first recipient, "+N" more). */
export function draftLabel(look: DraftLook): { label: string; hint: string | undefined } {
  const subject = look.subject.trim();
  const first = look.to[0];
  const who = first ? first.name || first.email : undefined;
  const hint = who && look.to.length > 1 ? `${who} +${look.to.length - 1}` : who;
  return { label: subject || (look.kind === 'new' ? 'New message' : '(no subject)'), hint };
}
