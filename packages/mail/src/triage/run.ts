// SPDX-License-Identifier: AGPL-3.0-only

// One triage transaction: resolve targets, lock messages, stage write intents through the
// outbox, change per-user thread state, record before/after effects (undo, revert, CAS), then
// recompute thread summaries and schedule the write-back and snooze-wake jobs. Used by the
// triage commands, undo and the snooze wake.
//
// App labels (user, filter and AI labels) are local: staging one writes the membership
// at once (`synced`, no write-back op, on every provider) with its provenance and the
// `app_label_assignments` row beside it, and records the same `label:<id>` effect, so undo
// restores it like any label.
//
// Privacy invariant: a user-owned app label is set only on mail in a mailbox that same user
// owns. Thread summaries (`threads.label_ids`, `thread_labels`, the feed) are shared by every
// reader of a mailbox, so this keeps a user's private labels out of anything another user can
// read; organization-owned app labels may go on any mailbox of the organization (read paths
// also hide another user's labels, src/labels/visibility.ts). The rule itself is
// `mayCarryAppLabel` (src/labels/carry.ts), shared with label mirrors.
//
// Label mirrors (src/mirrors/): an app label with an active mirror on the message's mailbox also
// stages the mirror's provider label (`AI/<name>` in Gmail) through the outbox, in the same run:
// the write-back job adds or removes it, both effects are recorded, and undo restores both. A
// provider label that belongs to a mirror which is not writing (turned off, or not yet active) is
// never added by any other path, so an undo after the toggle went off cannot write it back.
import { organizationScope, type ScopeOrganizationId } from '@cophrase/db';
import type { MailboxCapabilities } from '@cophrase/contracts';
import type { Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { RequestContext } from '@cophrase/server';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { accessibleMailboxes } from '../access.ts';
import type { ChangeBuffer } from '../change-buffer.ts';
import { mayCarryAppLabel } from '../labels/carry.ts';
import { loadMirrorTargets, type MirrorTarget } from '../mirrors/state.ts';
import type { MailboxRow, ThreadStateRow } from '../mappers.ts';
import {
  appLabelAssignments,
  labelMirrors,
  labels as labelsTable,
  mailboxes,
  messageLabels,
  messages,
  threads,
  triageEffects,
  type EffectAttribute,
} from '../schema.ts';
import { ensureMailboxJobTx, WRITEBACK_JOB } from '../sync/schedule.ts';
import { recomputeThreads } from '../threads.ts';
import { Outbox, type WriteIntent } from '../writeback/outbox.ts';
import { loadLabels, lockMessages, type LabelInfo, type MessageState } from '../writeback/state.ts';
import { ensureSnoozeWakeTx } from './snooze.ts';
import { lockThreadStates, writeThreadState, type ThreadStatePatch } from './thread-state.ts';

export type SkipReason =
  | 'no_write_access'
  | 'reconnect_required'
  | 'move_unsupported'
  | 'not_found'
  | 'superseded'
  | 'forbidden'
  | 'delegated_mailbox';

/** An app label the run refused to set (privacy invariant), so callers can tell it from a no-op. */
export interface RefusedLabel {
  messageId: Id<'msg'>;
  threadId: Id<'thr'> | null;
  labelId: Id<'lbl'>;
}

export interface Skipped {
  id: string;
  reason: SkipReason;
}

/** Stored before/after values (wrapped: jsonb columns are NOT NULL, values may be null). */
export interface EffectValue {
  v: boolean | string | null;
}

/** Which mailboxes a triage change may touch. */
export function mailboxGate(
  mailbox: Pick<MailboxRow, 'status' | 'capabilities'>,
  needs: { move: boolean; local?: boolean },
): SkipReason | null {
  if (mailbox.status === 'removing') return 'not_found';
  // Local-only changes (app labels) need no provider access.
  if (needs.local) return null;
  if (mailbox.status === 'reconnect_required') return 'reconnect_required';
  const capabilities: MailboxCapabilities = mailbox.capabilities;
  if (!capabilities.write) return 'no_write_access';
  if (needs.move && capabilities.move === false) return 'move_unsupported';
  return null;
}

/** Label providers (Gmail) vs folder providers (Graph, IMAP). */
export function modelOf(mailbox: Pick<MailboxRow, 'capabilities'>): 'labels' | 'folders' {
  return mailbox.capabilities.folders ? 'folders' : 'labels';
}

export interface TriageRunOptions {
  /** The request's (or the job's) workspace: every read and write of the run stays in it. */
  organizationId: ScopeOrganizationId;
  userId: Id<'usr'>;
  /** Null for system writes (snooze wakes): no effects are recorded. */
  commandId: Id<'cmd'> | null;
  /** The AI run of an internal command, for AI assignments' provenance. */
  runId?: Id<'run'> | null;
  undoGroupId?: Id<'udg'> | null;
  commandAt: Date;
  /** When the ops become due (commands: `commandAt` + the batching delay). */
  dueAt: Date;
  changes: ChangeBuffer;
}

/** An app label the run's user may set (their own, or their organization's). */
export interface AppLabelInfo {
  id: Id<'lbl'>;
  ownerType: 'user' | 'organization';
  ownerId: string;
}

/** Who set an app label (`message_labels.assigned_by`) and, for AI, how sure it was. */
export interface AppLabelProvenance {
  assignedBy: 'user' | 'rule' | 'ai';
  runId?: Id<'run'> | null;
  confidence?: number | null;
}

interface EffectEntry {
  threadId: Id<'thr'>;
  messageId: Id<'msg'> | null;
  mailboxId: Id<'mbx'>;
  attribute: EffectAttribute;
  before: EffectValue['v'];
  after: EffectValue['v'];
}

export class TriageRun {
  readonly tx: Transaction;
  readonly options: TriageRunOptions;
  messages = new Map<Id<'msg'>, MessageState>();
  labels = new Map<Id<'lbl'>, LabelInfo>();
  /** App labels the user may set (loaded by `lock`). */
  appLabels = new Map<Id<'lbl'>, AppLabelInfo>();
  /** Threads whose app-label memberships changed (recomputed in `finish`). */
  readonly #appThreads = new Set<Id<'thr'>>();
  mailboxes = new Map<Id<'mbx'>, MailboxRow>();
  /** Mirrors of the locked mailboxes by provider label (loaded by `lock`). */
  mirrorTargets = new Map<Id<'lbl'>, MirrorTarget>();
  /** Active mirrors this run could not write through (see `#stageMirror`). */
  readonly #gatedMirrors = new Set<MirrorTarget>();
  threadStates = new Map<string, ThreadStateRow>();
  #outbox: Outbox | null = null;
  readonly #effects = new Map<string, EffectEntry>();
  /** Threads with any change (the `affected` count). */
  readonly affected = new Set<Id<'thr'>>();
  /** App labels refused by the privacy invariant (reported as `forbidden`, never set). */
  readonly refused: RefusedLabel[] = [];
  readonly #wakeAt: Date[] = [];

  constructor(tx: Transaction, options: TriageRunOptions) {
    this.tx = tx;
    this.options = options;
  }

  /**
   * Locks the messages of `threadIds` (or `messageIds`), then their ops, then the user's thread
   * states (the lock order of repository.ts), and loads labels and mailboxes.
   */
  async lock(by: { threadIds?: Id<'thr'>[]; messageIds?: Id<'msg'>[] }): Promise<void> {
    this.messages = await lockMessages(
      this.tx,
      by.messageIds ? { messageIds: by.messageIds } : { threadIds: by.threadIds ?? [] },
    );
    const mailboxIds = [...new Set([...this.messages.values()].map((m) => m.row.mailboxId))];
    this.labels = await loadLabels(this.tx, mailboxIds);
    this.appLabels = await loadAppLabels(this.tx, this.options.organizationId, this.options.userId);
    const rows =
      mailboxIds.length === 0
        ? []
        : await this.tx
            .select()
            .from(mailboxes)
            .where(
              organizationScope(this.options.organizationId).where(
                mailboxes,
                inArray(mailboxes.id, mailboxIds),
              ),
            );
    for (const row of rows) this.mailboxes.set(row.id, row);
    this.mirrorTargets = new Map(
      (await loadMirrorTargets(this.tx, mailboxIds)).map((target) => [
        target.providerLabelId,
        target,
      ]),
    );
    this.#outbox = new Outbox(this.tx, {
      commandId: this.options.commandId,
      commandAt: this.options.commandAt,
      dueAt: this.options.dueAt,
      organizationId: this.options.organizationId,
      messages: this.messages,
      labels: this.labels,
    });
    await this.#outbox.load();
    const threadIds = [
      ...new Set(
        [...this.messages.values()].map((m) => m.row.threadId).filter((id) => id !== null),
      ),
    ];
    for (const id of by.threadIds ?? []) if (!threadIds.includes(id)) threadIds.push(id);
    // Threads before thread states, as the reconciler takes them (recompute, then onInboxEntry):
    // a sync batch adding new mail to one of these threads waits here instead of deadlocking.
    if (threadIds.length > 0) {
      await this.tx
        .select({ id: threads.id })
        .from(threads)
        .where(
          organizationScope(this.options.organizationId).where(
            threads,
            inArray(threads.id, threadIds),
          ),
        )
        .orderBy(threads.id)
        .for('update');
    }
    this.threadStates = await lockThreadStates(
      this.tx,
      { organizationId: this.options.organizationId, userId: this.options.userId },
      threadIds,
    );
  }

  /** The live messages of a thread, oldest first. */
  messagesOf(threadId: Id<'thr'>): MessageState[] {
    return [...this.messages.values()]
      .filter((state) => state.row.threadId === threadId)
      .sort(
        (a, b) =>
          a.row.internalDate.getTime() - b.row.internalDate.getTime() ||
          (a.row.id < b.row.id ? -1 : 1),
      );
  }

  get outbox(): Outbox {
    if (!this.#outbox) throw new Error('TriageRun.lock() was not called');
    return this.#outbox;
  }

  /** Mailboxes this run queued write-back ops for. */
  get mailboxesQueued(): Id<'mbx'>[] {
    return [...(this.#outbox?.mailboxesDue.keys() ?? [])];
  }

  /**
   * Stages one intent; records its effect when it changed something. App labels apply locally
   * with `provenance` (default: set by the user).
   */
  async stage(intent: WriteIntent, provenance?: AppLabelProvenance): Promise<boolean> {
    if (intent.type === 'label' && this.appLabels.has(intent.labelId)) {
      return this.#stageAppLabel(intent, provenance ?? { assignedBy: 'user' });
    }
    // A mirror's provider label is added only while that mirror writes (see the header).
    if (intent.type === 'label' && intent.present) {
      const target = this.mirrorTargets.get(intent.labelId);
      if (target && !target.active) return false;
    }
    return this.#stageProvider(intent);
  }

  async #stageProvider(intent: WriteIntent): Promise<boolean> {
    const change = await this.outbox.stage(intent);
    if (!change) return false;
    this.affected.add(change.threadId);
    this.#effect({
      threadId: change.threadId,
      messageId: change.messageId,
      mailboxId: change.mailboxId,
      attribute: change.attribute,
      before: change.before,
      after: change.after,
    });
    return true;
  }

  async #stageAppLabel(
    intent: Extract<WriteIntent, { type: 'label' }>,
    provenance: AppLabelProvenance,
  ): Promise<boolean> {
    const state = this.messages.get(intent.messageId);
    if (!state) throw new Error(`message ${intent.messageId} was not locked`);
    const before = state.memberships.has(intent.labelId);
    if (before === intent.present) return false;
    // A private label only on its owner's own mailbox (see the privacy invariant above).
    if (intent.present && !this.#mayCarry(intent.labelId, state.row.mailboxId)) {
      this.refused.push({
        messageId: state.row.id,
        threadId: state.row.threadId,
        labelId: intent.labelId,
      });
      return false;
    }
    const { tx, options } = this;
    const runId =
      provenance.assignedBy === 'ai' ? (provenance.runId ?? options.runId ?? null) : null;
    const confidence = provenance.assignedBy === 'ai' ? (provenance.confidence ?? null) : null;
    const where = organizationScope(options.organizationId).where(
      appLabelAssignments,
      eq(appLabelAssignments.labelId, intent.labelId),
      eq(appLabelAssignments.mailboxId, state.row.mailboxId),
      eq(appLabelAssignments.providerMessageId, state.row.providerMessageId),
    );
    if (intent.present) {
      const [row] = await tx
        .insert(messageLabels)
        .values({
          messageId: state.row.id,
          labelId: intent.labelId,
          mailboxId: state.row.mailboxId,
          providerState: 'synced',
          appliedByCommandId: options.commandId,
          assignedBy: provenance.assignedBy,
          runId,
          confidence,
        })
        .returning();
      state.memberships.set(intent.labelId, row!);
      await tx
        .insert(appLabelAssignments)
        .values(
          organizationScope(options.organizationId).values({
            labelId: intent.labelId,
            mailboxId: state.row.mailboxId,
            providerMessageId: state.row.providerMessageId,
            assignedBy: provenance.assignedBy,
            runId,
            confidence,
          }),
        )
        .onConflictDoUpdate({
          target: [
            appLabelAssignments.labelId,
            appLabelAssignments.mailboxId,
            appLabelAssignments.providerMessageId,
          ],
          set: { assignedBy: provenance.assignedBy, runId, confidence, updatedAt: sql`now()` },
        });
    } else {
      await tx
        .delete(messageLabels)
        .where(
          and(eq(messageLabels.messageId, state.row.id), eq(messageLabels.labelId, intent.labelId)),
        );
      state.memberships.delete(intent.labelId);
      await tx.delete(appLabelAssignments).where(where);
    }
    const threadId = state.row.threadId;
    if (threadId) {
      this.#appThreads.add(threadId);
      this.affected.add(threadId);
      this.#effect({
        threadId,
        messageId: state.row.id,
        mailboxId: state.row.mailboxId,
        attribute: `label:${intent.labelId}`,
        before,
        after: intent.present,
      });
    }
    await this.#stageMirror(state, intent.labelId, intent.present);
    return true;
  }

  /**
   * The provider side of an app-label change: the active mirror of `labelId` on the message's
   * mailbox, when the mailbox takes writes. Adds only where the label may be carried (already
   * checked for the app label; checked again here so no other path can widen it).
   */
  async #stageMirror(state: MessageState, labelId: Id<'lbl'>, present: boolean): Promise<void> {
    const mailboxId = state.row.mailboxId;
    let target: MirrorTarget | undefined;
    for (const candidate of this.mirrorTargets.values()) {
      if (candidate.appLabelId === labelId && candidate.mailboxId === mailboxId) {
        target = candidate;
        break;
      }
    }
    if (!target?.active || !this.labels.has(target.providerLabelId)) return;
    const mailbox = this.mailboxes.get(mailboxId);
    if (!mailbox || modelOf(mailbox) !== 'labels') return;
    if (mailboxGate(mailbox, { move: false }) !== null) {
      // No writes now (reconnect, read-only grant): the mirror goes back to `pending`, so the
      // mirror job brings the provider label in step once the mailbox takes writes again.
      this.#gatedMirrors.add(target);
      return;
    }
    if (present && !this.#mayCarry(labelId, mailboxId)) return;
    await this.#stageProvider({
      type: 'label',
      messageId: state.row.id,
      labelId: target.providerLabelId,
      present,
    });
  }

  /** Whether the mailbox may carry the app label (privacy invariant). */
  #mayCarry(labelId: Id<'lbl'>, mailboxId: Id<'mbx'>): boolean {
    return mayCarryAppLabel(this.appLabels.get(labelId), this.mailboxes.get(mailboxId));
  }

  #effect(entry: EffectEntry): void {
    const key = `${entry.threadId}\u0000${entry.messageId ?? ''}\u0000${entry.attribute}`;
    const existing = this.#effects.get(key);
    // Within one transaction: the first before and the last after.
    this.#effects.set(key, existing ? { ...existing, after: entry.after } : entry);
  }

  /** Changes the user's state of a thread; records `snooze`/`done` effects. */
  async setThreadState(
    thread: { id: Id<'thr'>; mailboxId: Id<'mbx'> },
    patch: ThreadStatePatch,
  ): Promise<void> {
    const current = this.threadStates.get(thread.id);
    const iso = (value: Date | null | undefined) => (value ? value.toISOString() : null);
    const row = await writeThreadState(
      this.tx,
      this.options.changes,
      {
        userId: this.options.userId,
        threadId: thread.id,
        mailboxId: thread.mailboxId,
        organizationId: this.options.organizationId,
      },
      current,
      patch,
    );
    if (!row || row === current) return;
    this.threadStates.set(thread.id, row);
    this.affected.add(thread.id);
    const fields: [EffectAttribute, 'snoozedUntil' | 'doneAt'][] = [
      ['snooze', 'snoozedUntil'],
      ['done', 'doneAt'],
    ];
    for (const [attribute, field] of fields) {
      if (!(field in patch)) continue;
      const before = iso(current?.[field]);
      const after = iso(row[field]);
      if (before === after) continue;
      this.#effect({
        threadId: thread.id,
        messageId: null,
        mailboxId: thread.mailboxId,
        attribute,
        before,
        after,
      });
    }
    if (row.snoozedUntil) this.#wakeAt.push(row.snoozedUntil);
  }

  /**
   * Writes effects, recomputes touched threads (their upserts go to `changes`), and makes sure
   * the write-back job of every touched mailbox and the snooze-wake job run in time.
   */
  async finish(): Promise<void> {
    const { tx, options } = this;
    if (options.commandId && this.#effects.size > 0) {
      const rows = [...this.#effects.values()].map((entry) => ({
        commandId: options.commandId!,
        undoGroupId: options.undoGroupId ?? null,
        organizationId: options.organizationId,
        userId: options.userId,
        mailboxId: entry.mailboxId,
        threadId: entry.threadId,
        messageId: entry.messageId,
        attribute: entry.attribute,
        before: { v: entry.before } satisfies EffectValue,
        after: { v: entry.after } satisfies EffectValue,
      }));
      for (let index = 0; index < rows.length; index += 500) {
        await tx
          .insert(triageEffects)
          .values(organizationScope(options.organizationId).rows(rows.slice(index, index + 500)));
      }
    }
    for (const target of this.#gatedMirrors) {
      await tx
        .update(labelMirrors)
        .set({ status: 'pending', updatedAt: sql`now()` })
        .where(
          organizationScope(options.organizationId).where(
            labelMirrors,
            eq(labelMirrors.labelId, target.appLabelId),
            eq(labelMirrors.mailboxId, target.mailboxId),
            eq(labelMirrors.status, 'active'),
          ),
        );
    }
    const touched = new Set<Id<'thr'>>([...(this.#outbox?.threads ?? []), ...this.#appThreads]);
    if (touched.size > 0) await recomputeThreads(tx, options.changes, touched);
    for (const [mailboxId, runAt] of this.#outbox?.mailboxesDue ?? []) {
      await ensureMailboxJobTx(
        tx,
        WRITEBACK_JOB,
        { id: mailboxId, organizationId: options.organizationId },
        // A running job may finish before it sees these ops: queue one beside it.
        { runAt, besideRunning: true },
      );
    }
    if (this.#wakeAt.length > 0) {
      const earliest = this.#wakeAt.reduce((a, b) => (a < b ? a : b));
      await ensureSnoozeWakeTx(tx, options.organizationId, earliest);
    }
  }
}

/** The organization's app labels the user may set: their own and the organization's. */
export async function loadAppLabels(
  tx: Transaction,
  organizationId: ScopeOrganizationId,
  userId: Id<'usr'>,
): Promise<Map<Id<'lbl'>, AppLabelInfo>> {
  const rows = await tx
    .select({ id: labelsTable.id, ownerType: labelsTable.ownerType, ownerId: labelsTable.ownerId })
    .from(labelsTable)
    .where(
      organizationScope(organizationId).where(
        labelsTable,
        eq(labelsTable.source, 'app'),
        or(
          and(eq(labelsTable.ownerType, 'user'), eq(labelsTable.ownerId, userId)),
          and(eq(labelsTable.ownerType, 'organization'), eq(labelsTable.ownerId, organizationId)),
        ),
      ),
    );
  return new Map(
    rows.map((row) => [
      row.id,
      { id: row.id, ownerType: row.ownerType as AppLabelInfo['ownerType'], ownerId: row.ownerId },
    ]),
  );
}

export interface ResolvedThread {
  id: Id<'thr'>;
  mailboxId: Id<'mbx'>;
}

/**
 * The caller's threads among `threadIds` that a change may touch; the others are skipped with
 * their reason (unknown or unreadable, removed, no write access, moves unsupported).
 */
export async function resolveThreads(
  ctx: Pick<RequestContext, 'userId' | 'organizationId'>,
  tx: Transaction,
  threadIds: readonly Id<'thr'>[],
  needs: { move: boolean; local?: boolean },
): Promise<{ threads: ResolvedThread[]; skipped: Skipped[] }> {
  const unique = [...new Set(threadIds)];
  const readable = new Set(
    (await accessibleMailboxes(ctx, tx, { right: 'draft' })).map((mailbox) => mailbox.id),
  );
  const rows = await tx
    .select({ id: threads.id, mailboxId: threads.mailboxId })
    .from(threads)
    .where(organizationScope(ctx.organizationId).where(threads, inArray(threads.id, unique)));
  const byId = new Map(rows.map((row) => [row.id, row]));
  return gate(tx, ctx.organizationId, unique, byId, readable, needs);
}

/** Like `resolveThreads` for message targets (read and star in the reader). */
export async function resolveMessages(
  ctx: Pick<RequestContext, 'userId' | 'organizationId'>,
  tx: Transaction,
  messageIds: readonly Id<'msg'>[],
): Promise<{ messages: { id: Id<'msg'>; mailboxId: Id<'mbx'> }[]; skipped: Skipped[] }> {
  const unique = [...new Set(messageIds)];
  const readable = new Set(
    (await accessibleMailboxes(ctx, tx, { right: 'draft' })).map((mailbox) => mailbox.id),
  );
  const rows = await tx
    .select({ id: messages.id, mailboxId: messages.mailboxId, threadId: messages.threadId })
    .from(messages)
    .where(organizationScope(ctx.organizationId).where(messages, inArray(messages.id, unique)));
  const byId = new Map(rows.filter((row) => row.threadId !== null).map((row) => [row.id, row]));
  const result = await gate(tx, ctx.organizationId, unique, byId, readable, { move: false });
  return { messages: result.threads, skipped: result.skipped };
}

async function gate<T extends string>(
  tx: Transaction,
  organizationId: ScopeOrganizationId,
  ids: readonly T[],
  byId: Map<T, { id: T; mailboxId: Id<'mbx'> }>,
  readable: Set<Id<'mbx'>>,
  needs: { move: boolean; local?: boolean },
): Promise<{ threads: { id: T; mailboxId: Id<'mbx'> }[]; skipped: Skipped[] }> {
  const mailboxIds = [...new Set([...byId.values()].map((row) => row.mailboxId))];
  const rows =
    mailboxIds.length === 0
      ? []
      : await tx
          .select()
          .from(mailboxes)
          .where(
            organizationScope(organizationId).where(mailboxes, inArray(mailboxes.id, mailboxIds)),
          );
  const mailboxById = new Map(rows.map((row) => [row.id, row]));
  const kept: { id: T; mailboxId: Id<'mbx'> }[] = [];
  const skipped: Skipped[] = [];
  for (const id of ids) {
    const row = byId.get(id);
    const mailbox = row ? mailboxById.get(row.mailboxId) : undefined;
    if (!row || !mailbox || !readable.has(mailbox.id)) {
      skipped.push({ id, reason: 'not_found' });
      continue;
    }
    const reason = mailboxGate(mailbox, needs);
    if (reason) skipped.push({ id, reason });
    else kept.push(row);
  }
  return { threads: kept, skipped };
}
