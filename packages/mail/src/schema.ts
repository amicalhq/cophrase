// SPDX-License-Identifier: AGPL-3.0-only

// Mail tables in the `mail` Postgres schema: mail, mailboxes and sync. Value sets are text with CHECK constraints, and every TypeID column has a CHECK on its
// prefix, so the module's migration is generated from this file.
import { commands, idColumn, idRef, typeIdColumn } from '@cophrase/db';
import {
  CALENDAR_METHODS,
  type CalendarMethod,
  type LabelDefinition,
  type MailboxCapabilities,
  type SystemLabel,
} from '@cophrase/contracts';
import { sql, type SQL } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  numeric,
  pgSchema,
  primaryKey,
  real,
  text,
  timestamp,
  unique,
  uniqueIndex,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';

export const mail = pgSchema('mail');

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();
const revision = () => bigint('revision', { mode: 'number' }).notNull().default(0);

function inList(values: readonly string[]): SQL {
  return sql.raw(values.map((value) => `'${value}'`).join(', '));
}

const tsvector = customType<{ data: string; driverData: string }>({
  dataType: () => 'tsvector',
});

export const MAILBOX_OWNER_TYPES = ['user', 'organization'] as const;
export const MAILBOX_PROVIDERS = ['gmail', 'microsoft', 'imap'] as const;
export const MAILBOX_STATUSES = [
  'connecting',
  'syncing',
  'ready',
  'reconnect_required',
  'error',
  'removing',
] as const;
export type MailboxStatusValue = (typeof MAILBOX_STATUSES)[number];
export const AUTH_METHODS = ['oauth', 'password', 'app_password'] as const;
export const SYNC_RESOURCES = ['mail', 'calendar'] as const;
export const SYNC_STATUSES = [
  'pending',
  'backfilling',
  'incremental',
  'reconciling',
  'paused',
  'error',
] as const;
export type SyncStatus = (typeof SYNC_STATUSES)[number];
export const LABEL_OWNER_TYPES = ['mailbox', 'user', 'organization'] as const;
export const LABEL_SOURCES = ['provider', 'app'] as const;
export const LABEL_TYPES = ['system', 'user'] as const;
/**
 * Write-back state of a membership: `pending_add`/`pending_remove` while a write-back op
 * targets it (provider data is then ignored for it), else `synced`.
 */
export const PROVIDER_STATES = ['synced', 'pending_add', 'pending_remove', 'failed'] as const;
export type ProviderState = (typeof PROVIDER_STATES)[number];
/**
 * Per-flag write-back state: `pending` while a write-back op targets the flag; `failed` after the
 * provider refused it and it was reverted (treated like `synced`).
 */
export const FLAG_STATES = ['synced', 'pending', 'failed'] as const;
export type FlagState = (typeof FLAG_STATES)[number];
export const ASSIGNED_BY = ['provider', 'user', 'rule', 'ai'] as const;
/**
 * Write-back op kinds: one row per message and attribute. `settle` is not a write: it asks the
 * job to re-read the message's provider state (after a cancelled or completed write) and
 * never makes its attribute pending.
 */
export const WRITEBACK_KINDS = [
  'set_flag',
  'add_label',
  'remove_label',
  'move',
  'trash',
  'untrash',
  'settle',
] as const;
export type WritebackKind = (typeof WRITEBACK_KINDS)[number];
export const WRITEBACK_STATES = ['queued', 'in_flight'] as const;
/**
 * The attribute an op or effect is about: a flag, the folder (folder providers), one label
 * membership (`label:<id>`), or thread-level app state (`snooze`, `done`, `screen`).
 */
const ATTRIBUTE_PATTERN = '^(unread|starred|folder|snooze|done|screen|label:lbl_[0-9a-z]{26})$';
export type WritebackAttribute = 'unread' | 'starred' | 'folder' | `label:lbl_${string}`;
export type EffectAttribute = WritebackAttribute | 'snooze' | 'done' | 'screen';
export const THREAD_SCREEN_STATES = ['pending', 'blocked'] as const;
export const VIEW_GROUP_BY = ['none', 'sender', 'domain', 'date'] as const;
export const SENDER_MATCH_TYPES = ['address', 'domain'] as const;
export const SENDER_SCREENER = ['allow', 'block'] as const;
export const SENDER_PRIORITIES = ['vip', 'normal', 'low'] as const;
export const SENDER_REMOTE_IMAGES = ['allow', 'block'] as const;
export const UNSUBSCRIBE_METHODS = ['one_click', 'browser', 'mailto'] as const;
export const UNSUBSCRIBE_STATUSES = ['requested', 'confirmed', 'failed', 'unknown'] as const;
export const ALIAS_SOURCES = ['provider', 'user'] as const;
export const DRAFT_KIND_VALUES = ['new', 'reply', 'reply_all', 'forward'] as const;
export const DRAFT_STATE_VALUES = ['editing', 'queued', 'sending', 'sent', 'failed'] as const;
export type DraftStateValue = (typeof DRAFT_STATE_VALUES)[number];
export const DRAFT_PROVIDER_SYNC = ['pending', 'synced', 'local_only'] as const;
export const DRAFT_NOTICES = ['provider_copy', 'deleted_at_provider', 'save_refused'] as const;
export const QUOTE_MODES = ['collapsed', 'omitted'] as const;
export const SIGNATURE_SOURCES = ['user', 'provider'] as const;
export const TEMPLATE_VISIBILITY = ['private', 'organization'] as const;
/** Who produced a draft's content: the user, an AI run, a template, or a provider (adopted). */
export const DRAFT_CREATED_BY = ['user', 'ai', 'template', 'provider'] as const;
/** Who set a follow-up reminder. */
export const REMINDER_SET_BY = ['user', 'ai'] as const;

/** The AI-proposed body as first produced (AI learns from the user's edits to it). */
export type DraftAiOriginal = { doc: Record<string, unknown> } | { html: string };

/** Validated `List-Unsubscribe` targets stored at ingest (src/unsubscribe/headers.ts). */
export interface MessageUnsubscribe {
  https: string | null;
  mailto: string | null;
  /** `List-Unsubscribe-Post: List-Unsubscribe=One-Click` was present. */
  oneClick: boolean;
}

/** IMAP connection settings (no secrets: the password lives behind `credential_ref`). */
export interface MailboxProviderConfig {
  imap?: { host: string; port: number; security: 'tls' | 'starttls' };
  smtp?: { host: string; port: number; security: 'tls' | 'starttls' };
  username?: string;
  /** SMTP login when it differs from the IMAP one (its password is a second secret). */
  smtpUsername?: string;
  /**
   * The SMTP server has stored Sent copies itself before: a hint for how long to wait before the
   * Sent search that precedes our own `APPEND` (never a reason to skip the search).
   */
  smtpSavesSent?: boolean;
  /**
   * A CalDAV calendar reached with the mailbox's password (iCloud): its entry point and login,
   * which can differ from the IMAP one (iCloud: the Apple Account email).
   */
  caldav?: { url: string; username: string };
}

export const mailboxes = mail.table(
  'mailboxes',
  {
    id: idColumn('mbx'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    /** `user`: personal (owner_user_id set); `organization`: an address the workspace owns. */
    ownerType: text('owner_type').$type<(typeof MAILBOX_OWNER_TYPES)[number]>().notNull(),
    ownerUserId: typeIdColumn('owner_user_id', 'usr'),
    provider: text('provider').$type<(typeof MAILBOX_PROVIDERS)[number]>().notNull(),
    address: text('address').notNull(),
    /**
     * The provider's stable id for the account (Microsoft's object id), where known: it survives
     * an address rename. Null for IMAP and for accounts without a recorded id.
     */
    providerAccountId: text('provider_account_id'),
    /**
     * Which account this is, for the link rules (one link per person and per workspace) and the
     * merged views' de-duplication: the provider account id, else the lower-cased address.
     */
    accountKey: text('account_key')
      .notNull()
      .generatedAlwaysAs(sql`coalesce(provider_account_id, lower(address))`),
    displayName: text('display_name'),
    status: text('status').$type<MailboxStatusValue>().notNull().default('connecting'),
    services: text('services')
      .array()
      .notNull()
      .default(sql`'{mail}'::text[]`),
    capabilities: jsonb('capabilities').$type<MailboxCapabilities>().notNull(),
    authMethod: text('auth_method').$type<(typeof AUTH_METHODS)[number]>().notNull(),
    /** `self` (tokens in `secrets`) or an external broker. */
    credentialBroker: text('credential_broker').notNull().default('self'),
    /** Built-in client config key (`google-desktop`, `google-web`, `microsoft`) or an `oac_` id. */
    oauthClientId: text('oauth_client_id'),
    /** For `self`, a `secrets` id; for a broker, its own reference. */
    credentialRef: text('credential_ref'),
    providerConfig: jsonb('provider_config').$type<MailboxProviderConfig>().notNull().default({}),
    /** Configured lookback start: coverage is complete once metadata reaches it. */
    syncTargetSince: timestamp('sync_target_since', { withTimezone: true })
      .notNull()
      .default(sql`now() - interval '365 days'`),
    /** Live (not deleted) messages, maintained by the repository. */
    messageCount: integer('message_count').notNull().default(0),
    /**
     * When the mailbox entered `reconnect_required` (null in any other status): a workspace
     * whose limits purge unreconnected mailboxes counts the period from it (src/sync/reconnect.ts).
     */
    reconnectRequiredSince: timestamp('reconnect_required_since', { withTimezone: true }),
    /** When its owner was told it needs reconnecting (null until then, or once it leaves). */
    reconnectNoticeAt: timestamp('reconnect_notice_at', { withTimezone: true }),
    /** When its owner was told the purge date, a week or more ahead (null until then). */
    purgeNoticeAt: timestamp('purge_notice_at', { withTimezone: true }),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check(
      'mailboxes_owner_type_check',
      sql`${table.ownerType} in (${inList(MAILBOX_OWNER_TYPES)})`,
    ),
    check(
      'mailboxes_owner_user_check',
      sql`(${table.ownerType} = 'user') = (${table.ownerUserId} is not null)`,
    ),
    check('mailboxes_provider_check', sql`${table.provider} in (${inList(MAILBOX_PROVIDERS)})`),
    check('mailboxes_status_check', sql`${table.status} in (${inList(MAILBOX_STATUSES)})`),
    check('mailboxes_auth_method_check', sql`${table.authMethod} in (${inList(AUTH_METHODS)})`),
    check('mailboxes_revision_check', sql`${table.revision} >= 0`),
    index('mailboxes_owner_user_idx').on(table.organizationId, table.ownerUserId),
    // The link rules' lookup. Unique (per person, and per workspace) once older duplicates are
    // resolved.
    index('mailboxes_account_key_idx').on(table.ownerUserId, table.provider, table.accountKey),
    index('mailboxes_reconnect_required_idx')
      .on(table.reconnectRequiredSince)
      .where(sql`${table.status} = 'reconnect_required'`),
    check('mailboxes_id_typeid_check', sql`${table.id} ~ '^mbx_[0-9a-z]{26}$'`),
    check(
      'mailboxes_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('mailboxes_owner_user_id_typeid_check', sql`${table.ownerUserId} ~ '^usr_[0-9a-z]{26}$'`),
  ],
);

/** Per user and mailbox; grants no access. Local-only (backed up in the desktop app). */
export const mailboxPreferences = mail.table(
  'mailbox_preferences',
  {
    userId: typeIdColumn('user_id', 'usr').notNull(),
    mailboxId: idRef('mailbox_id', 'mbx', () => mailboxes.id, { onDelete: 'cascade' }).notNull(),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    displayName: text('display_name'),
    color: text('color'),
    sortOrder: integer('sort_order').notNull().default(0),
    includeInUnified: boolean('include_in_unified').notNull().default(true),
    /** Reserved: notification policy. */
    notificationPolicy: jsonb('notification_policy'),
    defaultSendAsAliasId: typeIdColumn('default_send_as_alias_id', 'sas'),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.mailboxId] }),
    check('mailbox_preferences_color_check', sql`${table.color} ~ '^#[0-9a-fA-F]{6}$'`),
    check('mailbox_preferences_revision_check', sql`${table.revision} >= 0`),
    index('mailbox_preferences_mailbox_idx').on(table.mailboxId),
    check('mailbox_preferences_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
    check(
      'mailbox_preferences_mailbox_id_typeid_check',
      sql`${table.mailboxId} ~ '^mbx_[0-9a-z]{26}$'`,
    ),
    check(
      'mailbox_preferences_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check(
      'mailbox_preferences_default_send_as_alias_id_typeid_check',
      sql`${table.defaultSendAsAliasId} ~ '^sas_[0-9a-z]{26}$'`,
    ),
  ],
);

/** Addresses a mailbox can send as (Gmail send-as), with display name and signature. */
export const sendAsAliases = mail.table(
  'send_as_aliases',
  {
    id: idColumn('sas'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    mailboxId: idRef('mailbox_id', 'mbx', () => mailboxes.id, { onDelete: 'cascade' }).notNull(),
    address: text('address').notNull(),
    displayName: text('display_name'),
    replyTo: text('reply_to'),
    signatureHtml: text('signature_html'),
    isPrimary: boolean('is_primary').notNull().default(false),
    isDefault: boolean('is_default').notNull().default(false),
    /** `provider`: refreshed from the provider (Gmail send-as); `user`: an IMAP identity. */
    source: text('source').$type<(typeof ALIAS_SOURCES)[number]>().notNull().default('provider'),
    verified: boolean('verified').notNull().default(true),
    defaultSignatureId: idRef('default_signature_id', 'sig', (): AnyPgColumn => signatures.id, {
      onDelete: 'set null',
    }),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique('send_as_aliases_mailbox_address_key').on(table.mailboxId, table.address),
    check('send_as_aliases_source_check', sql`${table.source} in (${inList(ALIAS_SOURCES)})`),
    check('send_as_aliases_revision_check', sql`${table.revision} >= 0`),
    index('send_as_aliases_organization_idx').on(table.organizationId, table.mailboxId),
    check('send_as_aliases_id_typeid_check', sql`${table.id} ~ '^sas_[0-9a-z]{26}$'`),
    check(
      'send_as_aliases_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check(
      'send_as_aliases_mailbox_id_typeid_check',
      sql`${table.mailboxId} ~ '^mbx_[0-9a-z]{26}$'`,
    ),
    check(
      'send_as_aliases_default_signature_id_typeid_check',
      sql`${table.defaultSignatureId} ~ '^sig_[0-9a-z]{26}$'`,
    ),
  ],
);

/** Provider labels (Gmail), folders (Graph, IMAP) and app/AI labels. */
export const labels = mail.table(
  'labels',
  {
    id: idColumn('lbl'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    /** Provider labels belong to a mailbox; app/AI labels to a user or organization. */
    ownerType: text('owner_type').$type<(typeof LABEL_OWNER_TYPES)[number]>().notNull(),
    /** The owning mailbox, user or organization id. */
    ownerId: text('owner_id').notNull(),
    mailboxId: idRef('mailbox_id', 'mbx', () => mailboxes.id, { onDelete: 'cascade' }),
    source: text('source').$type<(typeof LABEL_SOURCES)[number]>().notNull(),
    type: text('type').$type<(typeof LABEL_TYPES)[number]>().notNull(),
    systemId: text('system_id').$type<SystemLabel>(),
    isFolder: boolean('is_folder').notNull().default(false),
    name: text('name').notNull(),
    parentId: idRef('parent_id', 'lbl', (): AnyPgColumn => labels.id, { onDelete: 'set null' }),
    color: text('color'),
    /**
     * App labels only: how the label applies itself (a validated `LabelDefinition`: `filter` or
     * `ai`); null is a plain label.
     */
    definition: jsonb('definition').$type<LabelDefinition>(),
    /** Reserved: mirror an app label to the provider (see label_mirrors). */
    syncToProvider: boolean('sync_to_provider').notNull().default(false),
    /** Gmail label ID, Graph folder immutable ID or IMAP mailbox path. */
    providerId: text('provider_id'),
    /** IMAP: the folder's UIDVALIDITY. */
    uidvalidity: text('uidvalidity'),
    /** Threads carrying the label, and those of them with unread mail. */
    totalCount: integer('total_count').notNull().default(0),
    unreadCount: integer('unread_count').notNull().default(0),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check('labels_owner_type_check', sql`${table.ownerType} in (${inList(LABEL_OWNER_TYPES)})`),
    check('labels_source_check', sql`${table.source} in (${inList(LABEL_SOURCES)})`),
    check('labels_type_check', sql`${table.type} in (${inList(LABEL_TYPES)})`),
    check(
      'labels_provider_shape_check',
      sql`${table.source} <> 'provider' or (${table.mailboxId} is not null and ${table.providerId} is not null and ${table.ownerType} = 'mailbox')`,
    ),
    check('labels_counts_check', sql`${table.totalCount} >= 0 and ${table.unreadCount} >= 0`),
    check('labels_revision_check', sql`${table.revision} >= 0`),
    check('labels_definition_check', sql`${table.source} = 'app' or ${table.definition} is null`),
    // The owner id is a TypeID of the owner type; a mailbox label's owner is its own mailbox.
    check(
      'labels_owner_id_check',
      sql`(${table.ownerType} = 'mailbox' and ${table.ownerId} ~ '^mbx_[0-9a-z]{26}$' and ${table.ownerId} = ${table.mailboxId})
        or (${table.ownerType} = 'user' and ${table.ownerId} ~ '^usr_[0-9a-z]{26}$')
        or (${table.ownerType} = 'organization' and ${table.ownerId} ~ '^org_[0-9a-z]{26}$')`,
    ),
    unique('labels_mailbox_provider_id_key').on(table.mailboxId, table.providerId),
    index('labels_owner_idx').on(table.organizationId, table.ownerType, table.ownerId),
    // One label per system role and mailbox (inbox, trash, ...).
    uniqueIndex('labels_mailbox_system_idx')
      .on(table.mailboxId, table.systemId)
      .where(sql`${table.systemId} is not null`),
    check('labels_id_typeid_check', sql`${table.id} ~ '^lbl_[0-9a-z]{26}$'`),
    check(
      'labels_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('labels_mailbox_id_typeid_check', sql`${table.mailboxId} ~ '^mbx_[0-9a-z]{26}$'`),
    check('labels_parent_id_typeid_check', sql`${table.parentId} ~ '^lbl_[0-9a-z]{26}$'`),
  ],
);

export const APP_LABEL_ASSIGNERS = ['user', 'rule', 'ai'] as const;

/**
 * Local-only record of app-label memberships by provider identity (mailbox and provider message
 * id), written next to each app-label `message_labels` row and deleted with it. After a rebuild the
 * restored rows re-link memberships to the re-synced messages, with no model call.
 */
export const appLabelAssignments = mail.table(
  'app_label_assignments',
  {
    labelId: idRef('label_id', 'lbl', () => labels.id, { onDelete: 'cascade' }).notNull(),
    mailboxId: idRef('mailbox_id', 'mbx', () => mailboxes.id, { onDelete: 'cascade' }).notNull(),
    providerMessageId: text('provider_message_id').notNull(),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    assignedBy: text('assigned_by').$type<(typeof APP_LABEL_ASSIGNERS)[number]>().notNull(),
    runId: typeIdColumn('run_id', 'run'),
    confidence: real('confidence'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.labelId, table.mailboxId, table.providerMessageId] }),
    check(
      'app_label_assignments_assigned_by_check',
      sql`${table.assignedBy} in (${inList(APP_LABEL_ASSIGNERS)})`,
    ),
    check(
      'app_label_assignments_confidence_check',
      sql`${table.confidence} is null or (${table.confidence} >= 0 and ${table.confidence} <= 1)`,
    ),
    check(
      'app_label_assignments_ai_run_check',
      sql`${table.assignedBy} <> 'ai' or ${table.runId} is not null`,
    ),
    index('app_label_assignments_mailbox_idx').on(
      table.organizationId,
      table.mailboxId,
      table.providerMessageId,
    ),
    check(
      'app_label_assignments_label_id_typeid_check',
      sql`${table.labelId} ~ '^lbl_[0-9a-z]{26}$'`,
    ),
    check(
      'app_label_assignments_mailbox_id_typeid_check',
      sql`${table.mailboxId} ~ '^mbx_[0-9a-z]{26}$'`,
    ),
    check(
      'app_label_assignments_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('app_label_assignments_run_id_typeid_check', sql`${table.runId} ~ '^run_[0-9a-z]{26}$'`),
  ],
);

/** An app label mirrored to a Gmail user label `AI/<name>` per mailbox (src/mirrors/). */
export const labelMirrors = mail.table(
  'label_mirrors',
  {
    labelId: idRef('label_id', 'lbl', () => labels.id, { onDelete: 'cascade' }).notNull(),
    mailboxId: idRef('mailbox_id', 'mbx', () => mailboxes.id, { onDelete: 'cascade' }).notNull(),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    /** The provider-side label this mirror writes to, once created. */
    providerLabelId: idRef('provider_label_id', 'lbl', () => labels.id, { onDelete: 'set null' }),
    /**
     * The provider's id of that label (Gmail label id), kept when the local row goes (a stale
     * folder listing, a rebuild) so the mirror adopts its own label by id, never by name.
     */
    providerRef: text('provider_ref'),
    status: text('status').notNull().default('pending'),
    errorCode: text('error_code'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.labelId, table.mailboxId] }),
    check('label_mirrors_status_check', sql`${table.status} in ('pending', 'active', 'error')`),
    check('label_mirrors_label_id_typeid_check', sql`${table.labelId} ~ '^lbl_[0-9a-z]{26}$'`),
    check('label_mirrors_mailbox_id_typeid_check', sql`${table.mailboxId} ~ '^mbx_[0-9a-z]{26}$'`),
    check(
      'label_mirrors_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check(
      'label_mirrors_provider_label_id_typeid_check',
      sql`${table.providerLabelId} ~ '^lbl_[0-9a-z]{26}$'`,
    ),
  ],
);

/**
 * Provider cursor per `(mailbox_id, resource, folder_id?)`: Gmail history per mailbox, Graph
 * delta and IMAP per folder. The mailbox-level row (`folder_id` null, resource `mail`) carries
 * the mailbox's coverage windows and sync progress.
 */
export const syncStates = mail.table(
  'sync_states',
  {
    id: idColumn('syn'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    mailboxId: idRef('mailbox_id', 'mbx', () => mailboxes.id, { onDelete: 'cascade' }).notNull(),
    resource: text('resource').$type<(typeof SYNC_RESOURCES)[number]>().notNull(),
    folderId: idRef('folder_id', 'lbl', () => labels.id, { onDelete: 'cascade' }),
    /** Gmail historyId, Graph delta link, or an opaque cursor. */
    cursor: text('cursor'),
    uidvalidity: text('uidvalidity'),
    uidnext: bigint('uidnext', { mode: 'number' }),
    /** Unsigned 64-bit per RFC 7162, so numeric. */
    highestModseq: numeric('highest_modseq', { precision: 20, scale: 0 }),
    /** Oldest message time covered by local metadata (header-only search window). */
    metadataSince: timestamp('metadata_since', { withTimezone: true }),
    /** Oldest message time whose body is stored (full-text search window). */
    bodiesSince: timestamp('bodies_since', { withTimezone: true }),
    /** Metadata covers the provider's whole mailbox (nothing older exists). */
    metadataComplete: boolean('metadata_complete').notNull().default(false),
    bodiesComplete: boolean('bodies_complete').notNull().default(false),
    /** Resumable backfill position (provider page token and the like), owned by the sync engine. */
    backfillState: jsonb('backfill_state'),
    status: text('status').$type<SyncStatus>().notNull().default('pending'),
    /** Last error code, never a provider message or credential. */
    errorCode: text('error_code'),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    failureCount: integer('failure_count').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique('sync_states_key')
      .on(table.mailboxId, table.resource, table.folderId)
      .nullsNotDistinct(),
    check('sync_states_resource_check', sql`${table.resource} in (${inList(SYNC_RESOURCES)})`),
    check('sync_states_status_check', sql`${table.status} in (${inList(SYNC_STATUSES)})`),
    check('sync_states_failure_count_check', sql`${table.failureCount} >= 0`),
    check('sync_states_id_typeid_check', sql`${table.id} ~ '^syn_[0-9a-z]{26}$'`),
    check(
      'sync_states_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('sync_states_mailbox_id_typeid_check', sql`${table.mailboxId} ~ '^mbx_[0-9a-z]{26}$'`),
    check('sync_states_folder_id_typeid_check', sql`${table.folderId} ~ '^lbl_[0-9a-z]{26}$'`),
  ],
);

/** How a provider announces changes to the server (src/push/). */
export const PUSH_KINDS = ['gmail_watch', 'graph', 'google_channel'] as const;
export type PushKind = (typeof PUSH_KINDS)[number];
/** `active`: live until `expires_at`; `failed`: creating or renewing it failed; `lapsed`: it expired. */
export const PUSH_STATUSES = ['active', 'failed', 'lapsed'] as const;
export type PushStatus = (typeof PUSH_STATUSES)[number];

/**
 * Graph validation handshakes this server is waiting for: one row per subscription being created,
 * with how many tokens it may still echo (a notification and a lifecycle URL: two) and until when.
 * In the database, not in memory: Graph's validation request reaches any serving instance, not
 * necessarily the one making the create call. Deleted when the create returns; expired rows are
 * swept by the next create.
 */
export const pushValidations = mail.table(
  'push_validations',
  {
    id: text('id').primaryKey(),
    echoes: integer('echoes').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    index('push_validations_expires_idx').on(table.expiresAt),
    check('push_validations_echoes_check', sql`${table.echoes} >= 0`),
  ],
);

/**
 * A provider push subscription per `(mailbox_id, resource, target)`: the Gmail watch or Graph
 * subscription of a mailbox's mail (`target` empty), a Google Calendar channel or Graph
 * subscription per calendar (`target` the provider calendar id). Notifications are looked up by
 * `external_id`; the secret they must echo is stored only as a SHA-256 hash.
 */
export const providerSubscriptions = mail.table(
  'provider_subscriptions',
  {
    id: idColumn('psb'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    mailboxId: idRef('mailbox_id', 'mbx', () => mailboxes.id, { onDelete: 'cascade' }).notNull(),
    resource: text('resource').$type<(typeof SYNC_RESOURCES)[number]>().notNull(),
    kind: text('kind').$type<PushKind>().notNull(),
    target: text('target').notNull().default(''),
    /** Gmail: the account address (lower case); Graph: the subscription id; Google: the channel id. */
    externalId: text('external_id'),
    /** Google Calendar: the watched resource's id (needed to stop the channel). */
    providerResourceId: text('provider_resource_id'),
    /** SHA-256 (hex) of the Graph `clientState` or Google channel token. */
    secretHash: text('secret_hash'),
    status: text('status').$type<PushStatus>().notNull().default('active'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    /** Highest Gmail history id or Google message number accepted (replays are ignored). */
    lastSequence: numeric('last_sequence', { precision: 30, scale: 0 }),
    lastNotifiedAt: timestamp('last_notified_at', { withTimezone: true }),
    /** Last error code, never a provider message or credential. */
    errorCode: text('error_code'),
    failureCount: integer('failure_count').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique('provider_subscriptions_key').on(table.mailboxId, table.resource, table.target),
    index('provider_subscriptions_external_idx').on(table.kind, table.externalId),
    index('provider_subscriptions_organization_idx').on(table.organizationId),
    check(
      'provider_subscriptions_resource_check',
      sql`${table.resource} in (${inList(SYNC_RESOURCES)})`,
    ),
    check('provider_subscriptions_kind_check', sql`${table.kind} in (${inList(PUSH_KINDS)})`),
    check(
      'provider_subscriptions_status_check',
      sql`${table.status} in (${inList(PUSH_STATUSES)})`,
    ),
    check(
      'provider_subscriptions_active_check',
      sql`${table.status} <> 'active' or (${table.externalId} is not null and ${table.expiresAt} is not null)`,
    ),
    check('provider_subscriptions_failure_count_check', sql`${table.failureCount} >= 0`),
    check('provider_subscriptions_id_typeid_check', sql`${table.id} ~ '^psb_[0-9a-z]{26}$'`),
    check(
      'provider_subscriptions_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check(
      'provider_subscriptions_mailbox_id_typeid_check',
      sql`${table.mailboxId} ~ '^mbx_[0-9a-z]{26}$'`,
    ),
  ],
);

export const threads = mail.table(
  'threads',
  {
    id: idColumn('thr'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    mailboxId: idRef('mailbox_id', 'mbx', () => mailboxes.id, { onDelete: 'cascade' }).notNull(),
    /** Gmail thread ID, Graph conversationId, or the IMAP root Message-ID key. */
    providerThreadId: text('provider_thread_id').notNull(),
    subject: text('subject').notNull().default(''),
    participants: jsonb('participants')
      .$type<{ name?: string; email: string }[]>()
      .notNull()
      .default([]),
    snippet: text('snippet').notNull().default(''),
    lastMessageAt: timestamp('last_message_at', { withTimezone: true }).notNull(),
    messageCount: integer('message_count').notNull().default(0),
    unreadCount: integer('unread_count').notNull().default(0),
    starred: boolean('starred').notNull().default(false),
    hasAttachments: boolean('has_attachments').notNull().default(false),
    /** Effective label ids over the thread's messages (pending memberships included). */
    labelIds: text('label_ids')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** Some message is outside spam and trash: the thread shows in All, Starred and Unread. */
    inAll: boolean('in_all').notNull().default(true),
    /** The last message's From authenticated (brand logos may show for its sender). */
    lastSenderAuthenticated: boolean('last_sender_authenticated').notNull().default(false),
    /** Last snooze wake, per thread; mirrors `thread_states.woke_at`. */
    wokeAt: timestamp('woke_at', { withTimezone: true }),
    /** List sort key: woken threads surface at the top. */
    sortAt: timestamp('sort_at', { withTimezone: true })
      .notNull()
      .generatedAlwaysAs(sql`greatest(last_message_at, woke_at)`),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique('threads_mailbox_provider_thread_key').on(table.mailboxId, table.providerThreadId),
    check('threads_counts_check', sql`${table.messageCount} >= 0 and ${table.unreadCount} >= 0`),
    check('threads_revision_check', sql`${table.revision} >= 0`),
    // List windows: `sort_at desc, id desc`, per mailbox and unified per organization.
    index('threads_mailbox_all_sort_idx')
      .on(table.mailboxId, table.sortAt.desc().nullsFirst(), table.id.desc().nullsFirst())
      .where(sql`${table.inAll}`),
    index('threads_org_all_sort_idx')
      .on(table.organizationId, table.sortAt.desc().nullsFirst(), table.id.desc().nullsFirst())
      .where(sql`${table.inAll}`),
    index('threads_mailbox_starred_sort_idx')
      .on(table.mailboxId, table.sortAt.desc().nullsFirst(), table.id.desc().nullsFirst())
      .where(sql`${table.inAll} and ${table.starred}`),
    index('threads_org_starred_sort_idx')
      .on(table.organizationId, table.sortAt.desc().nullsFirst(), table.id.desc().nullsFirst())
      .where(sql`${table.inAll} and ${table.starred}`),
    index('threads_mailbox_unread_sort_idx')
      .on(table.mailboxId, table.sortAt.desc().nullsFirst(), table.id.desc().nullsFirst())
      .where(sql`${table.inAll} and ${table.unreadCount} > 0`),
    index('threads_org_unread_sort_idx')
      .on(table.organizationId, table.sortAt.desc().nullsFirst(), table.id.desc().nullsFirst())
      .where(sql`${table.inAll} and ${table.unreadCount} > 0`),
    index('threads_mailbox_attachments_sort_idx')
      .on(table.mailboxId, table.sortAt.desc().nullsFirst(), table.id.desc().nullsFirst())
      .where(sql`${table.inAll} and ${table.hasAttachments}`),
    check('threads_id_typeid_check', sql`${table.id} ~ '^thr_[0-9a-z]{26}$'`),
    check(
      'threads_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('threads_mailbox_id_typeid_check', sql`${table.mailboxId} ~ '^mbx_[0-9a-z]{26}$'`),
  ],
);

/**
 * Derived from messages and memberships by the thread recompute: one row per thread and
 * effective label, carrying the thread's sort key, so label views read a window from one index.
 */
export const threadLabels = mail.table(
  'thread_labels',
  {
    threadId: idRef('thread_id', 'thr', () => threads.id, { onDelete: 'cascade' }).notNull(),
    labelId: idRef('label_id', 'lbl', () => labels.id, { onDelete: 'cascade' }).notNull(),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    mailboxId: typeIdColumn('mailbox_id', 'mbx').notNull(),
    systemId: text('system_id').$type<SystemLabel>(),
    lastMessageAt: timestamp('last_message_at', { withTimezone: true }).notNull(),
    /** Copied from `threads.woke_at` by the thread recompute. */
    wokeAt: timestamp('woke_at', { withTimezone: true }),
    sortAt: timestamp('sort_at', { withTimezone: true })
      .notNull()
      .generatedAlwaysAs(sql`greatest(last_message_at, woke_at)`),
    unread: boolean('unread').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.threadId, table.labelId] }),
    // Label windows on the thread's sort key; unified views over built-in labels (inbox,
    // sent, ...) across a user's mailboxes use the system index.
    index('thread_labels_label_sort_idx').on(
      table.labelId,
      table.sortAt.desc().nullsFirst(),
      table.threadId.desc().nullsFirst(),
    ),
    index('thread_labels_label_unread_sort_idx')
      .on(table.labelId, table.sortAt.desc().nullsFirst(), table.threadId.desc().nullsFirst())
      .where(sql`${table.unread}`),
    index('thread_labels_org_system_sort_idx')
      .on(
        table.organizationId,
        table.systemId,
        table.sortAt.desc().nullsFirst(),
        table.threadId.desc().nullsFirst(),
      )
      .where(sql`${table.systemId} is not null`),
    check('thread_labels_thread_id_typeid_check', sql`${table.threadId} ~ '^thr_[0-9a-z]{26}$'`),
    check('thread_labels_label_id_typeid_check', sql`${table.labelId} ~ '^lbl_[0-9a-z]{26}$'`),
    check(
      'thread_labels_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('thread_labels_mailbox_id_typeid_check', sql`${table.mailboxId} ~ '^mbx_[0-9a-z]{26}$'`),
  ],
);

export const messages = mail.table(
  'messages',
  {
    id: idColumn('msg'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    mailboxId: idRef('mailbox_id', 'mbx', () => mailboxes.id, { onDelete: 'cascade' }).notNull(),
    /** Null only while a deleted message's thread is gone. */
    threadId: idRef('thread_id', 'thr', () => threads.id, { onDelete: 'set null' }),
    /** Gmail ID, Graph immutable ID, or IMAP Message-ID (or its hash fallback). */
    providerMessageId: text('provider_message_id').notNull(),
    providerThreadId: text('provider_thread_id').notNull(),
    rfcMessageId: text('rfc_message_id'),
    inReplyTo: text('in_reply_to'),
    references: text('references')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** `{ from, to, cc, bcc, replyTo }` as contract `Address` values. */
    addresses: jsonb('addresses').$type<MessageAddresses>().notNull(),
    /** Lowercased sender name and address, for `from:`. */
    searchFrom: text('search_from').notNull().default(''),
    /** Lowercased to/cc/bcc names and addresses, for `to:`. */
    searchTo: text('search_to').notNull().default(''),
    subject: text('subject').notNull().default(''),
    snippet: text('snippet').notNull().default(''),
    internalDate: timestamp('internal_date', { withTimezone: true }).notNull(),
    unread: boolean('unread').notNull().default(false),
    starred: boolean('starred').notNull().default(false),
    draft: boolean('draft').notNull().default(false),
    /** `synced` lets provider data overwrite `unread`; `pending` keeps the local value. */
    unreadProviderState: text('unread_provider_state')
      .$type<FlagState>()
      .notNull()
      .default('synced'),
    unreadAppliedByCommandId: idRef('unread_applied_by_command_id', 'cmd', () => commands.id, {
      onDelete: 'set null',
    }),
    starredProviderState: text('starred_provider_state')
      .$type<FlagState>()
      .notNull()
      .default('synced'),
    starredAppliedByCommandId: idRef('starred_applied_by_command_id', 'cmd', () => commands.id, {
      onDelete: 'set null',
    }),
    /** `List-Id` header, when present. */
    listId: text('list_id'),
    unsubscribe: jsonb('unsubscribe').$type<MessageUnsubscribe>(),
    /**
     * The From address passed the receiving server's authentication when the message arrived
     * (src/auth-results.ts); null when not judged (stored before, or without headers).
     */
    fromAuthenticated: boolean('from_authenticated'),
    /**
     * iTIP method of the message's `text/calendar` part, stored at ingest; null: no
     * invitation, or synced before invitations were captured.
     */
    calendarMethod: text('calendar_method').$type<CalendarMethod>(),
    /** Has a non-inline attachment. */
    hasAttachments: boolean('has_attachments').notNull().default(false),
    size: integer('size'),
    providerVersion: text('provider_version'),
    /** Fetched outside the coverage window (provider search, history beyond the lookback). */
    outsideWindow: boolean('outside_window').notNull().default(false),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    /** Gone from the provider; the row (and body) is kept so a reappearing message revives. */
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => [
    unique('messages_mailbox_provider_message_key').on(table.mailboxId, table.providerMessageId),
    check(
      'messages_unread_state_check',
      sql`${table.unreadProviderState} in (${inList(FLAG_STATES)})`,
    ),
    check(
      'messages_starred_state_check',
      sql`${table.starredProviderState} in (${inList(FLAG_STATES)})`,
    ),
    check('messages_revision_check', sql`${table.revision} >= 0`),
    check(
      'messages_calendar_method_check',
      sql`${table.calendarMethod} in (${inList(CALENDAR_METHODS)})`,
    ),
    index('messages_thread_idx').on(table.threadId, table.internalDate),
    index('messages_mailbox_date_idx')
      .on(table.mailboxId, table.internalDate.desc().nullsFirst(), table.id.desc().nullsFirst())
      .where(sql`${table.deletedAt} is null`),
    index('messages_mailbox_rfc_idx').on(table.mailboxId, table.rfcMessageId),
    // Earlier mail from a sender (the `firstTimeSender` filter condition).
    index('messages_from_email_idx')
      .on(
        table.organizationId,
        sql`lower(${table.addresses} -> 'from' ->> 'email')`,
        table.internalDate,
      )
      .where(sql`${table.deletedAt} is null`),
    check('messages_id_typeid_check', sql`${table.id} ~ '^msg_[0-9a-z]{26}$'`),
    check(
      'messages_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('messages_mailbox_id_typeid_check', sql`${table.mailboxId} ~ '^mbx_[0-9a-z]{26}$'`),
    check('messages_thread_id_typeid_check', sql`${table.threadId} ~ '^thr_[0-9a-z]{26}$'`),
    check(
      'messages_unread_applied_by_command_id_typeid_check',
      sql`${table.unreadAppliedByCommandId} ~ '^cmd_[0-9a-z]{26}$'`,
    ),
    check(
      'messages_starred_applied_by_command_id_typeid_check',
      sql`${table.starredAppliedByCommandId} ~ '^cmd_[0-9a-z]{26}$'`,
    ),
  ],
);

export interface MessageAddresses {
  from: { name?: string; email: string } | null;
  to: { name?: string; email: string }[];
  cc: { name?: string; email: string }[];
  bcc: { name?: string; email: string }[];
  replyTo: { name?: string; email: string }[];
}

/** Message to label/folder membership, with the write-back state. */
export const messageLabels = mail.table(
  'message_labels',
  {
    messageId: idRef('message_id', 'msg', () => messages.id, { onDelete: 'cascade' }).notNull(),
    labelId: idRef('label_id', 'lbl', () => labels.id, { onDelete: 'cascade' }).notNull(),
    mailboxId: typeIdColumn('mailbox_id', 'mbx').notNull(),
    /** IMAP: the message's UID in this folder (under the label's uidvalidity). */
    uid: bigint('uid', { mode: 'number' }),
    providerState: text('provider_state').$type<ProviderState>().notNull().default('synced'),
    appliedByCommandId: idRef('applied_by_command_id', 'cmd', () => commands.id, {
      onDelete: 'set null',
    }),
    assignedBy: text('assigned_by')
      .$type<(typeof ASSIGNED_BY)[number]>()
      .notNull()
      .default('provider'),
    /** The AI run that applied the label (`assigned_by = 'ai'`). */
    runId: typeIdColumn('run_id', 'run'),
    /** The model's probability for an AI assignment. */
    confidence: real('confidence'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.messageId, table.labelId] }),
    check(
      'message_labels_confidence_check',
      sql`${table.confidence} is null or (${table.confidence} >= 0 and ${table.confidence} <= 1)`,
    ),
    check(
      'message_labels_ai_run_check',
      sql`${table.assignedBy} <> 'ai' or ${table.runId} is not null`,
    ),
    check(
      'message_labels_provider_state_check',
      sql`${table.providerState} in (${inList(PROVIDER_STATES)})`,
    ),
    check('message_labels_assigned_by_check', sql`${table.assignedBy} in (${inList(ASSIGNED_BY)})`),
    index('message_labels_label_idx').on(table.labelId, table.messageId),
    index('message_labels_label_uid_idx')
      .on(table.labelId, table.uid)
      .where(sql`${table.uid} is not null`),
    check('message_labels_message_id_typeid_check', sql`${table.messageId} ~ '^msg_[0-9a-z]{26}$'`),
    check('message_labels_label_id_typeid_check', sql`${table.labelId} ~ '^lbl_[0-9a-z]{26}$'`),
    check('message_labels_mailbox_id_typeid_check', sql`${table.mailboxId} ~ '^mbx_[0-9a-z]{26}$'`),
    check(
      'message_labels_applied_by_command_id_typeid_check',
      sql`${table.appliedByCommandId} ~ '^cmd_[0-9a-z]{26}$'`,
    ),
    check('message_labels_run_id_typeid_check', sql`${table.runId} ~ '^run_[0-9a-z]{26}$'`),
  ],
);

/**
 * 1:1 with messages: original HTML and text (sanitized when read) and the full-text vector.
 * Subject and sender are copied here so the generated vector covers them.
 */
export const messageBodies = mail.table(
  'message_bodies',
  {
    messageId: idRef('message_id', 'msg', () => messages.id, { onDelete: 'cascade' })
      .primaryKey()
      .notNull(),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    mailboxId: typeIdColumn('mailbox_id', 'mbx').notNull(),
    html: text('html'),
    text: text('text'),
    /** sha256 hex of html and text; part of the sanitized-body cache key. */
    contentHash: text('content_hash').notNull(),
    searchSubject: text('search_subject').notNull().default(''),
    searchFrom: text('search_from').notNull().default(''),
    searchVector: tsvector('search_vector').generatedAlwaysAs((): SQL =>
      sql.raw(
        `setweight(to_tsvector('simple'::regconfig, "search_subject"), 'A') || ` +
          `setweight(to_tsvector('simple'::regconfig, "search_from"), 'B') || ` +
          `to_tsvector('simple'::regconfig, left(coalesce("text", ''), 200000))`,
      ),
    ),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    // A small pending list keeps PGlite's GIN fast-update flushes short (embedded runtime rules).
    index('message_bodies_search_idx')
      .using('gin', table.searchVector)
      .with({ fastupdate: true, gin_pending_list_limit: 64 }),
    check('message_bodies_message_id_typeid_check', sql`${table.messageId} ~ '^msg_[0-9a-z]{26}$'`),
    check(
      'message_bodies_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('message_bodies_mailbox_id_typeid_check', sql`${table.mailboxId} ~ '^mbx_[0-9a-z]{26}$'`),
  ],
);

export const attachments = mail.table(
  'attachments',
  {
    id: idColumn('att'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    mailboxId: typeIdColumn('mailbox_id', 'mbx').notNull(),
    messageId: idRef('message_id', 'msg', () => messages.id, { onDelete: 'cascade' }).notNull(),
    /** Opaque provider reference passed back to the adapter's `getAttachment`. */
    providerRef: text('provider_ref').notNull(),
    filename: text('filename').notNull(),
    mimeType: text('mime_type').notNull(),
    size: integer('size').notNull().default(0),
    /** Content-ID without angle brackets, for `cid:` references. */
    contentId: text('content_id'),
    inline: boolean('inline').notNull().default(false),
    /** sha256 key in the filesystem blob cache, once fetched. */
    blobCacheKey: text('blob_cache_key'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique('attachments_message_provider_ref_key').on(table.messageId, table.providerRef),
    index('attachments_message_content_id_idx')
      .on(table.messageId, table.contentId)
      .where(sql`${table.contentId} is not null`),
    check('attachments_size_check', sql`${table.size} >= 0`),
    check('attachments_id_typeid_check', sql`${table.id} ~ '^att_[0-9a-z]{26}$'`),
    check(
      'attachments_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('attachments_mailbox_id_typeid_check', sql`${table.mailboxId} ~ '^mbx_[0-9a-z]{26}$'`),
    check('attachments_message_id_typeid_check', sql`${table.messageId} ~ '^msg_[0-9a-z]{26}$'`),
  ],
);

// ---------------------------------------------------------------------------------------------
// Triage, write-back, views and senders.

/** Per user and thread: app state providers lack. Local-only (backed up in the desktop app). */
export const threadStates = mail.table(
  'thread_states',
  {
    userId: typeIdColumn('user_id', 'usr').notNull(),
    threadId: idRef('thread_id', 'thr', () => threads.id, { onDelete: 'cascade' }).notNull(),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    mailboxId: idRef('mailbox_id', 'mbx', () => mailboxes.id, { onDelete: 'cascade' }).notNull(),
    snoozedUntil: timestamp('snoozed_until', { withTimezone: true }),
    wokeAt: timestamp('woke_at', { withTimezone: true }),
    doneAt: timestamp('done_at', { withTimezone: true }),
    /** Screener: `pending` hides the thread from Inbox; `blocked` archived it. */
    screen: text('screen').$type<(typeof THREAD_SCREEN_STATES)[number]>(),
    /** Entered the Inbox with new inbound mail at this time (null: VIP, wake, or not held). */
    heldSince: timestamp('held_since', { withTimezone: true }),
    /** Follow-up reminder: the thread returns to the Inbox at this time. */
    remindAt: timestamp('remind_at', { withTimezone: true }),
    /** A reply from anyone but the user after `remind_after_message_id` clears the reminder. */
    remindIfNoReply: boolean('remind_if_no_reply').notNull().default(true),
    /** The user's message the reminder waits on a reply to (the sent message). */
    remindAfterMessageId: idRef('remind_after_message_id', 'msg', () => messages.id, {
      onDelete: 'set null',
    }),
    /** Who set the reminder (`user` or `ai`). */
    remindSetBy: text('remind_set_by')
      .$type<(typeof REMINDER_SET_BY)[number]>()
      .notNull()
      .default('user'),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.threadId] }),
    check('thread_states_screen_check', sql`${table.screen} in (${inList(THREAD_SCREEN_STATES)})`),
    check(
      'thread_states_remind_set_by_check',
      sql`${table.remindSetBy} in (${inList(REMINDER_SET_BY)})`,
    ),
    check('thread_states_revision_check', sql`${table.revision} >= 0`),
    // The wake job's next due snooze.
    index('thread_states_snoozed_idx')
      .on(table.organizationId, table.snoozedUntil)
      .where(sql`${table.snoozedUntil} is not null`),
    // Threads hidden from Inbox for this user (snoozed or screened), for anti-joins.
    index('thread_states_hidden_idx')
      .on(table.userId, table.threadId)
      .where(sql`${table.snoozedUntil} is not null or ${table.screen} is not null`),
    // Check-in hold: threads that entered the Inbox after a checkpoint.
    index('thread_states_held_idx')
      .on(table.userId, table.heldSince)
      .where(sql`${table.heldSince} is not null`),
    // The follow-up job's next due reminder.
    index('thread_states_remind_idx')
      .on(table.organizationId, table.remindAt)
      .where(sql`${table.remindAt} is not null`),
    index('thread_states_thread_idx').on(table.threadId),
    check('thread_states_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
    check('thread_states_thread_id_typeid_check', sql`${table.threadId} ~ '^thr_[0-9a-z]{26}$'`),
    check(
      'thread_states_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('thread_states_mailbox_id_typeid_check', sql`${table.mailboxId} ~ '^mbx_[0-9a-z]{26}$'`),
    check(
      'thread_states_remind_after_message_id_typeid_check',
      sql`${table.remindAfterMessageId} ~ '^msg_[0-9a-z]{26}$'`,
    ),
  ],
);

/**
 * The write-back outbox: one row per message and attribute, applied in `seq` order per mailbox.
 * Invariant: an attribute is pending iff a queued or in-flight write op (any kind but `settle`)
 * targets it. Completed ops are deleted. See src/writeback/outbox.ts.
 */
export const writebackOps = mail.table(
  'writeback_ops',
  {
    id: idColumn('wbo'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    mailboxId: idRef('mailbox_id', 'mbx', () => mailboxes.id, { onDelete: 'cascade' }).notNull(),
    /** Per-mailbox order. */
    seq: bigint('seq', { mode: 'number' }).notNull(),
    commandId: idRef('command_id', 'cmd', () => commands.id, { onDelete: 'set null' }),
    /** When the user acted: drives the stale (compare-and-set) rule. */
    commandAt: timestamp('command_at', { withTimezone: true }).notNull(),
    messageId: idRef('message_id', 'msg', () => messages.id, { onDelete: 'cascade' }).notNull(),
    kind: text('kind').$type<(typeof WRITEBACK_KINDS)[number]>().notNull(),
    attribute: text('attribute').$type<WritebackAttribute>().notNull(),
    /** `set_flag`: the target value. */
    value: boolean('value'),
    /** `add_label`/`remove_label`: the label; `move`: the destination folder. */
    labelId: idRef('label_id', 'lbl', () => labels.id, { onDelete: 'cascade' }),
    /** `move`: the source folder. */
    fromLabelId: idRef('from_label_id', 'lbl', () => labels.id, { onDelete: 'cascade' }),
    /** IMAP: where the message was when the op was queued (verified before every write). */
    pinUidvalidity: text('pin_uidvalidity'),
    pinUid: bigint('pin_uid', { mode: 'number' }),
    pinRfcMessageId: text('pin_rfc_message_id'),
    /**
     * IMAP moves: the destination's UIDVALIDITY and UIDNEXT from `prepareWrites`, persisted
     * before the first attempt and sent on every retry, so a retry after a crash between COPY
     * and EXPUNGE recognises its own copy instead of copying again.
     */
    boundUidvalidity: text('bound_uidvalidity'),
    boundUidnext: bigint('bound_uidnext', { mode: 'number' }),
    state: text('state').$type<(typeof WRITEBACK_STATES)[number]>().notNull().default('queued'),
    /** The job lease that marked the op in flight. */
    leaseToken: text('lease_token'),
    attempts: integer('attempts').notNull().default(0),
    dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
    lastErrorCode: text('last_error_code'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique('writeback_ops_mailbox_seq_key').on(table.mailboxId, table.seq),
    check('writeback_ops_kind_check', sql`${table.kind} in (${inList(WRITEBACK_KINDS)})`),
    check('writeback_ops_state_check', sql`${table.state} in (${inList(WRITEBACK_STATES)})`),
    check(
      'writeback_ops_attribute_check',
      sql`${table.attribute} ~ '^(unread|starred|folder|label:lbl_[0-9a-z]{26})$'`,
    ),
    check('writeback_ops_attempts_check', sql`${table.attempts} >= 0`),
    index('writeback_ops_due_idx')
      .on(table.mailboxId, table.dueAt, table.seq)
      .where(sql`${table.state} = 'queued'`),
    index('writeback_ops_message_attribute_idx').on(table.messageId, table.attribute),
    index('writeback_ops_command_idx').on(table.commandId),
    check('writeback_ops_id_typeid_check', sql`${table.id} ~ '^wbo_[0-9a-z]{26}$'`),
    check(
      'writeback_ops_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('writeback_ops_mailbox_id_typeid_check', sql`${table.mailboxId} ~ '^mbx_[0-9a-z]{26}$'`),
    check('writeback_ops_command_id_typeid_check', sql`${table.commandId} ~ '^cmd_[0-9a-z]{26}$'`),
    check('writeback_ops_message_id_typeid_check', sql`${table.messageId} ~ '^msg_[0-9a-z]{26}$'`),
    check('writeback_ops_label_id_typeid_check', sql`${table.labelId} ~ '^lbl_[0-9a-z]{26}$'`),
    check(
      'writeback_ops_from_label_id_typeid_check',
      sql`${table.fromLabelId} ~ '^lbl_[0-9a-z]{26}$'`,
    ),
  ],
);

/**
 * Before and after state per command, thread, message (null for thread-level state) and
 * attribute: undo, revert and compare-and-set read it. Pruned after 7 days.
 */
export const triageEffects = mail.table(
  'triage_effects',
  {
    commandId: idRef('command_id', 'cmd', () => commands.id, { onDelete: 'cascade' }).notNull(),
    undoGroupId: typeIdColumn('undo_group_id', 'udg'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    mailboxId: idRef('mailbox_id', 'mbx', () => mailboxes.id, { onDelete: 'cascade' }).notNull(),
    threadId: idRef('thread_id', 'thr', () => threads.id, { onDelete: 'cascade' }).notNull(),
    messageId: idRef('message_id', 'msg', () => messages.id, { onDelete: 'cascade' }),
    attribute: text('attribute').$type<EffectAttribute>().notNull(),
    before: jsonb('before').notNull(),
    after: jsonb('after').notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    unique('triage_effects_key')
      .on(table.commandId, table.threadId, table.attribute, table.messageId)
      .nullsNotDistinct(),
    check('triage_effects_attribute_check', sql.raw(`attribute ~ '${ATTRIBUTE_PATTERN}'`)),
    index('triage_effects_undo_group_idx')
      .on(table.undoGroupId)
      .where(sql`${table.undoGroupId} is not null`),
    index('triage_effects_message_idx').on(table.messageId, table.attribute),
    index('triage_effects_created_idx').on(table.createdAt),
    check('triage_effects_command_id_typeid_check', sql`${table.commandId} ~ '^cmd_[0-9a-z]{26}$'`),
    check(
      'triage_effects_undo_group_id_typeid_check',
      sql`${table.undoGroupId} ~ '^udg_[0-9a-z]{26}$'`,
    ),
    check(
      'triage_effects_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('triage_effects_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
    check('triage_effects_mailbox_id_typeid_check', sql`${table.mailboxId} ~ '^mbx_[0-9a-z]{26}$'`),
    check('triage_effects_thread_id_typeid_check', sql`${table.threadId} ~ '^thr_[0-9a-z]{26}$'`),
    check('triage_effects_message_id_typeid_check', sql`${table.messageId} ~ '^msg_[0-9a-z]{26}$'`),
  ],
);

/** Saved filters over mail, built-in presets included (scope `user`). */
export const views = mail.table(
  'views',
  {
    id: idColumn('vw'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    name: text('name').notNull(),
    icon: text('icon'),
    color: text('color'),
    /** Contract `ViewQueryShape`: the raw search string and its clauses. */
    query: jsonb('query').notNull(),
    groupBy: text('group_by').$type<(typeof VIEW_GROUP_BY)[number]>().notNull().default('none'),
    /** Built-in view key; null for user-created views. */
    presetKey: text('preset_key'),
    /**
     * The mailboxes the view covers, in any of the person's workspaces (views live in the home),
     * so no foreign key: unlinking a mailbox removes it here (src/views/home.ts). Null: every
     * included mailbox; empty: none (its last mailbox was unlinked). A `mailbox_inbox` preset
     * holds exactly its mailbox.
     */
    mailboxIds: text('mailbox_ids').array(),
    hidden: boolean('hidden').notNull().default(false),
    position: integer('position').notNull().default(0),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check('views_group_by_check', sql`${table.groupBy} in (${inList(VIEW_GROUP_BY)})`),
    check('views_color_check', sql`${table.color} ~ '^#[0-9a-fA-F]{6}$'`),
    check('views_revision_check', sql`${table.revision} >= 0`),
    // One view per preset key (per mailbox for `mailbox_inbox`) and user.
    uniqueIndex('views_user_preset_idx')
      .on(table.userId, table.presetKey, sql`coalesce(${table.mailboxIds}[1], '')`)
      .where(sql`${table.presetKey} is not null`),
    index('views_user_idx').on(table.organizationId, table.userId, table.position),
    // A person's views in every workspace.
    index('views_user_organization_idx').on(table.userId, table.organizationId),
    // Unlinking a mailbox finds the views naming it, in whichever workspace they live.
    index('views_mailbox_ids_idx').using('gin', table.mailboxIds),
    check('views_id_typeid_check', sql`${table.id} ~ '^vw_[0-9a-z]{26}$'`),
    check(
      'views_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('views_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
  ],
);

/** Per user, address or domain (lowercased); the most specific match wins. */
export const senderPreferences = mail.table(
  'sender_preferences',
  {
    id: idColumn('spr'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    matchType: text('match_type').$type<(typeof SENDER_MATCH_TYPES)[number]>().notNull(),
    matchValue: text('match_value').notNull(),
    screener: text('screener').$type<(typeof SENDER_SCREENER)[number]>(),
    priority: text('priority').$type<(typeof SENDER_PRIORITIES)[number]>(),
    remoteImages: text('remote_images').$type<(typeof SENDER_REMOTE_IMAGES)[number]>(),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique('sender_preferences_match_key').on(
      table.organizationId,
      table.userId,
      table.matchType,
      table.matchValue,
    ),
    check(
      'sender_preferences_match_type_check',
      sql`${table.matchType} in (${inList(SENDER_MATCH_TYPES)})`,
    ),
    check(
      'sender_preferences_match_value_check',
      sql`${table.matchValue} = lower(${table.matchValue})`,
    ),
    check(
      'sender_preferences_screener_check',
      sql`${table.screener} in (${inList(SENDER_SCREENER)})`,
    ),
    check(
      'sender_preferences_priority_check',
      sql`${table.priority} in (${inList(SENDER_PRIORITIES)})`,
    ),
    check(
      'sender_preferences_remote_images_check',
      sql`${table.remoteImages} in (${inList(SENDER_REMOTE_IMAGES)})`,
    ),
    check('sender_preferences_revision_check', sql`${table.revision} >= 0`),
    check('sender_preferences_id_typeid_check', sql`${table.id} ~ '^spr_[0-9a-z]{26}$'`),
    check(
      'sender_preferences_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('sender_preferences_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
  ],
);

/**
 * Address-level contact data (the screener's "known sender"): counts from synced Sent mail.
 * `contact_id` is nullable; set when a contact is linked.
 */
export const contactAddresses = mail.table(
  'contact_addresses',
  {
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    /** Lowercased. */
    address: text('address').notNull(),
    contactId: typeIdColumn('contact_id', 'cnt'),
    sentCount: integer('sent_count').notNull().default(0),
    lastSentAt: timestamp('last_sent_at', { withTimezone: true }),
    /** Last display name seen for the address (sender-controlled: escape when used). */
    displayName: text('display_name'),
    /** Authenticated inbound mail from the address. */
    receivedCount: integer('received_count').notNull().default(0),
    lastReceivedAt: timestamp('last_received_at', { withTimezone: true }),
    /** "Remove from suggestions". */
    hiddenAt: timestamp('hidden_at', { withTimezone: true }),
    /**
     * The name the user saved for the address in a provider contact (`mail.contact.save`).
     * Autocomplete prefers it over `display_name`, which the next message's header overwrites.
     */
    savedName: text('saved_name'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.organizationId, table.userId, table.address] }),
    check('contact_addresses_address_check', sql`${table.address} = lower(${table.address})`),
    check('contact_addresses_sent_count_check', sql`${table.sentCount} >= 0`),
    check('contact_addresses_received_count_check', sql`${table.receivedCount} >= 0`),
    check(
      'contact_addresses_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('contact_addresses_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
    check(
      'contact_addresses_contact_id_typeid_check',
      sql`${table.contactId} ~ '^cnt_[0-9a-z]{26}$'`,
    ),
  ],
);

/** Unsubscribe requests the user made through validated `List-Unsubscribe` headers. */
export const unsubscribes = mail.table(
  'unsubscribes',
  {
    id: idColumn('uns'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    mailboxId: idRef('mailbox_id', 'mbx', () => mailboxes.id, { onDelete: 'cascade' }).notNull(),
    messageId: idRef('message_id', 'msg', () => messages.id, { onDelete: 'set null' }),
    listId: text('list_id'),
    method: text('method').$type<(typeof UNSUBSCRIBE_METHODS)[number]>().notNull(),
    /** Target host only, never the full URL (it may carry a subscriber token). */
    host: text('host'),
    status: text('status').$type<(typeof UNSUBSCRIBE_STATUSES)[number]>().notNull(),
    errorCode: text('error_code'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check('unsubscribes_method_check', sql`${table.method} in (${inList(UNSUBSCRIBE_METHODS)})`),
    check('unsubscribes_status_check', sql`${table.status} in (${inList(UNSUBSCRIBE_STATUSES)})`),
    index('unsubscribes_user_list_idx').on(table.userId, table.listId),
    check('unsubscribes_id_typeid_check', sql`${table.id} ~ '^uns_[0-9a-z]{26}$'`),
    check(
      'unsubscribes_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('unsubscribes_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
    check('unsubscribes_mailbox_id_typeid_check', sql`${table.mailboxId} ~ '^mbx_[0-9a-z]{26}$'`),
    check('unsubscribes_message_id_typeid_check', sql`${table.messageId} ~ '^msg_[0-9a-z]{26}$'`),
  ],
);

// ---------------------------------------------------------------------------------------------
// Sender avatars (src/avatars/). All four tables are
// cache: not in the local-data backup; the pipeline rebuilds them.

export const AVATAR_ENTRY_KINDS = ['person', 'public', 'brand'] as const;
/**
 * Where an entry's picture came from: the user's own account, a provider contact, other contact
 * or directory entry (private photos), Gravatar (public person picture) or a brand logo.
 */
export const AVATAR_ENTRY_SOURCES = [
  'own_account',
  'contact',
  'other_contact',
  'directory',
  'gravatar',
  'brand',
] as const;
export type AvatarEntrySource = (typeof AVATAR_ENTRY_SOURCES)[number];
export const AVATAR_ENTRY_STATUSES = ['pending', 'found', 'none', 'error'] as const;
export type AvatarEntryStatus = (typeof AVATAR_ENTRY_STATUSES)[number];
/** The three privacy switches as the pipeline records which it has asked. */
export const AVATAR_SWITCHES = ['account', 'gravatar', 'brand'] as const;
export type AvatarSwitch = (typeof AVATAR_SWITCHES)[number];
export const AVATAR_PHOTO_SOURCES = [
  'own_account',
  'contact',
  'other_contact',
  'directory',
] as const;

/**
 * The per-user avatar map (`avatar` feed entity, entity id = key): one row per exact address
 * (`person`, `public`) or exact From domain (`brand`) the user has mail from or to. Rows start
 * `pending` at ingest and are resolved by the `mail.avatars` job.
 */
export const avatarAddresses = mail.table(
  'avatar_addresses',
  {
    id: idColumn('ava'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    /** Lowercased address, or lowercased domain (no `@`) for a brand entry. */
    key: text('key').notNull(),
    status: text('status').$type<AvatarEntryStatus>().notNull().default('pending'),
    /** Set while `found`. */
    kind: text('kind').$type<(typeof AVATAR_ENTRY_KINDS)[number]>(),
    source: text('source').$type<AvatarEntrySource>(),
    /**
     * Private photos: the workspace blob, owned by the user (an owned blob is readable only by
     * its creator, a cache blob by the whole workspace); kept while referenced here.
     */
    blobId: typeIdColumn('blob_id', 'blb'),
    /** Private photos: the mailbox whose provider gave it (unlinking clears the entry at once). */
    photoMailboxId: typeIdColumn('photo_mailbox_id', 'mbx'),
    /** sha256 of the image bytes (private and public); a refresh replaces only on change. */
    imageSha256: text('image_sha256'),
    mimeType: text('mime_type'),
    /** etag or photo URL of a provider photo. */
    providerVersion: text('provider_version'),
    /** Switches asked when the row was last resolved: a switch turned on later makes it due. */
    checkedSwitches: text('checked_switches')
      .array()
      .$type<AvatarSwitch[]>()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** Brand rows: the latest authenticated message from the domain (the Spam check). */
    authMessageId: typeIdColumn('auth_message_id', 'msg'),
    /** Newest mail with this key: resolution goes most recent first. */
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull(),
    checkedAt: timestamp('checked_at', { withTimezone: true }),
    nextCheckAt: timestamp('next_check_at', { withTimezone: true }).notNull().defaultNow(),
    /** Consecutive `error` outcomes since the last answer (the error back-off exponent). */
    failures: integer('failures').notNull().default(0),
    /**
     * `none` answers since the last picture (the miss back-off exponent); errors and pending
     * answers in between do not reset it.
     */
    misses: integer('misses').notNull().default(0),
    /** In the user's feed now (found, and its switch on). */
    visible: boolean('visible').notNull().default(false),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique('avatar_addresses_key').on(table.organizationId, table.userId, table.key),
    check('avatar_addresses_key_check', sql`${table.key} = lower(${table.key})`),
    check(
      'avatar_addresses_status_check',
      sql`${table.status} in (${inList(AVATAR_ENTRY_STATUSES)})`,
    ),
    check('avatar_addresses_kind_check', sql`${table.kind} in (${inList(AVATAR_ENTRY_KINDS)})`),
    check(
      'avatar_addresses_source_check',
      sql`${table.source} in (${inList(AVATAR_ENTRY_SOURCES)})`,
    ),
    check(
      'avatar_addresses_found_check',
      sql`${table.status} <> 'found' or (${table.kind} is not null and ${table.imageSha256} is not null)`,
    ),
    check('avatar_addresses_failures_check', sql`${table.failures} >= 0 and ${table.misses} >= 0`),
    check('avatar_addresses_revision_check', sql`${table.revision} >= 0`),
    index('avatar_addresses_due_idx').on(table.organizationId, table.nextCheckAt),
    index('avatar_addresses_visible_idx')
      .on(table.organizationId, table.userId, table.id)
      .where(sql`${table.visible}`),
    index('avatar_addresses_photo_mailbox_idx')
      .on(table.organizationId, table.photoMailboxId)
      .where(sql`${table.photoMailboxId} is not null`),
    index('avatar_addresses_seen_idx').on(table.organizationId, table.userId, table.lastSeenAt),
    index('avatar_addresses_blob_idx')
      .on(table.organizationId, table.blobId)
      .where(sql`${table.blobId} is not null`),
    check('avatar_addresses_id_typeid_check', sql`${table.id} ~ '^ava_[0-9a-z]{26}$'`),
    check(
      'avatar_addresses_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('avatar_addresses_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
    check('avatar_addresses_blob_id_typeid_check', sql`${table.blobId} ~ '^blb_[0-9a-z]{26}$'`),
    check(
      'avatar_addresses_photo_mailbox_id_typeid_check',
      sql`${table.photoMailboxId} ~ '^mbx_[0-9a-z]{26}$'`,
    ),
    check(
      'avatar_addresses_auth_message_id_typeid_check',
      sql`${table.authMessageId} ~ '^msg_[0-9a-z]{26}$'`,
    ),
  ],
);

/**
 * The provider photo index per mailbox (own photo, contacts, other contacts, directory): which
 * addresses have a photo and where to fetch it. Refreshed daily with sync cursors.
 */
export const avatarPhotoIndex = mail.table(
  'avatar_photo_index',
  {
    mailboxId: idRef('mailbox_id', 'mbx', () => mailboxes.id, { onDelete: 'cascade' }).notNull(),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    /** Lowercased. */
    address: text('address').notNull(),
    /**
     * The provider's id for the person (a changes listing names deleted contacts by it); empty
     * for entries without one, `own_account` for the owner's own photo.
     */
    entryId: text('entry_id').notNull().default(''),
    source: text('source').$type<(typeof AVATAR_PHOTO_SOURCES)[number]>().notNull(),
    ref: text('ref').notNull(),
    version: text('version').notNull(),
    /** The listing that last saw the entry (a full listing removes older ones). */
    generation: integer('generation').notNull().default(0),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.mailboxId, table.address, table.entryId] }),
    check('avatar_photo_index_address_check', sql`${table.address} = lower(${table.address})`),
    check(
      'avatar_photo_index_source_check',
      sql`${table.source} in (${inList(AVATAR_PHOTO_SOURCES)})`,
    ),
    index('avatar_photo_index_user_idx').on(table.organizationId, table.userId, table.address),
    index('avatar_photo_index_entry_idx').on(table.mailboxId, table.entryId),
    check(
      'avatar_photo_index_mailbox_id_typeid_check',
      sql`${table.mailboxId} ~ '^mbx_[0-9a-z]{26}$'`,
    ),
    check(
      'avatar_photo_index_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('avatar_photo_index_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
  ],
);

/** Per mailbox: the photo index's sync cursor, schedule and provider back-off. */
export const avatarMailboxState = mail.table(
  'avatar_mailbox_state',
  {
    mailboxId: idRef('mailbox_id', 'mbx', () => mailboxes.id, { onDelete: 'cascade' })
      .primaryKey()
      .notNull(),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    /** Changes-only cursor (Google sync token, Graph delta link); null: list in full next. */
    syncCursor: text('sync_cursor'),
    /** A listing in progress: the next page's cursor (resumed after a throttle or a long run). */
    pageCursor: text('page_cursor'),
    /** Current listing's generation (bumped by each full listing). */
    generation: integer('generation').notNull().default(0),
    nextIndexAt: timestamp('next_index_at', { withTimezone: true }).notNull().defaultNow(),
    /** A throttling answer: no provider call for this mailbox before then. */
    backoffUntil: timestamp('backoff_until', { withTimezone: true }),
    failures: integer('failures').notNull().default(0),
    updatedAt: updatedAt(),
  },
  (table) => [
    check('avatar_mailbox_state_failures_check', sql`${table.failures} >= 0`),
    check(
      'avatar_mailbox_state_mailbox_id_typeid_check',
      sql`${table.mailboxId} ~ '^mbx_[0-9a-z]{26}$'`,
    ),
    check(
      'avatar_mailbox_state_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
  ],
);

/** Per user: which switches the feed currently reflects, and the one-time backfill. */
export const avatarUsers = mail.table(
  'avatar_users',
  {
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    switches: text('switches')
      .array()
      .$type<AvatarSwitch[]>()
      .notNull()
      .default(sql`'{}'::text[]`),
    backfilledAt: timestamp('backfilled_at', { withTimezone: true }),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.organizationId, table.userId] }),
    check(
      'avatar_users_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('avatar_users_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
  ],
);

// ---------------------------------------------------------------------------------------------
// Compose. Drafts, their attachments, signatures and
// templates are local-only (backed up in the desktop app). Drafts reference parent and quoted mail
// by provider identity (mailbox, provider message and thread IDs), never by local ids.

/** `{ to, cc, bcc }` as contract `ComposeAddress` values. */
export interface DraftAddresses {
  to: { name?: string; email: string }[];
  cc: { name?: string; email: string }[];
  bcc: { name?: string; email: string }[];
}

/** Rich signatures; provider signatures (Gmail send-as) are imported read-only. */
export const signatures = mail.table(
  'signatures',
  {
    id: idColumn('sig'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    name: text('name').notNull(),
    source: text('source').$type<(typeof SIGNATURE_SOURCES)[number]>().notNull().default('user'),
    /** Provider signatures: the alias they came from. */
    aliasId: idRef('alias_id', 'sas', (): AnyPgColumn => sendAsAliases.id, {
      onDelete: 'cascade',
    }),
    doc: jsonb('doc'),
    html: text('html').notNull().default(''),
    /** Contract `DraftAttachment[]` (inline images as owned blobs). */
    attachments: jsonb('attachments')
      .notNull()
      .default(sql`'[]'::jsonb`),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check('signatures_source_check', sql`${table.source} in (${inList(SIGNATURE_SOURCES)})`),
    check(
      'signatures_alias_source_check',
      sql`(${table.source} = 'provider') = (${table.aliasId} is not null)`,
    ),
    check('signatures_revision_check', sql`${table.revision} >= 0`),
    index('signatures_user_idx').on(table.organizationId, table.userId),
    uniqueIndex('signatures_alias_idx')
      .on(table.aliasId)
      .where(sql`${table.aliasId} is not null`),
    check('signatures_id_typeid_check', sql`${table.id} ~ '^sig_[0-9a-z]{26}$'`),
    check(
      'signatures_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('signatures_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
    check('signatures_alias_id_typeid_check', sql`${table.aliasId} ~ '^sas_[0-9a-z]{26}$'`),
  ],
);

/** Snippets and canned replies with `{{variables}}`; private, or shared with the organization. */
export const templates = mail.table(
  'templates',
  {
    id: idColumn('tpl'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    /** The author. */
    userId: typeIdColumn('user_id', 'usr').notNull(),
    visibility: text('visibility')
      .$type<(typeof TEMPLATE_VISIBILITY)[number]>()
      .notNull()
      .default('private'),
    name: text('name').notNull(),
    subject: text('subject').notNull().default(''),
    doc: jsonb('doc'),
    html: text('html').notNull().default(''),
    /** Contract `DraftAttachment[]`. */
    attachments: jsonb('attachments')
      .notNull()
      .default(sql`'[]'::jsonb`),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check(
      'templates_visibility_check',
      sql`${table.visibility} in (${inList(TEMPLATE_VISIBILITY)})`,
    ),
    check('templates_revision_check', sql`${table.revision} >= 0`),
    index('templates_user_idx').on(table.organizationId, table.userId),
    index('templates_shared_idx')
      .on(table.organizationId)
      .where(sql`${table.visibility} = 'organization'`),
    check('templates_id_typeid_check', sql`${table.id} ~ '^tpl_[0-9a-z]{26}$'`),
    check(
      'templates_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('templates_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
  ],
);

/**
 * Compose state, synced outward to the provider. A draft is `editing` until sent; `queued`
 * waits for `send_at` (undo window or scheduled); the send job claims it (`queued → sending`,
 * `send_started_at` committed before the provider call), then `sent` or `failed`.
 */
export const drafts = mail.table(
  'drafts',
  {
    id: idColumn('drf'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    /** The author (scope `user`). */
    userId: typeIdColumn('user_id', 'usr').notNull(),
    mailboxId: idRef('mailbox_id', 'mbx', () => mailboxes.id, { onDelete: 'cascade' }).notNull(),
    kind: text('kind').$type<(typeof DRAFT_KIND_VALUES)[number]>().notNull(),
    aliasId: idRef('alias_id', 'sas', () => sendAsAliases.id, { onDelete: 'set null' }),
    /** Contract `ComposeAddress`, resolved from the alias when the draft was last saved. */
    fromAddress: jsonb('from_address').$type<{ name?: string; email: string }>(),
    addresses: jsonb('addresses')
      .$type<DraftAddresses>()
      .notNull()
      .default(sql`'{"to":[],"cc":[],"bcc":[]}'::jsonb`),
    subject: text('subject').notNull().default(''),
    snippet: text('snippet').notNull().default(''),
    /** Tiptap JSON (re-editing); null for adopted provider drafts never opened in the editor. */
    bodyDoc: jsonb('body_doc'),
    /** The client's email-safe HTML and text; re-sanitized at every send and provider push. */
    bodyHtml: text('body_html').notNull().default(''),
    bodyText: text('body_text').notNull().default(''),
    /** Replies and forwards: the parent message by provider identity. */
    parentMailboxId: typeIdColumn('parent_mailbox_id', 'mbx'),
    parentProviderMessageId: text('parent_provider_message_id'),
    parentProviderThreadId: text('parent_provider_thread_id'),
    /** The quoted original by provider identity, and how it shows (`collapsed`, `omitted`). */
    quoteMailboxId: typeIdColumn('quote_mailbox_id', 'mbx'),
    quoteProviderMessageId: text('quote_provider_message_id'),
    quoteProviderThreadId: text('quote_provider_thread_id'),
    quoteMode: text('quote_mode').$type<(typeof QUOTE_MODES)[number]>(),
    /** `<uuidv7@from-domain>`, generated at creation and kept across pushes. */
    rfcMessageId: text('rfc_message_id').notNull(),
    inReplyTo: text('in_reply_to'),
    references: text('references')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    signatureId: idRef('signature_id', 'sig', () => signatures.id, { onDelete: 'set null' }),
    state: text('state').$type<DraftStateValue>().notNull().default('editing'),
    /** Queued sends go out at this time (end of the undo window, or the scheduled time). */
    sendAt: timestamp('send_at', { withTimezone: true }),
    scheduled: boolean('scheduled').notNull().default(false),
    /**
     * Who queued the send (scope `user`): the author, or another member a send authorizer let
     * send it. Null when none was recorded: the author sent it.
     */
    sendRequestedBy: typeIdColumn('send_requested_by', 'usr'),
    /**
     * The `options` of the `mail.draft.send` that queued it (JSON, never secrets), handed to send
     * guards and sent handlers on every path of this send; null when it carried none. Cleared
     * whenever the draft stops being queued without failing: sent, undone, edited, discarded,
     * moved to another mailbox (the copy left behind), and never carried by an archive move. A
     * `failed` draft keeps them until it is edited or queued again ("Send again" replaces them).
     */
    sendOptions: jsonb('send_options').$type<Record<string, unknown>>(),
    /** Set by the claim, committed before the provider call; recovery waits lease + grace. */
    sendStartedAt: timestamp('send_started_at', { withTimezone: true }),
    /** The job lease that claimed the send. */
    sendLeaseToken: text('send_lease_token'),
    /**
     * When the send job claimed the draft, by the database clock (set by the claim with `now()`
     * and compared with `now()`; nothing else writes it): a claim with nothing sent yet is taken
     * over only once it is a lease old and no live job holds its token.
     */
    sendClaimedAt: timestamp('send_claimed_at', { withTimezone: true }),
    sendAttempts: integer('send_attempts').notNull().default(0),
    /** Transient failures: the next attempt is due at this time. */
    retryAt: timestamp('retry_at', { withTimezone: true }),
    lastErrorCode: text('last_error_code'),
    /** Follow-up reminder to set on the thread once sent. */
    remindAt: timestamp('remind_at', { withTimezone: true }),
    /** Contract `DraftFailureCode` while `failed`. */
    failureCode: text('failure_code'),
    failedAt: timestamp('failed_at', { withTimezone: true }),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    /** The send receipt: where the provider put the sent message. */
    sentProviderMessageId: text('sent_provider_message_id'),
    sentProviderThreadId: text('sent_provider_thread_id'),
    /** The Message-ID as the provider stored it. */
    sentRfcMessageId: text('sent_rfc_message_id'),
    /**
     * The provider link: Gmail draft ID, Graph immutable ID or IMAP Message-ID; the full
     * adapter `ProviderDraftRef` in `provider_ref`.
     */
    providerDraftId: text('provider_draft_id'),
    providerRef: jsonb('provider_ref'),
    /** The current Gmail message ID and earlier ones until sync reports them gone. */
    providerMessageIds: text('provider_message_ids')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** Gmail message ID, Graph `changeKey`, IMAP UID: what we last pushed or adopted. */
    providerVersion: text('provider_version'),
    /** The revision last pushed to the provider; null before the first push. */
    pushedRevision: bigint('pushed_revision', { mode: 'number' }),
    pushedAt: timestamp('pushed_at', { withTimezone: true }),
    /**
     * Start of the oldest provider save (create or update) whose outcome is not confirmed yet,
     * committed before the call; with `save_revision`, the revision that save carried. A new
     * provider version landing after it is our own (a lost receipt), not an edit elsewhere.
     */
    saveStartedAt: timestamp('save_started_at', { withTimezone: true }),
    saveRevision: bigint('save_revision', { mode: 'number' }),
    /**
     * The revision of the last content change (a save, a provider version taking over, loaded
     * provider content). A save is stale only when its `expectedRevision` is below it, so
     * bookkeeping revisions never conflict with the composer.
     */
    editedRevision: bigint('edited_revision', { mode: 'number' }).notNull().default(0),
    providerSync: text('provider_sync')
      .$type<(typeof DRAFT_PROVIDER_SYNC)[number]>()
      .notNull()
      .default('pending'),
    notice: text('notice').$type<(typeof DRAFT_NOTICES)[number]>(),
    /** `save_refused`: why the provider refused the save (`too_large`, `invalid_header`, ...). */
    noticeCode: text('notice_code'),
    /** Discarded locally; the row stays until the provider draft is deleted too. */
    discardedAt: timestamp('discarded_at', { withTimezone: true }),
    /**
     * Set on the row a move to another mailbox leaves behind (`src/drafts/move.ts`): a discarded
     * row holding the old mailbox's provider link, never in the feed. Its provider copy is
     * deleted only once the moved draft is held by its new mailbox (or sent, discarded, kept
     * local or gone: the reference is nulled when that row goes).
     */
    movedToId: idRef('moved_to_id', 'drf', (): AnyPgColumn => drafts.id, {
      onDelete: 'set null',
    }),
    /** Provenance: `user`, `ai`, `template`, or `provider` (adopted from elsewhere). */
    createdBy: text('created_by')
      .$type<(typeof DRAFT_CREATED_BY)[number]>()
      .notNull()
      .default('user'),
    /** The AI run that produced the draft (an `ai_runs` id; no reference). */
    aiRunId: text('ai_run_id'),
    /** The AI-proposed body as first produced; never in the feed row. */
    aiOriginal: jsonb('ai_original').$type<DraftAiOriginal>(),
    /**
     * An iMIP part (RFC 6047) the send carries as `OutgoingMessage.icalEvent`: the calendar
     * module's REPLY to an invitation. Such a draft is queued by the server, never saved to the
     * provider (`provider_sync = local_only`) and never editable; Gmail and SMTP only.
     */
    icalEvent: jsonb('ical_event').$type<{ method: CalendarMethod; content: string }>(),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check('drafts_kind_check', sql`${table.kind} in (${inList(DRAFT_KIND_VALUES)})`),
    check('drafts_created_by_check', sql`${table.createdBy} in (${inList(DRAFT_CREATED_BY)})`),
    check('drafts_state_check', sql`${table.state} in (${inList(DRAFT_STATE_VALUES)})`),
    check(
      'drafts_provider_sync_check',
      sql`${table.providerSync} in (${inList(DRAFT_PROVIDER_SYNC)})`,
    ),
    check('drafts_notice_check', sql`${table.notice} in (${inList(DRAFT_NOTICES)})`),
    check('drafts_quote_mode_check', sql`${table.quoteMode} in (${inList(QUOTE_MODES)})`),
    check(
      'drafts_parent_check',
      sql`(${table.parentMailboxId} is null) = (${table.parentProviderMessageId} is null)
        and (${table.parentMailboxId} is null) = (${table.parentProviderThreadId} is null)`,
    ),
    check(
      'drafts_quote_check',
      sql`(${table.quoteMailboxId} is null) = (${table.quoteProviderMessageId} is null)
        and (${table.quoteMailboxId} is null) = (${table.quoteProviderThreadId} is null)
        and (${table.quoteMailboxId} is null) = (${table.quoteMode} is null)`,
    ),
    check(
      'drafts_queued_check',
      sql`${table.state} not in ('queued', 'sending') or ${table.sendAt} is not null`,
    ),
    check('drafts_send_attempts_check', sql`${table.sendAttempts} >= 0`),
    // Only the hidden row a move leaves behind names the moved draft, and it is always discarded.
    check(
      'drafts_moved_to_check',
      sql`${table.movedToId} is null or ${table.discardedAt} is not null`,
    ),
    check('drafts_revision_check', sql`${table.revision} >= 0`),
    index('drafts_user_idx').on(table.organizationId, table.userId, table.id),
    // The send job's next due draft per mailbox.
    index('drafts_due_idx')
      .on(table.mailboxId, table.sendAt)
      .where(sql`${table.state} in ('queued', 'sending')`),
    // The push job's work per mailbox.
    index('drafts_push_idx')
      .on(table.mailboxId)
      .where(sql`${table.providerSync} = 'pending' or ${table.discardedAt} is not null`),
    // Linked drafts of a thread, and linking provider drafts at sync.
    index('drafts_parent_thread_idx')
      .on(table.mailboxId, table.parentProviderThreadId)
      .where(sql`${table.parentProviderThreadId} is not null`),
    // One local draft per provider draft: linking and adoption never create a second.
    uniqueIndex('drafts_provider_draft_idx')
      .on(table.mailboxId, table.providerDraftId)
      .where(sql`${table.providerDraftId} is not null`),
    index('drafts_provider_message_ids_idx').using('gin', table.providerMessageIds),
    // Copies left by moves, per moved draft (wake-ups, re-adoption, the FK's set null).
    index('drafts_moved_to_idx')
      .on(table.movedToId)
      .where(sql`${table.movedToId} is not null`),
    index('drafts_rfc_message_idx').on(table.mailboxId, table.rfcMessageId),
    // Synced Sent copies match a sent draft by the Message-ID the provider stored.
    index('drafts_sent_rfc_message_idx')
      .on(table.mailboxId, table.sentRfcMessageId)
      .where(sql`${table.sentRfcMessageId} is not null`),
    check('drafts_id_typeid_check', sql`${table.id} ~ '^drf_[0-9a-z]{26}$'`),
    check(
      'drafts_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('drafts_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
    check('drafts_mailbox_id_typeid_check', sql`${table.mailboxId} ~ '^mbx_[0-9a-z]{26}$'`),
    check('drafts_alias_id_typeid_check', sql`${table.aliasId} ~ '^sas_[0-9a-z]{26}$'`),
    check(
      'drafts_parent_mailbox_id_typeid_check',
      sql`${table.parentMailboxId} ~ '^mbx_[0-9a-z]{26}$'`,
    ),
    check(
      'drafts_quote_mailbox_id_typeid_check',
      sql`${table.quoteMailboxId} ~ '^mbx_[0-9a-z]{26}$'`,
    ),
    check('drafts_signature_id_typeid_check', sql`${table.signatureId} ~ '^sig_[0-9a-z]{26}$'`),
  ],
);

/** A draft's attachments in order: bytes in owned blobs (`public.blobs`). */
export const draftAttachments = mail.table(
  'draft_attachments',
  {
    draftId: idRef('draft_id', 'drf', () => drafts.id, { onDelete: 'cascade' }).notNull(),
    position: integer('position').notNull(),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    blobId: typeIdColumn('blob_id', 'blb').notNull(),
    filename: text('filename').notNull(),
    mimeType: text('mime_type').notNull(),
    size: bigint('size', { mode: 'number' }).notNull(),
    inline: boolean('inline').notNull().default(false),
    /** Content-ID without angle brackets, for `cid:` references. */
    contentId: text('content_id'),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.draftId, table.position] }),
    check('draft_attachments_size_check', sql`${table.size} >= 0`),
    check('draft_attachments_position_check', sql`${table.position} >= 0`),
    // Blob collection never removes a blob a draft references.
    index('draft_attachments_blob_idx').on(table.organizationId, table.blobId),
    check('draft_attachments_draft_id_typeid_check', sql`${table.draftId} ~ '^drf_[0-9a-z]{26}$'`),
    check(
      'draft_attachments_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('draft_attachments_blob_id_typeid_check', sql`${table.blobId} ~ '^blb_[0-9a-z]{26}$'`),
  ],
);

export * from './oauth-schema.ts';
