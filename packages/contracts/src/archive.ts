// SPDX-License-Identifier: Apache-2.0

// A workspace's data archive: a user's data exported from one
// workspace, for a backup or a copy elsewhere.
//
// An archive is a manifest plus one JSON-lines file per entity and the owned blobs:
//   manifest.json
//   entities/<entity>.jsonl   one `ArchiveLine` per row, in the exporting module's order
//   blobs/<sha256>            owned blob bytes
// Every entity keeps its id; messages and threads also keep their provider identity, so sync
// re-attaches them after the mailbox is re-linked. No secrets are ever in an archive.
import { idSchema } from '@cophrase/ids';
import { z } from 'zod';
import { Deployment } from './capabilities.ts';

/** Archive format versions; a reader refuses versions it doesn't list. */
export const ARCHIVE_FORMAT_VERSION = 1;

/**
 * Archive files are read and written in parts of at most this many bytes, so an interrupted
 * transfer resumes at the part it stopped at and every request fits a message channel.
 */
export const ARCHIVE_PART_BYTES = 4 * 1024 * 1024;

const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, 'Expected a SHA-256 hex digest');
/** An entity name as in the change feed (`message`, `ai_skill`). */
const EntityName = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, 'Expected an entity name');

export const ArchiveEntityFile = z.object({
  entity: EntityName,
  /** The module that exported it (and imports it). */
  module: z.string().regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/),
  /** The entity's line shape version (each module versions its own `data`). */
  version: z.number().int().positive(),
  path: z.string().regex(/^entities\/[a-z][a-z0-9_]{0,63}\.jsonl$/),
  count: z.number().int().nonnegative(),
  sha256: Sha256Hex,
  /** Bytes in the file, so a reader knows how many parts to fetch (`ARCHIVE_PART_BYTES`). */
  size: z.number().int().nonnegative(),
});
export type ArchiveEntityFile = z.infer<typeof ArchiveEntityFile>;

export const ArchiveBlob = z.object({
  id: idSchema('blb'),
  sha256: Sha256Hex,
  size: z.number().int().nonnegative(),
  contentType: z.string().max(255),
});
export type ArchiveBlob = z.infer<typeof ArchiveBlob>;

/** Why rows were left out of an archive. */
export const ARCHIVE_EXCLUSION_REASONS = [
  /** Owned by the workspace (instructions, organization templates and providers, shared labels). */
  'organization',
  /** Another member's data (never exported, listed so the UI can say so). */
  'other_members',
] as const;

export const ArchiveExclusion = z.object({
  entity: EntityName,
  module: z.string().regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/),
  reason: z.enum(ARCHIVE_EXCLUSION_REASONS),
  count: z.number().int().nonnegative(),
});
export type ArchiveExclusion = z.infer<typeof ArchiveExclusion>;

export const ArchiveManifest = z.object({
  formatVersion: z.literal(ARCHIVE_FORMAT_VERSION),
  createdAt: z.iso.datetime({ offset: true }),
  source: z.object({
    deployment: Deployment,
    apiVersion: z.number().int().positive(),
    /** The exporting server's host, or null when it has none (the desktop). */
    host: z.string().max(253).nullable(),
  }),
  /** The exported user and workspace, as ids in the archive (remapped on import). */
  userId: idSchema('usr'),
  organizationId: idSchema('org'),
  entities: z.array(ArchiveEntityFile),
  blobs: z.array(ArchiveBlob),
  /**
   * Mailboxes in the archive, so a reader can check them before reading any rows. Their
   * credentials are not in the archive.
   */
  mailboxes: z.array(
    z.object({
      id: idSchema('mbx'),
      provider: z.string().max(32),
      address: z.string().max(320),
    }),
  ),
  /**
   * What was left out and why (the workspace's own data, other members' data), so the UI can list
   * it. Counts are rows of the source.
   */
  excluded: z.array(ArchiveExclusion).default([]),
});
export type ArchiveManifest = z.infer<typeof ArchiveManifest>;

/** A message or thread's identity at its provider (survives re-linking and re-sync). */
export const ArchiveProviderRef = z.object({
  mailboxId: idSchema('mbx'),
  providerId: z.string().min(1).max(1024),
});

/** One line of `entities/<entity>.jsonl`. `data` is the module's versioned row shape. */
export const ArchiveLine = z.object({
  id: z.string().min(1).max(128),
  revision: z.number().int().nonnegative().optional(),
  providerRef: ArchiveProviderRef.optional(),
  data: z.record(z.string(), z.unknown()),
});
export type ArchiveLine = z.infer<typeof ArchiveLine>;

// ---------------------------------------------------------------------------------------------
// Export job

export const EXPORT_JOB_STATES = ['running', 'done', 'failed'] as const;
export const ExportJobState = z.enum(EXPORT_JOB_STATES);
export type ExportJobState = z.infer<typeof ExportJobState>;

/** An export's status. The manifest is there once `done`; files expire with the export. */
export const ExportJobStatus = z.object({
  exportId: z.string(),
  state: ExportJobState,
  manifest: ArchiveManifest.nullable(),
  /** Modules exported so far (an interrupted export resumes after the last one). */
  modulesDone: z.array(z.string()),
  errorCode: z.string().max(64).nullable(),
  startedAt: z.iso.datetime({ offset: true }),
  finishedAt: z.iso.datetime({ offset: true }).nullable(),
  expiresAt: z.iso.datetime({ offset: true }),
});
export type ExportJobStatus = z.infer<typeof ExportJobStatus>;

// ---------------------------------------------------------------------------------------------
// Secrets that never travel in an archive. After an import a client sends each one as its own
// command over the signed-in connection, and the server seals it under its own keys. Online only
// (never queued in an outbox).

export const ARCHIVE_SECRET_COMMANDS = {
  /** An imported IMAP mailbox's password (and SMTP password when it has its own). */
  transferMailboxPassword: 'mail.mailbox.transfer_password',
  /** An imported AI provider's key. */
  transferProviderKey: 'ai.provider.transfer_key',
} as const;

/**
 * `mail.mailbox.transfer_password`: only for the caller's IMAP mailbox that arrived without its
 * credential (`reconnect_required`, no stored secret). Sync then checks the login as usual.
 */
export const TransferMailboxPasswordPayload = z.strictObject({
  mailboxId: idSchema('mbx'),
  password: z.string().min(1).max(1024),
  smtpPassword: z.string().min(1).max(1024).optional(),
});
export type TransferMailboxPasswordPayload = z.infer<typeof TransferMailboxPasswordPayload>;

/** `ai.provider.transfer_key`: only for the caller's own provider that arrived without its key. */
export const TransferProviderKeyPayload = z.strictObject({
  providerId: idSchema('aip'),
  apiKey: z.string().min(1).max(4096),
});
export type TransferProviderKeyPayload = z.infer<typeof TransferProviderKeyPayload>;
