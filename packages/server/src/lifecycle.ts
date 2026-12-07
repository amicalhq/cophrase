// SPDX-License-Identifier: AGPL-3.0-only

// The `dataLifecycle` module hook: each module exports,
// imports and purges what it owns. A host runs them as resumable jobs: a user's data archive
// (export, and import into an empty target) and removing an account (purge). Types only here;
// the export itself is in `archive/export.ts`.
import type {
  ArchiveExclusion,
  ArchiveLine,
  ArchiveManifest,
  Deployment,
} from '@cophrase/contracts';
import type { Database, Executor, ScopeOrganizationId, Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';

/** Whose data a lifecycle step handles. Every query stays scoped to this organization. */
export interface LifecycleScope {
  db: Database;
  organizationId: ScopeOrganizationId;
  userId: Id<'usr'>;
  /** Aborted when the job is cancelled or the server stops; stop between batches. */
  signal: AbortSignal;
  /**
   * Account removal's last attempt: a step that waits on something transient (a provider's
   * revocation endpoint) goes on without it instead of failing the removal.
   */
  lastAttempt?: boolean;
  /**
   * Account removal: the person's mailboxes a module keeps (`claimMailboxes`); `unlink` leaves
   * them alone.
   */
  keptMailboxes?: ReadonlySet<Id<'mbx'>>;
}

/** An entity this module exports, with the version of its `ArchiveLine.data` shape. */
export interface LifecycleEntity {
  /** Entity name as in the change feed (`label`, `ai_skill`). */
  entity: string;
  version: number;
}

export interface ExportContext extends LifecycleScope {
  /** Appends one row to `entities/<entity>.jsonl`. Never pass secrets. */
  write: (entity: string, line: ArchiveLine) => Promise<void>;
  /** Adds an owned blob the rows refer to (written once however often it is named). */
  blob: (blobId: Id<'blb'>) => Promise<void>;
  /** Lists rows left behind (the workspace's own data), so the UI can show what stays. */
  exclude: (exclusion: Omit<ArchiveExclusion, 'module'>) => void;
  /**
   * Where the export runs. In `embedded` mode the workspace is the single local user's own, so
   * its data moves too and arrives as the user's own.
   */
  deployment: Deployment;
}

export interface ImportContext extends LifecycleScope {
  /**
   * The archive's user and organization, remapped to `userId` and `organizationId`, and the
   * deployment it came from (as the manifest claims: an archive is untrusted input).
   */
  source: { userId: Id<'usr'>; organizationId: Id<'org'>; deployment: Deployment };
  /**
   * Called when a row's id exists in the target for another owner: fails the import loudly
   * (`id_clash`). A row that exists for the same owner was imported before (a resumed job) and
   * is skipped, so imports are idempotent.
   */
  clash: (entity: string, id: string) => never;
  /**
   * Records the keys of rows `import` inserted, in its transaction, so a rollback deletes
   * exactly those (opaque strings the module's `rollback` reads back).
   */
  record: (entity: string, keys: readonly string[], tx: Transaction) => Promise<void>;
  /**
   * Owned blobs this archive brought (its manifest's ids, and the target's ids for bytes it
   * already had). A row may name only these or blobs the importing user created.
   */
  blobs: ReadonlySet<string>;
}

/**
 * Why an import is refused, with details for the UI. `reason` is a short code of the refusing
 * module's own (mail: `mailbox_already_linked`, `id_clash`); the importer passes it through.
 */
export interface ImportRefusal {
  reason: string;
  details: Record<string, unknown>;
}

/** One batch of a purge; the job calls `purge` again until `done`. */
export interface PurgeResult {
  done: boolean;
}

export interface DataLifecycle {
  /** What `export` writes and `import` reads, in import order (referenced entities first). */
  entities: readonly LifecycleEntity[];
  /** Writes the user's rows of every entity in `entities`. */
  export?: (ctx: ExportContext) => Promise<void>;
  /**
   * Of `entities`, the names the target user already has rows of; a non-empty answer refuses
   * the import (`target_not_empty`). Per-user data has no merge.
   */
  occupied?: (scope: Omit<LifecycleScope, 'signal'>, db: Executor) => Promise<string[]>;
  /**
   * Further checks on a new import before anything is written, from the manifest alone (mail:
   * a mailbox whose provider account is already linked on this server, a mailbox id in use).
   * A refusal stops the import.
   */
  admit?: (
    scope: Omit<LifecycleScope, 'signal'>,
    manifest: ArchiveManifest,
    db: Executor,
  ) => Promise<ImportRefusal | null>;
  /**
   * Work for one batch that must not hold its transaction (sealing a fresh secret goes through
   * the cipher, which may read the database or another process). Its result is `import`'s
   * `prepared`. Runs again when the batch is retried.
   */
  prepareImport?: (
    ctx: ImportContext,
    entity: LifecycleEntity,
    lines: readonly ArchiveLine[],
  ) => Promise<unknown>;
  /**
   * Checks one batch of lines without writing (decoding, owners, shapes, keys taken by someone
   * else). The import job runs it over every file before its first write, so a bad archive
   * changes nothing. Throws as `import` would.
   */
  check?: (
    ctx: ImportContext,
    entity: LifecycleEntity,
    lines: readonly ArchiveLine[],
    db: Executor,
  ) => Promise<void>;
  /**
   * Deletes rows `import` inserted, by the keys it recorded (`ImportContext.record`), inside
   * `tx`, after a terminal failure: the target is empty again for a corrected archive, and no
   * row the user had before is touched. The job calls it in reverse order, a batch at a time.
   */
  rollback?: (
    ctx: ImportContext,
    entity: LifecycleEntity,
    keys: readonly string[],
    tx: Transaction,
  ) => Promise<void>;
  /** Imports one batch of lines of one entity, inside `tx`. */
  import?: (
    ctx: ImportContext,
    entity: LifecycleEntity,
    lines: readonly ArchiveLine[],
    tx: Transaction,
    prepared?: unknown,
  ) => Promise<void>;
  /**
   * Account removal's first step: stops and unlinks what the user holds at providers (mail:
   * their mailboxes, revoking provider grants, then mail's own mailbox purge). Runs in module
   * load order, before any `purge`. Bounded and idempotent like `purge`.
   */
  unlink?: (ctx: LifecycleScope) => Promise<PurgeResult>;
  /**
   * Account removal, asked by the mail module's unlink step: the leaving person's mailboxes this
   * module keeps (it passes them to another owner instead of their being unlinked). `pending`:
   * a choice is still awaited, so unlinking waits and the step runs again later. Bounded and
   * idempotent; read-only apart from the module's own rows.
   */
  claimMailboxes?: (ctx: LifecycleScope) => Promise<MailboxClaim>;
  /**
   * A mailbox changed hands (a module's transfer, for example when its owner leaves): delete the previous owner's personal rows keyed by it (AI labels, embeddings,
   * memories). Runs in the transfer's transaction; scope by organization.
   */
  mailboxOwnerChanged?: (tx: Executor, change: MailboxOwnerChange) => Promise<void>;
  /**
   * A person handed their home workspace over to someone else: copy what of theirs
   * lives in the home (home-scoped settings, views) from `from` to their new, empty home `to`.
   * Runs in the handover's transaction, before the person's removal from `from` starts (their
   * data there is purged later by that removal's job); scope every query by organization.
   */
  homeHandedOver?: (tx: Executor, change: HomeHandover) => Promise<void>;
  /**
   * Deletes the user's rows in one bounded batch (provider tokens are revoked before, by the
   * mail module's unlink step). Must be idempotent: a resumed job calls it again. Account
   * removal calls modules in reverse load order, so a module's rows go before those of the
   * modules it builds on.
   */
  purge?: (ctx: LifecycleScope) => Promise<PurgeResult>;
  /**
   * Deleting a whole workspace, once its rows are gone: what the module keeps outside the
   * database for it (blob files, cached data keys). Idempotent: a resumed deletion calls it again.
   */
  purgeWorkspace?: (ctx: WorkspacePurgeScope) => Promise<void>;
}

export interface MailboxOwnerChange {
  organizationId: Id<'org'>;
  mailboxId: Id<'mbx'>;
  previousOwner: Id<'usr'>;
  newOwner: Id<'usr'>;
}

/** A home workspace handed over (`DataLifecycle.homeHandedOver`). */
export interface HomeHandover {
  userId: Id<'usr'>;
  /** The old home, now owned by `newOwner`; the person is leaving it. */
  from: Id<'org'>;
  /** The person's new, empty home. */
  to: Id<'org'>;
  newOwner: Id<'usr'>;
}

/** What a module keeps of a leaving person's mailboxes (`DataLifecycle.claimMailboxes`). */
export interface MailboxClaim {
  kept: readonly Id<'mbx'>[];
  pending: boolean;
}

/** The workspace a deletion purges (`DataLifecycle.purgeWorkspace`). */
export interface WorkspacePurgeScope {
  db: Database;
  organizationId: ScopeOrganizationId;
  signal: AbortSignal;
}
