// SPDX-License-Identifier: AGPL-3.0-only

// The label mirror job (`mail.label_mirror:<mailboxId>`): a mailbox's mirrors of app labels as
// Gmail user labels named `AI/<label name>`. Queued by `mail.label.update` (src/mirrors/toggle.ts)
// and kept alive by the mail scheduler (`orphaned`). Per mirror of the mailbox:
//
// - `pending` with the toggle on: ensure the `AI` parent (created if missing, adopted if it
//   exists), then the mirror label. A label the mirror created before (`provider_label_id`) is
//   adopted and renamed to the current name when it differs. Otherwise an existing label of that
//   name (Gmail compares names case-insensitively) is a clash: the mirror fails `name_taken` and the
//   label is never touched, unless this mirror itself started a create whose answer was lost
//   (`error_code = 'create_started'`, written before the call). Success stores the provider label
//   row (a normal `type = 'user'` provider label, as sync would) and marks the mirror `active`;
//   other permanent failures are `error` with the provider's safe code. Transient failures throw
//   and the runner retries.
// - `active` with the toggle on: backfill. Messages carrying the app label but not the mirror
//   label get it through the triage path (a `TriageRun`, so the outbox queues `add_label` ops and
//   the write-back job applies them), a batch per transaction, the job queued again while batches
//   remain.
// - Toggle off: the mirror label is removed from the mailbox's messages the same way, in batches;
//   the provider label stays in Gmail.
//
// Privacy: a mirror only ever adds its label where the app label may be carried
// (`mayCarryAppLabel`): a row on a mailbox that may not carry it is marked `error` (`forbidden`)
// and never writes, and the triage run checks the rule again per message. Provider system labels
// and categories are never created, renamed or written: only the mirror's own user label is.
import { organizationScope } from '@cophrase/db';
import type { Database, Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { ProviderError, type MailAdapter, type ProviderFolder } from '@cophrase/mail-providers';
import type { JobDefinition } from '@cophrase/server';
import { and, asc, eq, sql } from 'drizzle-orm';
import { ChangeBuffer } from '../change-buffer.ts';
import { mayCarryAppLabel } from '../labels/carry.ts';
import type { MailboxRow } from '../mappers.ts';
import { upsertFolders } from '../repository.ts';
import { labelMirrors, labels, mailboxes } from '../schema.ts';
import type { SyncEngine } from '../sync/engine.ts';
import {
  ensureMailboxJob,
  noLiveJob,
  otherRunning,
  type SelfHealingJob,
} from '../sync/schedule.ts';
import { pushLabel, rowsOf } from '../threads.ts';
import { TriageRun } from '../triage/run.ts';
import { LABEL_MIRROR_ACTOR, LABEL_MIRROR_JOB } from './kinds.ts';
import {
  CREATE_STARTED_CODE,
  MIRROR_PARENT,
  loadMirrorSummaries,
  mirrorLabelName,
} from './state.ts';

/** Messages per backfill or removal transaction. */
export const MIRROR_BATCH = 200;
/** `error_code` of a pending mirror whose `labels.create` was sent (its answer may be lost). */
export const CREATE_STARTED = CREATE_STARTED_CODE;

const ACTIVE = ['syncing', 'ready', 'error'] as const;
const TRANSIENT = new Set<ProviderError['code']>([
  'rate_limited',
  'network',
  'provider',
  'not_found',
]);
const CREDENTIAL = new Set<ProviderError['code']>(['auth_expired', 'auth_revoked']);

type LabelRow = typeof labels.$inferSelect;
type MirrorRow = typeof labelMirrors.$inferSelect;

export interface LabelMirrorJobDeps {
  engine: Pick<SyncEngine, 'adapterFor'>;
  now: () => number;
}

function mailboxIdOf(value: unknown): Id<'mbx'> {
  const mailboxId = (value as { mailboxId?: unknown } | null)?.mailboxId;
  if (typeof mailboxId !== 'string' || !mailboxId.startsWith('mbx_')) {
    throw new Error('label mirror job without a mailbox id');
  }
  return mailboxId as Id<'mbx'>;
}

/** Full Gmail names (`AI/Receipts`) by provider id, from a listing's leaf names and parents. */
function fullNames(folders: readonly ProviderFolder[]): Map<string, string> {
  const byId = new Map(folders.map((folder) => [folder.providerId, folder]));
  const names = new Map<string, string>();
  const nameOf = (folder: ProviderFolder, depth = 0): string => {
    const known = names.get(folder.providerId);
    if (known !== undefined) return known;
    const parent = folder.parentProviderId ? byId.get(folder.parentProviderId) : undefined;
    const name = parent && depth < 32 ? `${nameOf(parent, depth + 1)}/${folder.name}` : folder.name;
    names.set(folder.providerId, name);
    return name;
  };
  for (const folder of folders) nameOf(folder);
  return names;
}

/** A provider listing with lookups by (case-insensitive) full name among user labels. */
class Listing {
  readonly folders: readonly ProviderFolder[];
  readonly #names: Map<string, string>;

  constructor(folders: readonly ProviderFolder[]) {
    this.folders = folders;
    this.#names = fullNames(folders);
  }

  byId(providerId: string): ProviderFolder | undefined {
    return this.folders.find((folder) => folder.providerId === providerId);
  }

  fullName(providerId: string): string | undefined {
    return this.#names.get(providerId);
  }

  /** A user label whose full name equals `name` ignoring case (Gmail's duplicate rule). */
  userLabel(name: string): ProviderFolder | undefined {
    const wanted = name.toLowerCase();
    return this.folders.find(
      (folder) =>
        folder.type === 'user' &&
        folder.systemId === null &&
        this.#names.get(folder.providerId)?.toLowerCase() === wanted,
    );
  }

  /** `providerId` and its ancestors, ancestors first. */
  chain(providerId: string): ProviderFolder[] {
    const chain: ProviderFolder[] = [];
    let current = this.byId(providerId);
    while (current && chain.length < 32) {
      chain.unshift(current);
      current = current.parentProviderId ? this.byId(current.parentProviderId) : undefined;
    }
    return chain;
  }
}

/** Bumps the app label's revision and records it with its mirrors (status changes reach clients). */
async function touchAppLabel(
  tx: Transaction,
  changes: ChangeBuffer,
  labelId: Id<'lbl'>,
): Promise<void> {
  const [row] = await tx
    .update(labels)
    .set({ revision: sql`${labels.revision} + 1`, updatedAt: sql`now()` })
    .where(eq(labels.id, labelId))
    .returning();
  if (!row) return;
  pushLabel(changes, row, (await loadMirrorSummaries(tx, [row.id])).get(row.id));
}

/** Whether `labelId` is a provider label of the mailbox. */
async function providerLabelOf(
  db: Database,
  mailboxId: Id<'mbx'>,
  labelId: Id<'lbl'>,
): Promise<boolean> {
  const [row] = await db
    .select({ id: labels.id })
    .from(labels)
    .where(
      and(eq(labels.id, labelId), eq(labels.mailboxId, mailboxId), eq(labels.source, 'provider')),
    );
  return row !== undefined;
}

export function createLabelMirrorJob(deps: LabelMirrorJobDeps): SelfHealingJob {
  async function write<T>(
    db: Database,
    organizationId: Id<'org'>,
    notify: (organizationId: Id<'org'>, seq: string) => void,
    fn: (tx: Transaction, changes: ChangeBuffer) => Promise<T>,
  ): Promise<T> {
    const changes = new ChangeBuffer(organizationId, LABEL_MIRROR_ACTOR);
    const { result, seqs } = await db.transaction(async (tx) => {
      const value = await fn(tx, changes);
      return { result: value, seqs: await changes.flush(tx) };
    });
    const last = seqs.at(-1);
    if (last) notify(organizationId, last);
    return result;
  }

  /** Sets a mirror's status (only while it is still for the same app label name, see below). */
  async function setMirror(
    db: Database,
    mirror: MirrorRow,
    notify: (organizationId: Id<'org'>, seq: string) => void,
    patch: {
      status?: MirrorRow['status'];
      errorCode?: string | null;
      providerLabelId?: Id<'lbl'>;
      providerRef?: string;
    },
    expectName?: string,
  ): Promise<void> {
    await write(db, mirror.organizationId, notify, async (tx, changes) => {
      // The label row first (as `mail.label.update` takes it): a rename or toggle committed
      // meanwhile wins, and its own job run picks the mirror up again.
      const [label] = await tx
        .select({ name: labels.name, syncToProvider: labels.syncToProvider })
        .from(labels)
        .where(eq(labels.id, mirror.labelId))
        .for('update');
      if (!label) return;
      const stale = expectName !== undefined && label.name !== expectName;
      // A stale run still records which provider label is the mirror's own.
      const set = stale
        ? {
            ...(patch.providerLabelId !== undefined
              ? { providerLabelId: patch.providerLabelId }
              : {}),
            ...(patch.providerRef !== undefined ? { providerRef: patch.providerRef } : {}),
          }
        : patch;
      if (Object.keys(set).length === 0) return;
      await tx
        .update(labelMirrors)
        .set({ ...set, updatedAt: sql`now()` })
        .where(
          and(
            eq(labelMirrors.labelId, mirror.labelId),
            eq(labelMirrors.mailboxId, mirror.mailboxId),
          ),
        );
      if (!stale && patch.status !== undefined) await touchAppLabel(tx, changes, mirror.labelId);
    });
  }

  /**
   * Creates or adopts the mirror's provider label (see the header). Returns the local provider
   * label id once active, else null.
   */
  async function ensureProviderLabel(
    db: Database,
    mailbox: MailboxRow,
    adapter: MailAdapter,
    mirror: MirrorRow,
    label: LabelRow,
    notify: (organizationId: Id<'org'>, seq: string) => void,
  ): Promise<Id<'lbl'> | null> {
    const fail = (code: string) =>
      setMirror(db, mirror, notify, { status: 'error', errorCode: code }, label.name);
    if (!mailbox.capabilities.write) {
      // Stays pending: the scheduler starts the job again once the grant allows writes.
      await setMirror(db, mirror, notify, { status: 'pending', errorCode: 'no_write_access' });
      return null;
    }
    if (mailbox.capabilities.folders || !adapter.createLabel) {
      await fail('not_supported');
      return null;
    }
    const desired = mirrorLabelName(label.name);
    try {
      let listing = new Listing(await adapter.listFolders());
      // The parent: adopted when it exists (any case), else created.
      if (!listing.userLabel(MIRROR_PARENT)) {
        try {
          await adapter.createLabel(MIRROR_PARENT);
        } catch (error) {
          if (!(error instanceof ProviderError && error.code === 'name_taken')) throw error;
        }
        listing = new Listing(await adapter.listFolders());
        if (!listing.userLabel(MIRROR_PARENT)) {
          throw new ProviderError('provider', 'Mirror parent label missing after create');
        }
      }
      // The label this mirror created before, if it still exists: by its provider id first (kept
      // when the local row goes), then by the local row.
      let recorded: ProviderFolder | undefined =
        mirror.providerRef !== null ? listing.byId(mirror.providerRef) : undefined;
      if (!recorded && mirror.providerLabelId) {
        const [row] = await db
          .select({ providerId: labels.providerId, mailboxId: labels.mailboxId })
          .from(labels)
          .where(eq(labels.id, mirror.providerLabelId));
        if (row?.providerId && row.mailboxId === mailbox.id)
          recorded = listing.byId(row.providerId);
      }
      let target: string;
      if (recorded) {
        target = recorded.providerId;
        if (listing.fullName(target) !== desired) {
          if (!adapter.renameLabel) {
            await fail('not_supported');
            return null;
          }
          await adapter.renameLabel(target, desired);
          listing = new Listing(await adapter.listFolders());
        }
      } else {
        const existing = listing.userLabel(desired);
        if (existing && mirror.errorCode !== CREATE_STARTED) {
          // A label of that name the mirror did not create: never reused.
          await fail('name_taken');
          return null;
        }
        if (existing) {
          target = existing.providerId;
        } else {
          await setMirror(db, mirror, notify, { errorCode: CREATE_STARTED });
          try {
            target = (await adapter.createLabel(desired)).providerId;
            // Recorded at once: from here on the label is adopted by id, whatever happens.
            await setMirror(db, mirror, notify, { providerRef: target });
          } catch (error) {
            if (!(error instanceof ProviderError && error.code === 'name_taken')) throw error;
            // Absent a moment ago: our own create answered late (a retried request).
            listing = new Listing(await adapter.listFolders());
            const created = listing.userLabel(desired);
            if (!created) throw error;
            target = created.providerId;
          }
          listing = new Listing(await adapter.listFolders());
        }
      }
      const chain = listing.chain(target);
      if (chain.length === 0)
        throw new ProviderError('provider', 'Mirror label missing after create');
      const ref = { id: mailbox.id, organizationId: mailbox.organizationId };
      const stored = await write(db, mailbox.organizationId, notify, (tx) =>
        upsertFolders(tx, ref, chain, { actor: LABEL_MIRROR_ACTOR }),
      );
      const providerLabelId = stored.labelIds.get(target)!;
      await setMirror(
        db,
        mirror,
        notify,
        { status: 'active', errorCode: null, providerLabelId, providerRef: target },
        label.name,
      );
      return providerLabelId;
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      if (TRANSIENT.has(error.code)) throw error;
      // Credentials: sync marks the mailbox for reconnecting; the scheduler brings this back.
      if (CREDENTIAL.has(error.code)) return null;
      await fail(error.code);
      return null;
    }
  }

  /**
   * One batch through a triage run as the label's owner: `add` puts the mirror label on messages
   * carrying the app label, `unlabelled` takes it off messages that no longer carry it (an app
   * label removed while the mailbox took no writes), `all` takes it off everything (toggle off).
   * Returns whether another batch may remain.
   */
  async function batch(
    db: Database,
    mailbox: MailboxRow,
    label: LabelRow,
    providerLabelId: Id<'lbl'>,
    mode: 'add' | 'unlabelled' | 'all',
    notify: (organizationId: Id<'org'>, seq: string) => void,
  ): Promise<boolean> {
    const present = mode === 'add';
    const candidates = rowsOf<{ id: Id<'msg'> }>(
      await db.execute(
        present
          ? sql`select m.id from mail.message_labels ml
                  join mail.messages m on m.id = ml.message_id
                 where ml.label_id = ${label.id} and ml.mailbox_id = ${mailbox.id}
                   and m.mailbox_id = ${mailbox.id} and m.organization_id = ${mailbox.organizationId}
                   and m.deleted_at is null and not m.draft
                   and not exists (select 1 from mail.message_labels x
                     where x.message_id = ml.message_id and x.label_id = ${providerLabelId}
                       and x.provider_state <> 'pending_remove')
                 order by m.id limit ${MIRROR_BATCH}`
          : sql`select m.id from mail.message_labels ml
                  join mail.messages m on m.id = ml.message_id
                 where ml.label_id = ${providerLabelId} and ml.mailbox_id = ${mailbox.id}
                   and m.organization_id = ${mailbox.organizationId}
                   and m.deleted_at is null and ml.provider_state <> 'pending_remove'
                   and (${mode === 'all'} or not exists (select 1 from mail.message_labels a
                     where a.message_id = ml.message_id and a.label_id = ${label.id}))
                 order by m.id limit ${MIRROR_BATCH}`,
      ),
    );
    if (candidates.length === 0) return false;
    const staged = await write(db, mailbox.organizationId, notify, async (tx, changes) => {
      const now = new Date(deps.now());
      const run = new TriageRun(tx, {
        organizationId: mailbox.organizationId,
        userId: label.ownerId as Id<'usr'>,
        commandId: null,
        commandAt: now,
        dueAt: now,
        changes,
      });
      await run.lock({ messageIds: candidates.map((row) => row.id) });
      // Re-read under the locks: the toggle and the mirror may have changed since the select.
      const [current] = await tx
        .select({ syncToProvider: labels.syncToProvider })
        .from(labels)
        .where(eq(labels.id, label.id));
      if (!current || current.syncToProvider !== (mode !== 'all')) return 0;
      const target = run.mirrorTargets.get(providerLabelId);
      if (mode !== 'all' && !target?.active) return 0;
      if (!run.labels.has(providerLabelId)) return 0;
      let count = 0;
      for (const { id } of candidates) {
        const state = run.messages.get(id);
        if (!state) continue;
        if (present) {
          if (!state.memberships.has(label.id)) continue;
          if (!mayCarryAppLabel(label, run.mailboxes.get(state.row.mailboxId))) continue;
        } else if (mode === 'unlabelled' && state.memberships.has(label.id)) {
          continue;
        }
        const changed = await run.stage({
          type: 'label',
          messageId: id,
          labelId: providerLabelId,
          present,
        });
        if (changed) count += 1;
      }
      await run.finish();
      return count;
    });
    return candidates.length === MIRROR_BATCH && staged > 0;
  }

  const definition: JobDefinition = {
    maxAttempts: 20,
    async handle({ db, job, signal, notifyChanges }) {
      const mailboxId = mailboxIdOf(job.payload);
      const [mailbox] = await db.select().from(mailboxes).where(eq(mailboxes.id, mailboxId));
      if (!mailbox || !(ACTIVE as readonly string[]).includes(mailbox.status)) return;
      if (await otherRunning(db, LABEL_MIRROR_JOB, mailboxId, job.id)) {
        await ensureMailboxJob(db, LABEL_MIRROR_JOB, mailbox, {
          runAt: new Date(deps.now() + 1000),
          exceptJobId: job.id,
          besideRunning: true,
        });
        return;
      }
      const rows = await db
        .select({ mirror: labelMirrors, label: labels })
        .from(labelMirrors)
        .innerJoin(labels, eq(labels.id, labelMirrors.labelId))
        .where(
          organizationScope(mailbox.organizationId).where(
            labelMirrors,
            eq(labelMirrors.mailboxId, mailboxId),
          ),
        )
        .orderBy(asc(labelMirrors.labelId));
      let adapter: MailAdapter | null = null;
      let more = false;
      for (const { mirror, label } of rows) {
        signal.throwIfAborted();
        if (label.syncToProvider) {
          if (!mayCarryAppLabel(label, mailbox)) {
            if (mirror.status !== 'error') {
              await setMirror(db, mirror, notifyChanges, {
                status: 'error',
                errorCode: 'forbidden',
              });
            }
            continue;
          }
          let providerLabelId = mirror.status === 'active' ? mirror.providerLabelId : null;
          // An active mirror whose provider label row is gone (deleted in Gmail, or a rebuilt
          // database where the recorded id dangles) is ensured again like a pending one.
          if (providerLabelId && !(await providerLabelOf(db, mailbox.id, providerLabelId))) {
            providerLabelId = null;
          }
          if (mirror.status === 'pending' || (mirror.status === 'active' && !providerLabelId)) {
            adapter ??= await deps.engine.adapterFor(db, mailbox);
            providerLabelId = await ensureProviderLabel(
              db,
              mailbox,
              adapter,
              mirror,
              label,
              notifyChanges,
            );
          }
          if (providerLabelId) {
            more = (await batch(db, mailbox, label, providerLabelId, 'add', notifyChanges)) || more;
            more =
              (await batch(db, mailbox, label, providerLabelId, 'unlabelled', notifyChanges)) ||
              more;
          }
        } else if (mirror.providerLabelId) {
          // Off: take the mirror label off (removing is always allowed).
          more =
            (await batch(db, mailbox, label, mirror.providerLabelId, 'all', notifyChanges)) || more;
        }
      }
      if (more) await ensureMailboxJob(db, LABEL_MIRROR_JOB, mailbox, { exceptJobId: job.id });
    },
  };

  return {
    kind: LABEL_MIRROR_JOB,
    definition,
    async orphaned(db) {
      // Mirrors with work and no job: pending ones with the toggle on, and turned-off ones whose
      // label is still on messages.
      const result = await db.execute(sql`
        select distinct lm.mailbox_id as "mailboxId", lm.organization_id as "organizationId"
          from mail.label_mirrors lm
          join mail.labels l on l.id = lm.label_id
          join mail.mailboxes m on m.id = lm.mailbox_id
         where m.status in (${sql.join(
           ACTIVE.map((status) => sql`${status}`),
           sql`, `,
         )})
           and ((l.sync_to_provider and lm.status = 'pending'
                 and (m.capabilities ->> 'write') = 'true')
             or (not l.sync_to_provider and lm.provider_label_id is not null
                 and exists (select 1 from mail.message_labels ml
                   where ml.label_id = lm.provider_label_id
                     and ml.provider_state <> 'pending_remove')))
           and ${noLiveJob(LABEL_MIRROR_JOB, 'mailboxId', sql`lm.mailbox_id`)}`);
      return rowsOf<{ mailboxId: Id<'mbx'>; organizationId: Id<'org'> }>(result).map((row) => ({
        key: { field: 'mailboxId' as const, value: row.mailboxId },
        organizationId: row.organizationId,
      }));
    },
  };
}
