// SPDX-License-Identifier: AGPL-3.0-only

// Core platform tables in the `public` schema.
// Value sets are text with CHECK constraints, not enums. Every constraint, TypeID prefix CHECKs
// included, is declared here, so the core migration is generated from this file.
import type { ScopeType } from '@cophrase/contracts';
import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { collatedText, idColumn, typeIdColumn } from '../columns.ts';

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType: () => 'bytea',
  toDriver: (value) => Buffer.from(value.buffer, value.byteOffset, value.byteLength),
  fromDriver: (value) => new Uint8Array(value),
});

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();

function inList(values: readonly string[]) {
  return sql.raw(values.map((value) => `'${value}'`).join(', '));
}

export const COMMAND_STATUSES = ['applied', 'rejected'] as const;
export type CommandStatus = (typeof COMMAND_STATUSES)[number];

/** Idempotency records for `POST /v1/commands`. */
export const commands = pgTable(
  'commands',
  {
    id: idColumn('cmd'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    actor: text('actor').notNull(),
    type: text('type').notNull(),
    /** Hash of the canonical payload; a repeated id with a different hash is a mismatch. */
    payloadHash: text('payload_hash').notNull(),
    result: jsonb('result'),
    status: text('status').$type<CommandStatus>().notNull(),
    /**
     * Set only by the in-process runner, never from HTTP: the AI run (`run:<id>`) or automation
     * (`automation:<id>`) that issued the command. `actor` stays the user's.
     */
    origin: text('origin'),
    createdAt: createdAt(),
  },
  (table) => [
    check('commands_status_check', sql`${table.status} in (${inList(COMMAND_STATUSES)})`),
    check('commands_id_typeid_check', sql`${table.id} ~ '^cmd_[0-9a-z]{26}$'`),
    check(
      'commands_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check(
      'commands_origin_check',
      sql`${table.origin} is null or ${table.origin} ~ '^(run:run|automation:rul)_[0-9a-z]{26}$'`,
    ),
    index('commands_organization_created_idx').on(table.organizationId, table.createdAt),
    index('commands_organization_origin_idx')
      .on(table.organizationId, table.origin)
      .where(sql`${table.origin} is not null`),
  ],
);

/**
 * Per-organization HMAC keys for in-process command ids (`deriveCommandId` in the server): an
 * AI run's or proposal's inner command ids are keyed, so a client that knows a run or proposal
 * id cannot predict them. Server-side only: never synced, served or backed up (after a rebuild
 * there are no runs or commands left to replay).
 */
export const commandIdKeys = pgTable(
  'command_id_keys',
  {
    organizationId: typeIdColumn('organization_id', 'org').primaryKey(),
    key: bytea('key').notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    check(
      'command_id_keys_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
  ],
);

export const DOMAIN_EVENT_STATES = ['pending', 'done', 'skipped'] as const;
export type DomainEventState = (typeof DOMAIN_EVENT_STATES)[number];

/**
 * A generic outbox of domain events (`mail.received`, `mail.sent`) a module drains in id order
 * per `key` (the partition, e.g. `mailbox:<id>`). `subject` names what happened to (for mail
 * `{ messageId, threadId }`), so core holds no module columns. Rows are written in the same
 * transaction as the change they describe, and deleted some days after `done` or `skipped`.
 * Not backed up.
 */
export const domainEvents = pgTable(
  'domain_events',
  {
    id: idColumn('evt'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    type: text('type').notNull(),
    key: text('key').notNull(),
    subject: jsonb('subject').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    state: text('state').$type<DomainEventState>().notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check('domain_events_state_check', sql`${table.state} in (${inList(DOMAIN_EVENT_STATES)})`),
    check(
      'domain_events_type_check',
      sql`${table.type} ~ '^[a-z][a-z0-9_]*([.][a-z][a-z0-9_]*)+$'`,
    ),
    check('domain_events_attempts_check', sql`${table.attempts} >= 0`),
    check('domain_events_id_typeid_check', sql`${table.id} ~ '^evt_[0-9a-z]{26}$'`),
    check(
      'domain_events_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    index('domain_events_key_state_idx').on(table.key, table.state, table.id),
    index('domain_events_settled_idx')
      .on(table.updatedAt)
      .where(sql`${table.state} <> 'pending'`),
  ],
);

export const CHANGE_OPS = ['upsert', 'delete'] as const;
export type ChangeOp = (typeof CHANGE_OPS)[number];

/**
 * The change log. `seq` is server-local and never exported. Appends take a per-organization
 * advisory transaction lock, so `seq` becomes visible in commit order (see `appendChanges`).
 */
export const changes = pgTable(
  'changes',
  {
    seq: bigserial('seq', { mode: 'bigint' }).primaryKey(),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    scopeType: text('scope_type').$type<ScopeType>().notNull(),
    scopeId: text('scope_id').notNull(),
    entity: text('entity').notNull(),
    entityId: text('entity_id').notNull(),
    op: text('op').$type<ChangeOp>().notNull(),
    revision: bigint('revision', { mode: 'number' }).notNull(),
    commandId: typeIdColumn('command_id', 'cmd'),
    actor: text('actor').notNull(),
    data: jsonb('data'),
    createdAt: createdAt(),
  },
  (table) => [
    check('changes_scope_type_check', sql`${table.scopeType} ~ '^[a-z][a-z0-9_]{0,39}$'`),
    check('changes_op_check', sql`${table.op} in (${inList(CHANGE_OPS)})`),
    check(
      'changes_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('changes_command_id_typeid_check', sql`${table.commandId} ~ '^cmd_[0-9a-z]{26}$'`),
    index('changes_organization_seq_idx').on(table.organizationId, table.seq),
    index('changes_created_at_idx').on(table.createdAt),
  ],
);

/** Per organization: everything at or below `pruned_through_seq` has been deleted. */
export const changeLogState = pgTable(
  'change_log_state',
  {
    organizationId: typeIdColumn('organization_id', 'org').primaryKey(),
    prunedThroughSeq: bigint('pruned_through_seq', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    updatedAt: updatedAt(),
  },
  (table) => [
    check(
      'change_log_state_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
  ],
);

export const JOB_STATUSES = ['queued', 'running', 'succeeded', 'failed'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** Postgres table job queue: `SKIP LOCKED` claims with leases. */
export const jobs = pgTable(
  'jobs',
  {
    id: idColumn('job'),
    organizationId: typeIdColumn('organization_id', 'org'),
    kind: text('kind').notNull(),
    payload: jsonb('payload')
      .notNull()
      .default(sql`'{}'::jsonb`),
    status: text('status').$type<JobStatus>().notNull().default('queued'),
    runAt: timestamp('run_at', { withTimezone: true }).notNull().defaultNow(),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(5),
    leaseOwner: text('lease_owner'),
    /** Random per claim: only the current claim may renew, complete or fail the job. */
    leaseToken: text('lease_token'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    lastError: text('last_error'),
    /** Deduplicates queued work: at most one queued job per `(kind, key)` (`EnqueueJob.key`). */
    key: text('key'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex('jobs_queued_key_idx')
      .on(table.kind, table.key)
      .where(sql`${table.status} = 'queued' and ${table.key} is not null`),
    check('jobs_status_check', sql`${table.status} in (${inList(JOB_STATUSES)})`),
    check('jobs_attempts_check', sql`${table.attempts} >= 0 and ${table.maxAttempts} >= 1`),
    check('jobs_id_typeid_check', sql`${table.id} ~ '^job_[0-9a-z]{26}$'`),
    check('jobs_organization_id_typeid_check', sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`),
    index('jobs_due_idx')
      .on(table.kind, table.runAt)
      .where(sql`${table.status} = 'queued'`),
    index('jobs_lease_idx')
      .on(table.leaseExpiresAt)
      .where(sql`${table.status} = 'running'`),
  ],
);

/**
 * Envelope encryption's data keys (networked server): one random 256-bit key per organization,
 * wrapped under a master key (`master_key_version`) with the organization id as additional
 * data. `generation` is the `secrets.key_version` of rows sealed under it. Created once by an
 * insert that loses to a concurrent one; destroyed when the organization is deleted. Never
 * synced, served or backed up into the local-data backup.
 */
export const organizationKeys = pgTable(
  'organization_keys',
  {
    organizationId: typeIdColumn('organization_id', 'org').primaryKey(),
    generation: integer('generation').notNull().default(1),
    wrappedKey: bytea('wrapped_key').notNull(),
    masterKeyVersion: integer('master_key_version').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check(
      'organization_keys_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check(
      'organization_keys_versions_check',
      sql`${table.generation} >= 1 and ${table.masterKeyVersion} >= 1`,
    ),
    index('organization_keys_master_key_version_idx').on(table.masterKeyVersion),
  ],
);

/**
 * Encrypted provider tokens and AI keys. `owner` is the TypeID of the owning user or
 * organization. Ciphertext comes from `safeStorage` (the desktop app), or on a networked server
 * in one of two formats: direct, sealed under one server key, or envelope, sealed under the
 * organization's data key (`key_version` is its generation). The first ciphertext byte tells the
 * two formats apart.
 * Plaintext never reaches the database.
 */
export const secrets = pgTable(
  'secrets',
  {
    id: idColumn('sec'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    owner: text('owner').notNull(),
    kind: text('kind').notNull(),
    ciphertext: bytea('ciphertext').notNull(),
    keyVersion: integer('key_version').notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    check('secrets_owner_check', sql`${table.owner} ~ '^(usr|org)_[0-9a-z]{26}$'`),
    check('secrets_id_typeid_check', sql`${table.id} ~ '^sec_[0-9a-z]{26}$'`),
    check(
      'secrets_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    index('secrets_organization_owner_idx').on(table.organizationId, table.owner),
  ],
);

/** Schema-validated settings per user, one row per settings key (`appearance`, `shortcuts`, ...). */
export const userSettings = pgTable(
  'user_settings',
  {
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    key: text('key').notNull(),
    value: jsonb('value').notNull(),
    revision: bigint('revision', { mode: 'number' }).notNull().default(1),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.organizationId, table.userId, table.key] }),
    // A person's rows of a key in every workspace.
    index('user_settings_user_key_idx').on(table.userId, table.key),
    check(
      'user_settings_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('user_settings_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
  ],
);

export const NOTIFICATIONS_USER_INDEX = 'notifications_user_created_idx';

/**
 * In-app notices for one user: `data` is a `NotificationData`
 * from contracts. `claimed_by` is the device whose claim won (first claim wins), so one device
 * shows the OS notification. Rows are pruned by age and per-user count (`@cophrase/server`).
 */
export const notifications = pgTable(
  'notifications',
  {
    id: idColumn('ntf'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    data: jsonb('data').notNull(),
    claimedBy: text('claimed_by'),
    dismissedAt: timestamp('dismissed_at', { withTimezone: true }),
    revision: bigint('revision', { mode: 'number' }).notNull().default(1),
    createdAt: createdAt(),
  },
  (table) => [
    index(NOTIFICATIONS_USER_INDEX).on(table.organizationId, table.userId, table.id),
    index('notifications_created_at_idx').on(table.createdAt),
    check('notifications_id_typeid_check', sql`${table.id} ~ '^ntf_[0-9a-z]{26}$'`),
    check(
      'notifications_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('notifications_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
  ],
);

/** Schema-validated settings per organization, one row per settings key. */
export const organizationSettings = pgTable(
  'organization_settings',
  {
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    key: text('key').notNull(),
    value: jsonb('value').notNull(),
    revision: bigint('revision', { mode: 'number' }).notNull().default(1),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.organizationId, table.key] }),
    check(
      'organization_settings_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
  ],
);

export const BLOB_KINDS = ['owned', 'cache'] as const;
export type BlobKind = (typeof BLOB_KINDS)[number];

/**
 * Content-addressed blob metadata: bytes the server owns (uploads,
 * forwarded originals, signature and template images) or cache (`cache`: avatars, with
 * `expires_at`). The bytes live in the blob store (the filesystem in the desktop app, outside the
 * database directory), keyed by `storage_key`. One row per organization and content hash.
 * Owned blobs nothing references are collected after a grace period. References are every
 * module's `blobReferences` answer (mail: drafts in any state, signatures, templates; server
 * `referencedBlobs`) plus `uploads.blob_id` of completed uploads until the upload expires.
 */
export const blobs = pgTable(
  'blobs',
  {
    id: idColumn('blb'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    /** Lowercase hex sha256 of the bytes. */
    sha256: text('sha256').notNull(),
    size: bigint('size', { mode: 'number' }).notNull(),
    /** The sniffed content type. */
    mimeType: text('mime_type').notNull(),
    kind: text('kind').$type<BlobKind>().notNull().default('owned'),
    /** Where the blob store keeps the bytes (relative to its root). */
    storageKey: text('storage_key').notNull(),
    createdBy: typeIdColumn('created_by', 'usr'),
    /** Caches only: may be removed after this time. */
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (table) => [
    check('blobs_kind_check', sql`${table.kind} in (${inList(BLOB_KINDS)})`),
    check('blobs_size_check', sql`${table.size} >= 0`),
    check('blobs_sha256_check', sql`${table.sha256} ~ '^[0-9a-f]{64}$'`),
    check('blobs_id_typeid_check', sql`${table.id} ~ '^blb_[0-9a-z]{26}$'`),
    check(
      'blobs_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('blobs_created_by_typeid_check', sql`${table.createdBy} ~ '^usr_[0-9a-z]{26}$'`),
    uniqueIndex('blobs_organization_sha256_idx').on(table.organizationId, table.sha256),
    index('blobs_created_at_idx').on(table.createdAt),
    index('blobs_expires_at_idx')
      .on(table.expiresAt)
      .where(sql`${table.expiresAt} is not null`),
  ],
);

export const UPLOAD_STATES = ['pending', 'complete'] as const;
export type UploadState = (typeof UPLOAD_STATES)[number];

/**
 * Chunked uploads in progress (`POST /v1/uploads`, parts, complete): the declared size and
 * sha256, parts received so far, and the blob once complete. Unfinished uploads count against
 * the user's pending limit and expire.
 */
export const uploads = pgTable(
  'uploads',
  {
    id: idColumn('upl'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    filename: text('filename').notNull(),
    /** As declared by the client; the blob records the sniffed type. */
    mimeType: text('mime_type').notNull(),
    size: bigint('size', { mode: 'number' }).notNull(),
    sha256: text('sha256').notNull(),
    partSize: integer('part_size').notNull(),
    /** Part numbers received (from 0). */
    receivedParts: integer('received_parts')
      .array()
      .notNull()
      .default(sql`'{}'::integer[]`),
    /** Where the blob store keeps the parts while the upload is pending. */
    storageKey: text('storage_key').notNull(),
    state: text('state').$type<UploadState>().notNull().default('pending'),
    blobId: typeIdColumn('blob_id', 'blb'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check('uploads_state_check', sql`${table.state} in (${inList(UPLOAD_STATES)})`),
    check('uploads_size_check', sql`${table.size} > 0 and ${table.partSize} > 0`),
    check('uploads_sha256_check', sql`${table.sha256} ~ '^[0-9a-f]{64}$'`),
    check('uploads_blob_check', sql`(${table.state} = 'complete') = (${table.blobId} is not null)`),
    check('uploads_id_typeid_check', sql`${table.id} ~ '^upl_[0-9a-z]{26}$'`),
    check(
      'uploads_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('uploads_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
    check('uploads_blob_id_typeid_check', sql`${table.blobId} ~ '^blb_[0-9a-z]{26}$'`),
    index('uploads_user_pending_idx')
      .on(table.organizationId, table.userId)
      .where(sql`${table.state} = 'pending'`),
    index('uploads_expires_at_idx').on(table.expiresAt),
  ],
);

export const DATA_EXPORT_STATES = ['running', 'done', 'failed'] as const;
export type DataExportState = (typeof DATA_EXPORT_STATES)[number];

/**
 * Exports of one user's data in one organization, for the data archive. The files are in the blob store under
 * `exports/<organization>/<id>/`; `progress` records the modules written so far (entity files,
 * blob ids, mailboxes, exclusions), so an interrupted export resumes after the last module.
 * `manifest` is set once done. Expired exports go with their files.
 */
export const dataExports = pgTable(
  'data_exports',
  {
    /** Client-chosen (`[a-z0-9_]{16,64}`), so a retried request finds the same export. */
    id: collatedText('id').primaryKey(),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    state: text('state').$type<DataExportState>().notNull().default('running'),
    progress: jsonb('progress').notNull().default({}),
    manifest: jsonb('manifest'),
    errorCode: text('error_code'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    check('data_exports_state_check', sql`${table.state} in (${inList(DATA_EXPORT_STATES)})`),
    check('data_exports_id_typeid_check', sql`${table.id} ~ '^[a-z0-9_]{16,64}$'`),
    check(
      'data_exports_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('data_exports_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
    index('data_exports_user_idx').on(table.organizationId, table.userId),
    index('data_exports_expires_at_idx').on(table.expiresAt),
  ],
);

export const ACCOUNT_REMOVAL_STEP_VALUES = [
  'unlink_mailboxes',
  'purge_data',
  'delete_user',
] as const;
export const ACCOUNT_REMOVAL_STATUS_VALUES = ['running', 'done', 'failed'] as const;

/**
 * Account removals: one row per organization and removed account, written by the identity
 * provider when it removes an account from a workspace, and advanced by its resumable removal
 * job: unlink their mailboxes, purge their data through every module, then delete the user. The
 * row outlives the user as a record of ids and times only (no name or address), so the status
 * stays readable; `requested_by` is the remover's change-log actor. Core code only reads it: an
 * account with an unfinished removal that ends it gets no new personal workspace
 * (`accountEnding`).
 */
export const accountRemovals = pgTable(
  'account_removals',
  {
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    /** The membership removed (a removal resumes by it once the row is gone). */
    memberId: typeIdColumn('member_id', 'mem'),
    requestedBy: text('requested_by').notNull(),
    /**
     * Whether the account goes with this removal once it has no other workspace (the identity
     * provider decides; `accountEnding` reads it).
     */
    endsAccount: boolean('ends_account').notNull(),
    step: text('step')
      .$type<(typeof ACCOUNT_REMOVAL_STEP_VALUES)[number]>()
      .notNull()
      .default('unlink_mailboxes'),
    status: text('status')
      .$type<(typeof ACCOUNT_REMOVAL_STATUS_VALUES)[number]>()
      .notNull()
      .default('running'),
    errorCode: text('error_code'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.organizationId, table.userId] }),
    check('account_removals_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
    check(
      'account_removals_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check(
      'account_removals_step_check',
      sql`${table.step} in (${inList(ACCOUNT_REMOVAL_STEP_VALUES)})`,
    ),
    check(
      'account_removals_status_check',
      sql`${table.status} in (${inList(ACCOUNT_REMOVAL_STATUS_VALUES)})`,
    ),
  ],
);

/**
 * Personal workspaces (workspace mode `multi`): the one workspace
 * made with each account, which only the account itself belongs to and which goes only with the
 * account. Single mode has none.
 */
export const personalWorkspaces = pgTable(
  'personal_workspaces',
  {
    userId: typeIdColumn('user_id', 'usr').primaryKey(),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex('personal_workspaces_organization_idx').on(table.organizationId),
    check('personal_workspaces_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
    check(
      'personal_workspaces_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
  ],
);

export const PUBLIC_AVATAR_STATUSES = ['pending', 'found', 'none', 'error'] as const;
export type PublicAvatarStatus = (typeof PUBLIC_AVATAR_STATUSES)[number];
export const PUBLIC_AVATAR_SOURCES = ['bimi', 'website_icon', 'gravatar'] as const;
export type PublicAvatarSourceKind = (typeof PUBLIC_AVATAR_SOURCES)[number];
/** How a row is resolved and refreshed: by this server, or by asking `AVATAR_UPSTREAM`. */
export const PUBLIC_AVATAR_ORIGINS = ['self', 'upstream'] as const;
export type PublicAvatarOrigin = (typeof PUBLIC_AVATAR_ORIGINS)[number];
/** RDAP fact of a domain key: `dated` (`registered_at` set) or `unknown` (no RDAP). */
export const PUBLIC_AVATAR_RDAP = ['dated', 'unknown'] as const;
export type PublicAvatarRdap = (typeof PUBLIC_AVATAR_RDAP)[number];
export const PUBLIC_AVATAR_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
] as const;
export type PublicAvatarMimeType = (typeof PUBLIC_AVATAR_MIME_TYPES)[number];

/**
 * The server's public avatar cache: company logos and Gravatar
 * pictures, the same for everyone, so server-wide and deliberately not per workspace (no
 * `organization_id`). Keyed `domain:<org domain>` or `gravatar:<sha256>`. Image bytes live
 * outside any workspace, content-addressed by `image_sha256` (the public avatar image store). A
 * cache: not in the local-data backup.
 */
export const publicAvatars = pgTable(
  'public_avatars',
  {
    key: collatedText('key').primaryKey(),
    status: text('status').$type<PublicAvatarStatus>().notNull(),
    origin: text('origin').$type<PublicAvatarOrigin>().notNull(),
    imageSha256: text('image_sha256'),
    mimeType: text('mime_type').$type<PublicAvatarMimeType>(),
    source: text('source').$type<PublicAvatarSourceKind>(),
    /** Domain keys: what RDAP said about the org domain. */
    rdap: text('rdap').$type<PublicAvatarRdap>(),
    /** RDAP registration date (with `rdap = 'dated'`). */
    registeredAt: timestamp('registered_at', { withTimezone: true }),
    bimiFound: boolean('bimi_found'),
    iconFound: boolean('icon_found'),
    checkedAt: timestamp('checked_at', { withTimezone: true }),
    nextCheckAt: timestamp('next_check_at', { withTimezone: true }).notNull(),
    /** Consecutive failed checks (back off 10 minutes, doubling to a day). */
    failures: integer('failures').notNull().default(0),
    /** Consecutive checks that found nothing (7 days, doubling to 60). */
    misses: integer('misses').notNull().default(0),
    /** Last time a server asked for it: images refresh only while someone still receives mail. */
    lastRequestedAt: timestamp('last_requested_at', { withTimezone: true }).notNull(),
    /** A resolving process holds the row until then. */
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check(
      'public_avatars_key_check',
      sql`${table.key} ~ '^(domain:[a-z0-9.-]{1,253}|gravatar:[0-9a-f]{64})$'`,
    ),
    check(
      'public_avatars_status_check',
      sql`${table.status} in (${inList(PUBLIC_AVATAR_STATUSES)})`,
    ),
    check(
      'public_avatars_origin_check',
      sql`${table.origin} in (${inList(PUBLIC_AVATAR_ORIGINS)})`,
    ),
    check(
      'public_avatars_source_check',
      sql`${table.source} is null or ${table.source} in (${inList(PUBLIC_AVATAR_SOURCES)})`,
    ),
    check(
      'public_avatars_rdap_check',
      sql`${table.rdap} is null or ${table.rdap} in (${inList(PUBLIC_AVATAR_RDAP)})`,
    ),
    check(
      'public_avatars_mime_type_check',
      sql`${table.mimeType} is null or ${table.mimeType} in (${inList(PUBLIC_AVATAR_MIME_TYPES)})`,
    ),
    check(
      'public_avatars_image_check',
      sql`${table.imageSha256} is null or ${table.imageSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'public_avatars_found_check',
      sql`${table.status} <> 'found' or (${table.imageSha256} is not null and ${table.mimeType} is not null)`,
    ),
    check('public_avatars_counts_check', sql`${table.failures} >= 0 and ${table.misses} >= 0`),
    index('public_avatars_next_check_idx').on(table.nextCheckAt),
    index('public_avatars_image_idx').on(table.imageSha256),
  ],
);

/**
 * Feature flag overrides (the registry is `flags.ts` in the contracts). A row with no `organization_id` is the server-wide override; one with a workspace
 * overrides it there. At most one row per flag and workspace (nulls count as equal). Keys the
 * registry no longer has are ignored. A workspace's rows go with it.
 */
export const featureFlagOverrides = pgTable(
  'feature_flag_overrides',
  {
    key: text('key').notNull(),
    organizationId: typeIdColumn('organization_id', 'org'),
    enabled: boolean('enabled').notNull(),
    updatedAt: updatedAt(),
    /** Who set it (an operator's note, e.g. `cli`); free text, never shown to users. */
    updatedBy: text('updated_by'),
  },
  (table) => [
    unique('feature_flag_overrides_key_organization_unique')
      .on(table.key, table.organizationId)
      .nullsNotDistinct(),
    check(
      'feature_flag_overrides_organization_id_typeid_check',
      sql`${table.organizationId} is null or ${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('feature_flag_overrides_key_check', sql`char_length(${table.key}) between 1 and 64`),
  ],
);
