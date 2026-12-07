// SPDX-License-Identifier: AGPL-3.0-only

// The write-back outbox (`mail.writeback_ops`): how a local triage change becomes a pending
// attribute plus a queued op, and how ops cancel, coalesce, complete and revert.
//
// INVARIANT (checked by the write-back tests after every step): an attribute of a message is
// pending iff a queued or in-flight write op (any kind but `settle`) targets it. "Pending" is
// `unread_provider_state`/`starred_provider_state = 'pending'` for flags and a membership in
// `pending_add`/`pending_remove` for labels and folders. Every function here keeps it inside the
// caller's transaction:
//
// - Per (message, attribute) there is at most one queued op and at most one in-flight op, and a
//   queued op is always the later intent. A new intent coalesces into the queued op (last intent
//   wins) instead of adding a second one.
// - The provider's value an op starts from (its *base*) is implied by the op: `!value` for a
//   flag, absent for an add and present for a remove, `from_label_id` for a move. A queued op's
//   base is also what the provider will hold once any in-flight op on the attribute lands (the
//   queued op was created from the in-flight op's target). So an intent equal to the queued op's
//   base cancels it: the op is deleted, and with no in-flight op left the attribute is `synced`
//   again and a `settle` op re-reads the provider (changes it made meanwhile were ignored).
//   This is how an undo inside the due window never reaches the provider.
// - In-flight ops are never cancelled (the provider may already have applied them); a new
//   intent is queued behind them.
//
// Lock order (see repository.ts): messages (lockMessages, id order) → their ops (this module) →
// threads → thread states → the per-mailbox `seq` advisory lock (allocateSeq) → labels → the
// change log. Callers lock threads and thread states before staging (TriageRun.lock, the job's
// completion), so the advisory lock is always last but for label counts and the change log.
// The job's claim touches ops only, so it never waits for a message lock while holding an op lock.
import { organizationScope, trustedScope } from '@cophrase/db';
import type { Transaction, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import {
  messageLabels,
  messages,
  writebackOps,
  type WritebackAttribute,
  type WritebackKind,
} from '../schema.ts';
import type { LabelInfo, MessageState } from './state.ts';

export type OpRow = typeof writebackOps.$inferSelect;
export type FlagAttribute = 'unread' | 'starred';

/** One wanted change of one message's attribute. */
export type WriteIntent =
  | { type: 'flag'; messageId: Id<'msg'>; attribute: FlagAttribute; value: boolean }
  /** A label membership (label providers). `trash` labels use `trash`/`untrash` ops. */
  | { type: 'label'; messageId: Id<'msg'>; labelId: Id<'lbl'>; present: boolean }
  /** A folder move (folder providers): from the message's current folder to another. */
  | { type: 'folder'; messageId: Id<'msg'>; from: Id<'lbl'>; to: Id<'lbl'> };

/** A staged change: the before and after values recorded as a triage effect. */
export interface StagedChange {
  messageId: Id<'msg'>;
  threadId: Id<'thr'>;
  mailboxId: Id<'mbx'>;
  attribute: WritebackAttribute;
  before: boolean | string;
  after: boolean | string;
}

export function attributeOf(intent: WriteIntent): WritebackAttribute {
  if (intent.type === 'flag') return intent.attribute;
  if (intent.type === 'folder') return 'folder';
  return `label:${intent.labelId}`;
}

const isWrite = (op: Pick<OpRow, 'kind'>) => op.kind !== 'settle';

/** The provider value an op starts from (see the invariant above). */
export function baseOf(op: OpRow): boolean | string {
  switch (op.kind) {
    case 'set_flag':
      return !op.value;
    case 'add_label':
    case 'trash':
      return false;
    case 'remove_label':
    case 'untrash':
      return true;
    case 'move':
      return op.fromLabelId!;
    case 'settle':
      throw new Error('settle ops have no base');
  }
}

/** The value an op writes. */
export function targetOf(op: OpRow): boolean | string {
  switch (op.kind) {
    case 'set_flag':
      return op.value!;
    case 'add_label':
    case 'trash':
      return true;
    case 'remove_label':
    case 'untrash':
      return false;
    case 'move':
      return op.labelId!;
    case 'settle':
      throw new Error('settle ops have no target');
  }
}

const key = (messageId: string, attribute: string) => `${messageId}\u0000${attribute}`;

export interface OutboxContext {
  /** Null for system-originated writes (snooze wakes). */
  commandId: Id<'cmd'> | null;
  /** When the user acted (the stale compare-and-set rule counts from here). */
  commandAt: Date;
  /** When new ops become due (commands: 2 s later, so an undo can cancel them). */
  dueAt: Date;
  organizationId: ScopeOrganizationId;
  /** Locked by the caller (lockMessages). */
  messages: Map<Id<'msg'>, MessageState>;
  labels: ReadonlyMap<Id<'lbl'>, LabelInfo>;
}

/**
 * Stages intents inside one transaction. Construct with the locked messages, call `load()`
 * once, then `stage()` per intent. `mailboxesDue` tells the caller which write-back jobs to
 * schedule (and when).
 */
export class Outbox {
  readonly #tx: Transaction;
  readonly #ctx: OutboxContext;
  /** Write ops per (message, attribute), seq order, locked. */
  readonly #ops = new Map<string, OpRow[]>();
  readonly #nextSeq = new Map<Id<'mbx'>, number>();
  readonly #settled = new Set<string>();
  /** Mailbox → earliest due time of an op staged here. */
  readonly mailboxesDue = new Map<Id<'mbx'>, Date>();
  /** Threads whose messages changed (recompute them). */
  readonly threads = new Set<Id<'thr'>>();

  constructor(tx: Transaction, ctx: OutboxContext) {
    this.#tx = tx;
    this.#ctx = ctx;
  }

  /** Locks the write ops of the context's messages (after the messages, per the lock order). */
  async load(): Promise<void> {
    const ids = [...this.#ctx.messages.keys()];
    if (ids.length === 0) return;
    const rows = await this.#tx
      .select()
      .from(writebackOps)
      .where(
        organizationScope(this.#ctx.organizationId).where(
          writebackOps,
          inArray(writebackOps.messageId, ids),
          ne(writebackOps.kind, 'settle'),
        ),
      )
      .orderBy(asc(writebackOps.seq))
      .for('update');
    for (const row of rows) {
      const list = this.#ops.get(key(row.messageId, row.attribute)) ?? [];
      list.push(row);
      this.#ops.set(key(row.messageId, row.attribute), list);
    }
  }

  #state(messageId: Id<'msg'>): MessageState {
    const state = this.#ctx.messages.get(messageId);
    if (!state) throw new Error(`message ${messageId} was not locked`);
    return state;
  }

  /** The local (effective) value of an intent's attribute right now. */
  current(intent: WriteIntent): boolean | string {
    const state = this.#state(intent.messageId);
    if (intent.type === 'flag') return state.row[intent.attribute];
    if (intent.type === 'label') {
      const row = state.memberships.get(intent.labelId);
      return row !== undefined && row.providerState !== 'pending_remove';
    }
    return intent.from;
  }

  /**
   * Applies one intent locally and queues (or coalesces) its op. Returns the change for the
   * triage effect, or null when the attribute already had that value.
   */
  async stage(intent: WriteIntent): Promise<StagedChange | null> {
    const state = this.#state(intent.messageId);
    const attribute = attributeOf(intent);
    const before = this.current(intent);
    const after =
      intent.type === 'flag' ? intent.value : intent.type === 'label' ? intent.present : intent.to;
    if (before === after) return null;
    if (intent.type === 'folder' && !isFolderMember(state, intent.from)) return null;
    const ops = this.#ops.get(key(intent.messageId, attribute)) ?? [];
    const queued = ops.find((op) => op.state === 'queued');
    const inFlight = ops.some((op) => op.state === 'in_flight');

    if (queued && baseOf(queued) === after) {
      // Back to what the provider has (or will have once the in-flight op lands): cancel.
      await this.#tx
        .delete(writebackOps)
        .where(
          organizationScope(this.#ctx.organizationId).where(
            writebackOps,
            eq(writebackOps.id, queued.id),
          ),
        );
      this.#ops.set(
        key(intent.messageId, attribute),
        ops.filter((op) => op.id !== queued.id),
      );
      await this.#represent(intent, inFlight ? 'pending' : 'synced', queued);
      if (!inFlight) await this.settle(state, attribute);
    } else if (queued && intent.type === 'folder') {
      // Last intent wins: the queued move now goes to the new folder from its own base.
      const [updated] = await this.#tx
        .update(writebackOps)
        .set({
          labelId: intent.to,
          commandId: this.#ctx.commandId,
          commandAt: this.#ctx.commandAt,
          dueAt: this.#ctx.dueAt,
          updatedAt: sql`now()`,
        })
        .where(
          organizationScope(this.#ctx.organizationId).where(
            writebackOps,
            eq(writebackOps.id, queued.id),
          ),
        )
        .returning();
      this.#ops.set(
        key(intent.messageId, attribute),
        ops.map((op) => (op.id === queued.id ? updated! : op)),
      );
      await this.#represent(intent, 'pending', queued);
      this.#due(state.row.mailboxId);
    } else if (queued) {
      // A binary attribute's queued op already targets `after` (local = its target): only the
      // owning command changes. Unreachable while local values mirror the queue; kept total.
      await this.#tx
        .update(writebackOps)
        .set({ commandId: this.#ctx.commandId, commandAt: this.#ctx.commandAt })
        .where(
          organizationScope(this.#ctx.organizationId).where(
            writebackOps,
            eq(writebackOps.id, queued.id),
          ),
        );
      await this.#represent(intent, 'pending', null);
    } else {
      const op = await this.#insertOp(state, intent);
      this.#ops.set(key(intent.messageId, attribute), [...ops, op]);
      await this.#represent(intent, 'pending', null);
      this.#due(state.row.mailboxId);
    }
    if (state.row.threadId) this.threads.add(state.row.threadId);
    return {
      messageId: intent.messageId,
      threadId: state.row.threadId!,
      mailboxId: state.row.mailboxId,
      attribute,
      before,
      after,
    };
  }

  #due(mailboxId: Id<'mbx'>): void {
    const current = this.mailboxesDue.get(mailboxId);
    if (!current || current > this.#ctx.dueAt) this.mailboxesDue.set(mailboxId, this.#ctx.dueAt);
  }

  /**
   * Writes the local value of an intent with its write-back state. `pending`: an op targets it;
   * `synced`: the provider holds the value (a cancelled op). `cancelled` is the queued op that
   * was dropped or replaced, whose memberships are undone.
   */
  async #represent(
    intent: WriteIntent,
    mode: 'pending' | 'synced',
    cancelled: OpRow | null,
  ): Promise<void> {
    const state = this.#state(intent.messageId);
    const commandId = mode === 'pending' ? this.#ctx.commandId : null;
    if (intent.type === 'flag') {
      await setFlag(this.#tx, state, intent.attribute, intent.value, mode, commandId);
      return;
    }
    if (intent.type === 'label') {
      const wanted = intent.present
        ? mode === 'pending'
          ? 'pending_add'
          : 'synced'
        : mode === 'pending'
          ? 'pending_remove'
          : null;
      await setMembership(this.#tx, state, intent.labelId, wanted, commandId);
      return;
    }
    // Folder. `cancelled` is the queued move this intent cancels (back to its base) or
    // replaces (a new destination from the same base).
    if (cancelled?.kind === 'move') {
      // Its destination was only ever local (`pending_add`).
      if (cancelled.labelId !== intent.to) {
        await setMembership(this.#tx, state, cancelled.labelId!, null, null);
      }
      if (baseOf(cancelled) === intent.to) {
        // Back at the base folder: `synced`, or still `pending_add` behind an in-flight move.
        await setMembership(
          this.#tx,
          state,
          intent.to,
          mode === 'synced' ? 'synced' : 'pending_add',
          commandId,
        );
      } else if (!isFolderMember(state, intent.to)) {
        await setMembership(this.#tx, state, intent.to, 'pending_add', commandId);
      }
      return;
    }
    await setMembership(this.#tx, state, intent.from, 'pending_remove', commandId);
    if (!isFolderMember(state, intent.to)) {
      await setMembership(this.#tx, state, intent.to, 'pending_add', commandId);
    }
  }

  async #seq(mailboxId: Id<'mbx'>): Promise<number> {
    let next = this.#nextSeq.get(mailboxId);
    if (next === undefined)
      next = await allocateSeq(this.#tx, {
        id: mailboxId,
        organizationId: this.#ctx.organizationId,
      });
    this.#nextSeq.set(mailboxId, next + 1);
    return next;
  }

  async #insertOp(state: MessageState, intent: WriteIntent): Promise<OpRow> {
    const mailboxId = state.row.mailboxId;
    const base = {
      organizationId: this.#ctx.organizationId,
      mailboxId,
      seq: await this.#seq(mailboxId),
      commandId: this.#ctx.commandId,
      commandAt: this.#ctx.commandAt,
      messageId: intent.messageId,
      attribute: attributeOf(intent),
      dueAt: this.#ctx.dueAt,
    };
    let kind: WritebackKind;
    let extra: Partial<typeof writebackOps.$inferInsert> = {};
    if (intent.type === 'flag') {
      kind = 'set_flag';
      extra = { value: intent.value, ...pinOf(state, this.#ctx.labels, null) };
    } else if (intent.type === 'label') {
      const label = this.#ctx.labels.get(intent.labelId);
      const trash = label?.systemId === 'trash';
      kind = trash
        ? intent.present
          ? 'trash'
          : 'untrash'
        : intent.present
          ? 'add_label'
          : 'remove_label';
      extra = { labelId: intent.labelId };
    } else {
      kind = 'move';
      extra = {
        labelId: intent.to,
        fromLabelId: intent.from,
        ...pinOf(state, this.#ctx.labels, intent.from),
      };
    }
    const [row] = await this.#tx
      .insert(writebackOps)
      .values(organizationScope(this.#ctx.organizationId).values({ ...base, kind, ...extra }))
      .returning();
    return row!;
  }

  /** Queues a `settle` for the message (once per message and attribute per transaction). */
  async settle(state: MessageState, attribute: WritebackAttribute): Promise<void> {
    const marker = key(state.row.id, attribute);
    if (this.#settled.has(marker)) return;
    this.#settled.add(marker);
    await insertSettle(
      this.#tx,
      state,
      attribute,
      this.#ctx.organizationId,
      await this.#seq(state.row.mailboxId),
      this.#ctx.dueAt,
    );
    this.#due(state.row.mailboxId);
  }
}

/** Is the message (effectively) in this folder? */
function isFolderMember(state: MessageState, labelId: Id<'lbl'>): boolean {
  const row = state.memberships.get(labelId);
  return row !== undefined && row.providerState !== 'pending_remove';
}

/**
 * IMAP pin: where the message sits (UIDVALIDITY, UID, Message-ID) when the op is queued. For a
 * move, the source folder; for flags, any folder holding it with a known UID (Inbox first).
 */
function pinOf(
  state: MessageState,
  labels: ReadonlyMap<Id<'lbl'>, LabelInfo>,
  from: Id<'lbl'> | null,
): Partial<typeof writebackOps.$inferInsert> {
  const candidates = from
    ? [state.memberships.get(from)].filter((row) => row !== undefined)
    : [...state.memberships.values()]
        .filter((row) => row.providerState !== 'pending_add' && row.uid !== null)
        // Where the message really is first: a synced membership over one a queued move is
        // taking it out of (its UID stops being valid once the move lands); then the Inbox.
        .sort(
          (a, b) =>
            Number(b.providerState === 'synced') - Number(a.providerState === 'synced') ||
            Number(labels.get(b.labelId)?.systemId === 'inbox') -
              Number(labels.get(a.labelId)?.systemId === 'inbox'),
        );
  const membership = candidates[0];
  if (!membership || membership.uid === null) return {};
  return {
    // A flag op's pinned folder rides in `from_label_id` (a move's is its source anyway).
    fromLabelId: membership.labelId,
    pinUidvalidity: labels.get(membership.labelId)?.uidvalidity ?? null,
    pinUid: membership.uid,
    pinRfcMessageId: state.row.rfcMessageId,
  };
}

/**
 * The next `seq` for a mailbox's outbox. The advisory lock serializes allocation per mailbox
 * (taken after message, op, thread and thread-state locks, per the lock order); `max + 1` stays above every live
 * op, and order only matters among live ops.
 */
export async function allocateSeq(
  tx: Transaction,
  mailbox: { id: Id<'mbx'>; organizationId: ScopeOrganizationId },
): Promise<number> {
  const mailboxId = mailbox.id;
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`mail.writeback.seq:${mailboxId}`}, 0))`,
  );
  const [row] = await tx
    .select({ max: sql<string | null>`max(${writebackOps.seq})` })
    .from(writebackOps)
    .where(
      organizationScope(mailbox.organizationId).where(
        writebackOps,
        eq(writebackOps.mailboxId, mailboxId),
      ),
    );
  return Number(row?.max ?? 0) + 1;
}

/** A `settle` op: re-read the message's provider state once the attribute is synced. */
export async function insertSettle(
  tx: Transaction,
  state: MessageState,
  attribute: WritebackAttribute,
  organizationId: ScopeOrganizationId,
  seq: number,
  dueAt: Date,
): Promise<void> {
  // One queued settle per message is enough: it re-reads every attribute.
  const [existing] = await tx
    .select({ id: writebackOps.id })
    .from(writebackOps)
    .where(
      organizationScope(organizationId).where(
        writebackOps,
        eq(writebackOps.messageId, state.row.id),
        eq(writebackOps.kind, 'settle'),
        eq(writebackOps.state, 'queued'),
      ),
    )
    .limit(1);
  if (existing) return;
  await tx.insert(writebackOps).values(
    organizationScope(organizationId).values({
      mailboxId: state.row.mailboxId,
      seq,
      commandId: null,
      commandAt: dueAt,
      messageId: state.row.id,
      kind: 'settle',
      attribute,
      dueAt,
    }),
  );
}

/** Sets a flag's local value and write-back state (`failed` after a revert). */
export async function setFlag(
  tx: Transaction,
  state: MessageState,
  attribute: FlagAttribute,
  value: boolean,
  mode: 'pending' | 'synced' | 'failed',
  commandId: Id<'cmd'> | null,
): Promise<void> {
  const columns =
    attribute === 'unread'
      ? { unread: value, unreadProviderState: mode, unreadAppliedByCommandId: commandId }
      : { starred: value, starredProviderState: mode, starredAppliedByCommandId: commandId };
  const [row] = await tx
    .update(messages)
    .set({ ...columns, revision: sql`${messages.revision} + 1`, updatedAt: sql`now()` })
    // The message's state was read in the run's workspace (`MessageState`).
    .where(
      organizationScope(trustedScope(state.row.organizationId)).where(
        messages,
        eq(messages.id, state.row.id),
      ),
    )
    .returning();
  state.row = row!;
}

/**
 * Sets one membership: a state, or null to remove it. Keeps the in-memory state in step.
 * The UID is kept (a synced folder membership keeps its place).
 */
export async function setMembership(
  tx: Transaction,
  state: MessageState,
  labelId: Id<'lbl'>,
  providerState: 'synced' | 'pending_add' | 'pending_remove' | null,
  commandId: Id<'cmd'> | null,
): Promise<void> {
  const current = state.memberships.get(labelId);
  if (providerState === null) {
    if (!current) return;
    await tx
      .delete(messageLabels)
      .where(and(eq(messageLabels.messageId, state.row.id), eq(messageLabels.labelId, labelId)));
    state.memberships.delete(labelId);
    return;
  }
  const appliedByCommandId = providerState === 'synced' ? null : commandId;
  if (current) {
    if (
      current.providerState === providerState &&
      current.appliedByCommandId === appliedByCommandId
    )
      return;
    const [row] = await tx
      .update(messageLabels)
      .set({ providerState, appliedByCommandId, updatedAt: sql`now()` })
      .where(and(eq(messageLabels.messageId, state.row.id), eq(messageLabels.labelId, labelId)))
      .returning();
    state.memberships.set(labelId, row!);
    return;
  }
  const [row] = await tx
    .insert(messageLabels)
    .values({
      messageId: state.row.id,
      labelId,
      mailboxId: state.row.mailboxId,
      providerState,
      appliedByCommandId,
      assignedBy: 'user',
    })
    .returning();
  state.memberships.set(labelId, row!);
}

export { isWrite };
