// SPDX-License-Identifier: AGPL-3.0-only

// The privacy rule for app labels on mail (src/triage/run.ts, privacy invariant): a user-owned
// app label goes only on mail in a mailbox that same user owns; an organization-owned one on any
// mailbox of the organization. Thread summaries are shared by every reader of a mailbox, so this
// keeps a user's private labels out of what another user can read. Label mirrors use the same
// rule for which mailboxes get a provider copy (src/mirrors/).

export interface CarriedLabel {
  ownerType: 'user' | 'organization' | 'mailbox';
  ownerId: string;
}

export interface CarryingMailbox {
  ownerType: 'user' | 'organization';
  ownerUserId: string | null;
}

/** Whether `mailbox` may carry the app label `label`. */
export function mayCarryAppLabel(
  label: CarriedLabel | undefined,
  mailbox: CarryingMailbox | undefined,
): boolean {
  if (!label || !mailbox) return false;
  if (label.ownerType === 'organization') return true;
  if (label.ownerType !== 'user') return false;
  return mailbox.ownerType === 'user' && mailbox.ownerUserId === label.ownerId;
}
