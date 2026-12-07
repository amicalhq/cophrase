// SPDX-License-Identifier: AGPL-3.0-only

// Triage commands. Each sets state (never
// toggles) in one transaction: the change is local at once, the touched attributes are pending,
// thread summaries are recomputed (their upserts carry the command id, and the response carries
// the feed `seq` that confirms them), before-states are stored for undo, and write-back ops are
// queued, due after a short delay so an undo in that window never reaches the provider.
// Mailboxes the change cannot touch are skipped with a reason, never rejected. Archive, Done
// and snooze on a folder mailbox without an Archive folder are skipped too, and the user gets a
// `write_failed` notice (code `no_archive_folder`, at most one per mailbox a day) saying what to
// fix: a skip changes nothing locally, and the notice reaches every client, including one
// replaying its queue later.
import {
  ArchiveThreadsPayload,
  MAIL_COMMANDS,
  NO_ARCHIVE_FOLDER_CODE,
  MoveThreadsPayload,
  SetReadPayload,
  SetStarredPayload,
  SetThreadLabelsPayload,
  SnoozeThreadsPayload,
  TrashThreadsPayload,
  UndoPayload,
  type TriageResult,
} from '@cophrase/contracts';
import type { Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { ServerError, defineCommand, type CommandContext } from '@cophrase/server';
import { asc, eq, gte, inArray, sql } from 'drizzle-orm';
import { ChangeBuffer } from '../change-buffer.ts';
import { commands, notifications, organizationScope } from '@cophrase/db';
import { labels, triageEffects } from '../schema.ts';
import { platformNotifier, type WritebackNotifier } from '../writeback/notify.ts';
import { effectivelyIn } from '../writeback/state.ts';
import { delegatedMailboxIds } from '../access-hooks.ts';
import {
  movable,
  planAppLabels,
  planArchive,
  planFlag,
  planLabels,
  planMove,
  planTrash,
  type Plan,
} from './plan.ts';
import {
  loadAppLabels,
  mailboxGate,
  resolveMessages,
  resolveThreads,
  TriageRun,
  type EffectValue,
  type ResolvedThread,
  type Skipped,
} from './run.ts';

export interface TriageCommandOptions {
  /** Ops are due this long after the command (batching, and the undo window). Default 2 s. */
  dueDelayMs?: number;
  now?: () => number;
  /** Write-back ops were queued for these mailboxes (the user acted: sync makes room). */
  onWritesQueued?: (mailboxIds: Id<'mbx'>[]) => void;
  /** Writes the no-Archive-folder notice. Default: a `notification` row. */
  notifier?: WritebackNotifier;
}

/** Whether the user already had a no-Archive-folder notice for this mailbox recently. */
async function noticedRecently(setup: Setup, mailboxId: Id<'mbx'>): Promise<boolean> {
  const [row] = await setup.tx
    .select({ id: notifications.id })
    .from(notifications)
    .where(
      organizationScope(setup.ctx.organizationId).where(
        notifications,
        eq(notifications.userId, setup.ctx.userId),
        // The database's clock, as `created_at` is: one notice a day per mailbox.
        gte(notifications.createdAt, sql`now() - interval '1 day'`),
        sql`${notifications.data}->>'kind' = 'write_failed'`,
        sql`${notifications.data}->>'code' = ${NO_ARCHIVE_FOLDER_CODE}`,
        sql`${notifications.data}->>'mailboxId' = ${mailboxId}`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

interface Setup {
  ctx: CommandContext;
  tx: Transaction;
  run: TriageRun;
  changes: ChangeBuffer;
  now: Date;
  options: TriageCommandOptions;
  /** Threads skipped per mailbox because it has no Archive folder. */
  missingArchive: Map<Id<'mbx'>, number>;
}

function begin(
  ctx: CommandContext,
  tx: Transaction,
  options: TriageCommandOptions,
  undoGroupId: Id<'udg'> | undefined,
): Setup {
  const now = new Date((options.now ?? Date.now)());
  const changes = new ChangeBuffer(ctx.organizationId, ctx.actor);
  const run = new TriageRun(tx, {
    organizationId: ctx.organizationId,
    userId: ctx.userId,
    commandId: ctx.commandId,
    undoGroupId: undoGroupId ?? null,
    commandAt: now,
    dueAt: new Date(now.getTime() + (options.dueDelayMs ?? 2000)),
    changes,
  });
  return { ctx, tx, run, changes, now, options, missingArchive: new Map() };
}

async function end(setup: Setup, skipped: Skipped[]): Promise<TriageResult> {
  await setup.run.finish();
  const notifier = setup.options.notifier ?? platformNotifier;
  for (const [mailboxId, count] of setup.missingArchive) {
    if (await noticedRecently(setup, mailboxId)) continue;
    await notifier(setup.tx, {
      organizationId: setup.ctx.organizationId,
      userId: setup.ctx.userId,
      data: {
        kind: 'write_failed',
        commandId: setup.ctx.commandId,
        mailboxId,
        count,
        code: NO_ARCHIVE_FOLDER_CODE,
      },
    });
  }
  const queued = setup.run.mailboxesQueued;
  if (queued.length > 0) setup.options.onWritesQueued?.(queued);
  // The server appends these with the command id; the response's `seq` confirms them.
  setup.changes.drainTo(setup.ctx.recordChange);
  // A private app label refused on a mailbox its owner does not own (not "already set").
  const seen = new Set(skipped.map((entry) => entry.id));
  for (const refused of setup.run.refused) {
    const id = refused.threadId ?? refused.messageId;
    if (seen.has(id)) continue;
    seen.add(id);
    skipped.push({ id, reason: 'forbidden' });
  }
  return { affected: setup.run.affected.size, skipped };
}

/**
 * Runs a per-thread plan over resolved threads. `thread` may also change thread state; a plan's
 * `skip` reports the thread instead of changing it.
 */
async function perThread(
  setup: Setup,
  threadIds: readonly Id<'thr'>[],
  needs: { move: boolean; local?: boolean },
  plan: (thread: ResolvedThread) => Plan,
  thread?: (thread: ResolvedThread) => Promise<void>,
  /**
   * On a delegated mailbox: `refuse` skips the thread (`delegated_mailbox`); `personal` keeps
   * only the caller's own thread state, with no provider change.
   */
  delegated?: 'refuse' | 'personal',
): Promise<Skipped[]> {
  const { threads, skipped } = await resolveThreads(setup.ctx, setup.tx, threadIds, needs);
  const delegatedIds = delegated
    ? await delegatedMailboxIds(setup.tx, setup.ctx.organizationId, [
        ...new Set(threads.map((entry) => entry.mailboxId)),
      ])
    : new Set<Id<'mbx'>>();
  await setup.run.lock({ threadIds: threads.map((entry) => entry.id) });
  for (const entry of threads) {
    const mailbox = setup.run.mailboxes.get(entry.mailboxId);
    if (!mailbox) {
      skipped.push({ id: entry.id, reason: 'not_found' });
      continue;
    }
    if (delegatedIds.has(entry.mailboxId)) {
      if (delegated === 'refuse') {
        skipped.push({ id: entry.id, reason: 'delegated_mailbox' });
        continue;
      }
      if (thread) await thread(entry);
      continue;
    }
    const result = plan(entry);
    if (result.skip) {
      skipped.push({ id: entry.id, reason: result.skip });
      if (result.missing === 'archive') {
        setup.missingArchive.set(
          entry.mailboxId,
          (setup.missingArchive.get(entry.mailboxId) ?? 0) + 1,
        );
      }
      continue;
    }
    for (const intent of result.intents) await setup.run.stage(intent);
    if (thread) await thread(entry);
  }
  return skipped;
}

function triageCommand<S extends Parameters<typeof defineCommand>[0]['payload']>(
  type: string,
  payload: S,
  handle: (setup: Setup, payload: never) => Promise<TriageResult>,
  options: TriageCommandOptions,
) {
  return defineCommand({
    type,
    payload,
    // Archive, trash, move, labels, read and starred state, snooze, and their undo.
    apiScope: 'triage',
    handle: (ctx, value, tx) =>
      handle(
        begin(ctx, tx, options, (value as { undoGroupId?: Id<'udg'> }).undoGroupId),
        value as never,
      ),
  });
}

export function triageCommands(options: TriageCommandOptions = {}) {
  const archive = triageCommand(
    MAIL_COMMANDS.archive,
    ArchiveThreadsPayload,
    async (setup, payload: ArchiveThreadsPayload) => {
      if (payload.done && !payload.archived) {
        throw new ServerError('bad_request', '`done` requires `archived: true`');
      }
      const skipped = await perThread(
        setup,
        payload.threadIds,
        { move: true },
        (thread) =>
          planArchive(
            setup.run,
            thread.id,
            setup.run.mailboxes.get(thread.mailboxId)!,
            payload.archived,
          ),
        (thread) =>
          setup.run.setThreadState(
            thread,
            payload.archived
              ? payload.done
                ? { doneAt: setup.now, snoozedUntil: null }
                : {}
              : // Back in the Inbox: no longer done or snoozed.
                { doneAt: null, snoozedUntil: null },
          ),
        'refuse',
      );
      return end(setup, skipped);
    },
    options,
  );

  const trash = triageCommand(
    MAIL_COMMANDS.trash,
    TrashThreadsPayload,
    async (setup, payload: { threadIds: Id<'thr'>[]; trashed: boolean }) => {
      const skipped = await perThread(
        setup,
        payload.threadIds,
        { move: true },
        (thread) =>
          planTrash(
            setup.run,
            thread.id,
            setup.run.mailboxes.get(thread.mailboxId)!,
            payload.trashed,
          ),
        (thread) => setup.run.setThreadState(thread, { snoozedUntil: null }),
      );
      return end(setup, skipped);
    },
    options,
  );

  const move = triageCommand(
    MAIL_COMMANDS.move,
    MoveThreadsPayload,
    async (setup, payload: { threadIds: Id<'thr'>[]; labelId: Id<'lbl'> }) => {
      const { threads, skipped } = await resolveThreads(setup.ctx, setup.tx, payload.threadIds, {
        move: true,
      });
      // The label belongs to one mailbox; threads elsewhere are skipped.
      const inMailbox = await labelMailbox(setup, payload.labelId);
      const kept = threads.filter((thread) => {
        if (thread.mailboxId === inMailbox) return true;
        skipped.push({ id: thread.id, reason: 'not_found' });
        return false;
      });
      await setup.run.lock({ threadIds: kept.map((thread) => thread.id) });
      const target = setup.run.labels.get(payload.labelId);
      if (kept.length > 0 && (!target || !movable(target))) {
        throw new ServerError('bad_request', 'Threads cannot be moved to this label');
      }
      for (const thread of kept) {
        const mailbox = setup.run.mailboxes.get(thread.mailboxId)!;
        const plan = planMove(setup.run, thread.id, mailbox, target!);
        if (plan.skip) {
          skipped.push({ id: thread.id, reason: plan.skip });
          continue;
        }
        for (const intent of plan.intents) await setup.run.stage(intent);
        await setup.run.setThreadState(
          thread,
          target!.systemId === 'inbox'
            ? { snoozedUntil: null, doneAt: null }
            : { snoozedUntil: null },
        );
      }
      return end(setup, skipped);
    },
    options,
  );

  const setLabels = triageCommand(
    MAIL_COMMANDS.setLabels,
    SetThreadLabelsPayload,
    async (setup, payload: { threadIds: Id<'thr'>[]; add: Id<'lbl'>[]; remove: Id<'lbl'>[] }) => {
      // App labels (the user's or the organization's) are local on every provider; provider
      // labels go through planLabels (Gmail user labels of the thread's mailbox). A change
      // naming only app labels needs no provider access.
      const appLabels = await loadAppLabels(setup.tx, setup.ctx.organizationId, setup.ctx.userId);
      const isApp = (id: Id<'lbl'>) => appLabels.has(id);
      const appOnly = [...payload.add, ...payload.remove].every(isApp);
      const skipped = await perThread(
        setup,
        payload.threadIds,
        { move: false, local: appOnly },
        (thread) => {
          const mailbox = setup.run.mailboxes.get(thread.mailboxId)!;
          const find = (ids: Id<'lbl'>[]) =>
            ids
              .filter((id) => !isApp(id))
              .map((id) => setup.run.labels.get(id))
              .filter((label) => label !== undefined);
          const app = {
            add: payload.add.filter(isApp),
            remove: payload.remove.filter(isApp),
          };
          const appIntents = planAppLabels(setup.run, thread.id, app.add, app.remove);
          const hasProvider =
            payload.add.length + payload.remove.length > app.add.length + app.remove.length;
          if (!hasProvider) {
            return app.add.length + app.remove.length > 0
              ? { intents: appIntents }
              : { intents: [], skip: 'not_found' };
          }
          const provider = planLabels(
            setup.run,
            thread.id,
            mailbox,
            find(payload.add),
            find(payload.remove),
          );
          if (provider.skip) {
            return app.add.length + app.remove.length > 0 ? { intents: appIntents } : provider;
          }
          return { intents: [...provider.intents, ...appIntents] };
        },
      );
      return end(setup, skipped);
    },
    options,
  );

  const flag = (type: string, schema: typeof SetReadPayload, attribute: 'unread' | 'starred') =>
    triageCommand(
      type,
      schema,
      async (
        setup,
        payload: ({ threadIds: Id<'thr'>[] } | { messageIds: Id<'msg'>[] }) & {
          read?: boolean;
          starred?: boolean;
        },
      ) => {
        const wanted = attribute === 'unread' ? !payload.read : payload.starred === true;
        if ('threadIds' in payload) {
          const skipped = await perThread(setup, payload.threadIds, { move: false }, (thread) =>
            planFlag(setup.run, { threadId: thread.id }, attribute, wanted),
          );
          return end(setup, skipped);
        }
        const { messages, skipped } = await resolveMessages(
          setup.ctx,
          setup.tx,
          payload.messageIds,
        );
        await setup.run.lock({ messageIds: messages.map((message) => message.id) });
        let changed = 0;
        for (const message of messages) {
          if (!setup.run.messages.has(message.id)) {
            skipped.push({ id: message.id, reason: 'not_found' });
            continue;
          }
          const plan = planFlag(setup.run, { messageId: message.id }, attribute, wanted);
          for (const intent of plan.intents) if (await setup.run.stage(intent)) changed += 1;
        }
        const result = await end(setup, skipped);
        // Message targets count messages.
        return { ...result, affected: changed };
      },
      options,
    );

  const snooze = triageCommand(
    MAIL_COMMANDS.snooze,
    SnoozeThreadsPayload,
    async (setup, payload: { threadIds: Id<'thr'>[]; until: string | null }) => {
      const until = payload.until ? new Date(payload.until) : null;
      const skipped = await perThread(
        setup,
        payload.threadIds,
        { move: true },
        (thread) =>
          planArchive(
            setup.run,
            thread.id,
            setup.run.mailboxes.get(thread.mailboxId)!,
            until !== null,
          ),
        (thread) =>
          setup.run.setThreadState(
            thread,
            until ? { snoozedUntil: until, doneAt: null } : { snoozedUntil: null },
          ),
        // Snooze is personal: on a delegated mailbox it hides the thread from the caller only.
        'personal',
      );
      return end(setup, skipped);
    },
    options,
  );

  const undo = triageCommand(
    MAIL_COMMANDS.undo,
    UndoPayload,
    (setup, payload) => undoCommands(setup, payload),
    options,
  );

  return [
    archive,
    trash,
    move,
    setLabels,
    flag(MAIL_COMMANDS.setRead, SetReadPayload, 'unread'),
    flag(
      MAIL_COMMANDS.setStarred,
      SetStarredPayload as unknown as typeof SetReadPayload,
      'starred',
    ),
    snooze,
    undo,
  ] as const;
}

async function labelMailbox(setup: Setup, labelId: Id<'lbl'>): Promise<Id<'mbx'> | null> {
  const [row] = await setup.tx
    .select({ mailboxId: labels.mailboxId })
    .from(labels)
    .where(organizationScope(setup.ctx.organizationId).where(labels, eq(labels.id, labelId)));
  return row?.mailboxId ?? null;
}

// ---------------------------------------------------------------------------------------------
// Undo

type EffectRow = typeof triageEffects.$inferSelect;

/**
 * Undo is an inverse command: for each attribute the undone commands changed, it restores the
 * before-state if the attribute is still as they left it (else that attribute is superseded).
 * Restores go through the same outbox, so undoing inside the due window cancels the queued op
 * and the provider never sees either.
 */
async function undoCommands(
  setup: Setup,
  payload: { commandIds: Id<'cmd'>[] } | { undoGroupId: Id<'udg'> },
): Promise<TriageResult> {
  const { ctx, tx, run } = setup;
  const rows = await tx
    .select({ effect: triageEffects, createdAt: commands.createdAt })
    .from(triageEffects)
    .innerJoin(
      commands,
      organizationScope(ctx.organizationId).where(
        commands,
        eq(commands.id, triageEffects.commandId),
      ),
    )
    .where(
      organizationScope(ctx.organizationId).where(
        triageEffects,
        eq(triageEffects.userId, ctx.userId),
        'commandIds' in payload
          ? inArray(triageEffects.commandId, payload.commandIds)
          : eq(triageEffects.undoGroupId, payload.undoGroupId),
      ),
    )
    .orderBy(asc(commands.createdAt), asc(triageEffects.commandId));
  const skipped: Skipped[] = [];
  const found = new Set(rows.map((row) => row.effect.commandId));
  if ('commandIds' in payload) {
    for (const id of new Set(payload.commandIds)) {
      if (!found.has(id)) skipped.push({ id, reason: 'not_found' });
    }
  } else if (rows.length === 0) {
    skipped.push({ id: payload.undoGroupId, reason: 'not_found' });
  }
  // Per (thread, message, attribute): the first command's before, the last command's after.
  const groups = new Map<string, { first: EffectRow; last: EffectRow }>();
  for (const { effect } of rows) {
    const key = `${effect.threadId}\u0000${effect.messageId ?? ''}\u0000${effect.attribute}`;
    const group = groups.get(key);
    if (group) group.last = effect;
    else groups.set(key, { first: effect, last: effect });
  }
  const threadIds = [...new Set(rows.map((row) => row.effect.threadId))];
  const messageIds = [
    ...new Set(rows.map((row) => row.effect.messageId).filter((id) => id !== null)),
  ];
  // The effects' messages (live ones), and the user's state of the effects' threads.
  await run.lock({ messageIds, threadIds });
  const superseded = new Set<Id<'thr'>>();
  for (const { first, last } of groups.values()) {
    const before = (first.before as EffectValue).v;
    const after = (last.after as EffectValue).v;
    const mailbox = run.mailboxes.get(last.mailboxId);
    const threadState = run.threadStates.get(last.threadId);
    const thread = { id: last.threadId, mailboxId: last.mailboxId };
    if (last.messageId === null) {
      const field = last.attribute === 'snooze' ? 'snoozedUntil' : 'doneAt';
      const current = threadState?.[field]?.toISOString() ?? null;
      if (current !== after) {
        superseded.add(last.threadId);
        continue;
      }
      await run.setThreadState(thread, {
        [field]: before === null ? null : new Date(before as string),
      });
      continue;
    }
    const state = run.messages.get(last.messageId);
    if (!state || !mailbox) {
      superseded.add(last.threadId);
      continue;
    }
    // App labels are local: undoing one needs no provider access.
    const appLabel =
      last.attribute.startsWith('label:') &&
      run.appLabels.has(last.attribute.slice('label:'.length) as Id<'lbl'>);
    const gate = mailboxGate(mailbox, { move: last.attribute === 'folder', local: appLabel });
    // A label mirror's provider side follows its app label (src/mirrors/); on a mailbox that
    // takes no writes the app label's own undo already marked the mirror for the mirror job.
    if (
      gate &&
      last.attribute.startsWith('label:') &&
      run.mirrorTargets.has(last.attribute.slice('label:'.length) as Id<'lbl'>)
    ) {
      continue;
    }
    if (gate) {
      skipped.push({ id: last.threadId, reason: gate });
      continue;
    }
    if (last.attribute === 'unread' || last.attribute === 'starred') {
      if (state.row[last.attribute] !== after) {
        superseded.add(last.threadId);
        continue;
      }
      await run.stage({
        type: 'flag',
        messageId: state.row.id,
        attribute: last.attribute,
        value: before as boolean,
      });
    } else if (last.attribute === 'folder') {
      const from = after as Id<'lbl'>;
      if (!effectivelyIn(state, from)) {
        superseded.add(last.threadId);
        continue;
      }
      await run.stage({ type: 'folder', messageId: state.row.id, from, to: before as Id<'lbl'> });
    } else {
      const labelId = last.attribute.slice('label:'.length) as Id<'lbl'>;
      if (effectivelyIn(state, labelId) !== after) {
        superseded.add(last.threadId);
        continue;
      }
      await run.stage({
        type: 'label',
        messageId: state.row.id,
        labelId,
        present: before as boolean,
      });
    }
  }
  for (const threadId of superseded) {
    if (!run.affected.has(threadId)) skipped.push({ id: threadId, reason: 'superseded' });
  }
  return end(setup, dedupe(skipped));
}

function dedupe(skipped: Skipped[]): Skipped[] {
  const seen = new Set<string>();
  return skipped.filter((entry) => {
    if (seen.has(entry.id)) return false;
    seen.add(entry.id);
    return true;
  });
}
