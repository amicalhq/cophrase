// SPDX-License-Identifier: AGPL-3.0-only

// Tables (or rows) that hold local-only data: what a provider re-sync cannot rebuild. The
// embedded runtime's backup writer snapshots these, and restores them after rebuilding a
// corrupted data directory; everything else in `mail` re-syncs from the providers.

export interface LocalOnlyTable {
  schema: string;
  table: string;
  /** Only rows matching this SQL predicate are local-only; omitted means the whole table. */
  where?: string;
}

/** In restore order (foreign keys point to earlier entries). */
export const localOnlyTables: readonly LocalOnlyTable[] = [
  // Linking configuration and credential references; status and sync progress re-sync.
  { schema: 'mail', table: 'mailboxes' },
  { schema: 'mail', table: 'mailbox_preferences' },
  // Send-as identities (default signatures), signatures and templates.
  { schema: 'mail', table: 'send_as_aliases' },
  { schema: 'mail', table: 'signatures' },
  { schema: 'mail', table: 'templates' },
  // Drafts: parent and quoted mail by provider identity, so they resolve after a re-sync.
  { schema: 'mail', table: 'drafts' },
  { schema: 'mail', table: 'draft_attachments' },
  // App and AI labels, their provider mirrors, and their memberships by provider
  // identity (re-linked to re-synced messages, src/labels/relink.ts).
  { schema: 'mail', table: 'labels', where: "source = 'app'" },
  { schema: 'mail', table: 'label_mirrors' },
  { schema: 'mail', table: 'app_label_assignments' },
];
