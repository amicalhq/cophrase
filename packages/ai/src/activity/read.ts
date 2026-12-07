// SPDX-License-Identifier: AGPL-3.0-only

// The read-only Activity log: the caller's runs, newest first, each with why it ran (trigger, rule,
// label results with `p` and threshold), what it changed (the commands it issued, found through
// `command_ids`, `commands.origin` and decided proposals) and the threads it touched. No undo here:
// each command keeps its ordinary undo.
//
// Privacy: everything is scoped to the caller's organization and user. Runs are the caller's
// own (`ai_runs.user_id`), commands are the caller's own (`commands.actor`), and thread subjects
// and message links come only from mailboxes the caller can read. A run id is not a secret (label
// provenance shows it to other readers of an organization label), so knowing one never reveals
// another user's run or its content.
import {
  type ActivityEntry,
  type ActivityPage,
  type ActivityRunDetail,
  type ActivityTrigger,
  type AiRun,
  type RunState,
} from '@cophrase/contracts';
import { changes, commands, type Executor, organizationScope } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { accessibleMailboxes } from '@cophrase/mail';
import { messages, threads } from '@cophrase/mail/schema';
import { ServerError } from '@cophrase/server';
import {
  and,
  desc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  lte,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { pendingApprovals, stepsOf, type RunRow } from '../runs/steps.ts';
import type { RunScope } from '../runs/lifecycle.ts';
import { aiProposals, aiRunThreads, aiRuns, aiUsage, rules } from '../schema.ts';

export interface ActivityFilter {
  threadId?: Id<'thr'>;
  ruleId?: Id<'rul'>;
  state?: RunState;
  cursor?: string;
  limit: number;
}

interface Cursor {
  startedAt: string;
  id: Id<'run'>;
}

/** `started_at` in UTC at the database's full (microsecond) precision, for the cursor. */
const cursorAt = sql<string>`to_char(${aiRuns.startedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

function encodeCursor(row: { cursorAt: string; id: Id<'run'> }): string {
  return Buffer.from(JSON.stringify([row.cursorAt, row.id])).toString('base64url');
}

function decodeCursor(cursor: string): Cursor {
  try {
    const [startedAt, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as [
      unknown,
      unknown,
    ];
    if (
      typeof startedAt === 'string' &&
      !Number.isNaN(Date.parse(startedAt)) &&
      typeof id === 'string' &&
      /^run_[0-9a-z]{26}$/.test(id)
    ) {
      return { startedAt, id: id as Id<'run'> };
    }
  } catch {
    // Falls through to the rejection.
  }
  throw new ServerError('bad_request', 'Invalid cursor');
}

/** Ids of the caller's readable mailboxes. */
async function readableMailboxIds(db: Executor, scope: RunScope): Promise<Id<'mbx'>[]> {
  return (await accessibleMailboxes(scope, db)).map((mailbox) => mailbox.id);
}

/** Whether the caller can read the thread (404 otherwise, the same as a missing one). */
export async function assertReadableThread(
  db: Executor,
  scope: RunScope,
  threadId: Id<'thr'>,
): Promise<void> {
  const mailboxIds = await readableMailboxIds(db, scope);
  const [row] =
    mailboxIds.length === 0
      ? []
      : await db
          .select({ id: threads.id })
          .from(threads)
          .where(
            organizationScope(scope.organizationId).where(
              threads,
              eq(threads.id, threadId),
              inArray(threads.mailboxId, mailboxIds),
            ),
          );
  if (!row) throw new ServerError('not_found', 'Thread not found');
}

/**
 * Runs that read, labelled or acted on the thread: `ai_run_threads` (indexed by organization
 * and thread), written by the run lifecycle; proposals of the run that target it (indexed by run).
 */
function touchesThread(scope: RunScope, threadId: Id<'thr'>): SQL {
  return or(
    inArray(
      aiRuns.id,
      sql`(select ${aiRunThreads.runId} from ${aiRunThreads}
        where ${aiRunThreads.organizationId} = ${scope.organizationId}
          and ${aiRunThreads.threadId} = ${threadId})`,
    ),
    sql`exists (
      select 1 from ${aiProposals}
      where ${aiProposals.runId} = ${aiRuns.id} and ${aiProposals.targetThreadId} = ${threadId}
    )`,
  )!;
}

/** One page of the caller's Activity, newest first. */
export async function listActivity(
  db: Executor,
  scope: RunScope,
  filter: ActivityFilter,
): Promise<ActivityPage> {
  const cursor = filter.cursor ? decodeCursor(filter.cursor) : null;
  if (filter.threadId) await assertReadableThread(db, scope, filter.threadId);
  const rows = await db
    .select({ ...getTableColumns(aiRuns), cursorAt })
    .from(aiRuns)
    .where(
      organizationScope(scope.organizationId).where(
        aiRuns,
        eq(aiRuns.userId, scope.userId),
        filter.ruleId ? eq(aiRuns.ruleId, filter.ruleId) : undefined,
        filter.state ? eq(aiRuns.state, filter.state) : undefined,
        filter.threadId ? touchesThread(scope, filter.threadId) : undefined,
        cursor
          ? sql`(${aiRuns.startedAt}, ${aiRuns.id}) < (${cursor.startedAt}::timestamptz, ${cursor.id})`
          : undefined,
      ),
    )
    .orderBy(desc(aiRuns.startedAt), desc(aiRuns.id))
    .limit(filter.limit + 1);
  const page = rows.slice(0, filter.limit);
  const entries = await activityEntries(
    db,
    scope,
    page.map(({ cursorAt: _cursorAt, ...row }) => row),
  );
  return {
    runs: entries,
    next: rows.length > filter.limit ? encodeCursor(page[page.length - 1]!) : null,
  };
}

/** One of the caller's runs with its tool calls and usage; null for a missing or foreign run. */
export async function runDetail(
  db: Executor,
  scope: RunScope,
  runId: Id<'run'>,
): Promise<ActivityRunDetail | null> {
  const [row] = await db
    .select()
    .from(aiRuns)
    .where(
      organizationScope(scope.organizationId).where(
        aiRuns,
        eq(aiRuns.id, runId),
        eq(aiRuns.userId, scope.userId),
      ),
    );
  if (!row) return null;
  const [entry] = await activityEntries(db, scope, [row]);
  const [usage] = await db
    .select({
      calls: sql<string>`count(*)`,
      inputTokens: sql<string>`coalesce(sum(${aiUsage.inputTokens}), 0)`,
      outputTokens: sql<string>`coalesce(sum(${aiUsage.outputTokens}), 0)`,
    })
    .from(aiUsage)
    .where(
      organizationScope(scope.organizationId).where(
        aiUsage,
        eq(aiUsage.runId, row.id),
        eq(aiUsage.userId, scope.userId),
        sql`${aiUsage.model} <> 'reserved'`,
      ),
    );
  return {
    ...entry!,
    toolCalls: toolCallsOf(row),
    usage: {
      calls: Number(usage?.calls ?? 0),
      inputTokens: Number(usage?.inputTokens ?? 0),
      outputTokens: Number(usage?.outputTokens ?? 0),
    },
  };
}

function toolCallsOf(row: RunRow): ActivityRunDetail['toolCalls'] {
  const decisions = new Map(stepsOf(row, 'decision').map((step) => [step.callId, step.approve]));
  const asked = new Map(stepsOf(row, 'approval').map((step) => [step.callId, step]));
  const pending = new Set(pendingApprovals(row).map((step) => step.callId));
  const calls: ActivityRunDetail['toolCalls'] = [];
  const seen = new Set<string>();
  const outcomeOf = (callId: string): ActivityRunDetail['toolCalls'][number]['outcome'] => {
    if (pending.has(callId)) return 'pending';
    const decision = decisions.get(callId);
    if (decision === undefined) return 'ran';
    return decision ? 'approved' : 'denied';
  };
  // An asked call is in its step too: it shows once, under its approval's id and outcome.
  const approvalOf = new Map<string, string>();
  for (const [callId, step] of asked) if (step.toolCallId) approvalOf.set(step.toolCallId, callId);
  for (const step of stepsOf(row, 'agent_step')) {
    for (const call of step.toolCalls) {
      const callId = approvalOf.get(call.toolCallId) ?? call.toolCallId;
      if (seen.has(callId)) continue;
      seen.add(callId);
      calls.push({
        callId,
        toolKey: call.toolName,
        input: call.input,
        outcome: outcomeOf(callId),
      });
    }
  }
  for (const [callId, step] of asked) {
    if (seen.has(callId)) continue;
    seen.add(callId);
    calls.push({ callId, toolKey: step.toolKey, input: step.input, outcome: outcomeOf(callId) });
  }
  return calls;
}

type CommandRow = {
  id: Id<'cmd'>;
  type: string;
  status: 'applied' | 'rejected';
  origin: string | null;
  createdAt: Date;
  result: unknown;
};

/**
 * Thread ids the changes of `commands` name (thread and thread state rows, a draft's thread), in
 * one query: the fallback for commands issued without the run helper, which records thread ids
 * itself. A command's changes are appended together and end at its response's `seq`, so each
 * command's window bounds the scan on the (organization, seq) index.
 */
async function threadsFromChanges(
  db: Executor,
  scope: RunScope,
  commandRows: readonly CommandRow[],
): Promise<Map<Id<'cmd'>, Id<'thr'>[]>> {
  const windows: SQL[] = [];
  const ids: Id<'cmd'>[] = [];
  for (const command of commandRows) {
    const seq = (command.result as { seq?: unknown } | null)?.seq;
    if (typeof seq !== 'string' || !/^\d+$/.test(seq)) continue;
    const last = BigInt(seq);
    windows.push(and(gt(changes.seq, last - 5_000n), lte(changes.seq, last))!);
    ids.push(command.id);
  }
  const found = new Map<Id<'cmd'>, Id<'thr'>[]>();
  if (ids.length === 0) return found;
  const rows = await db
    .select({
      commandId: changes.commandId,
      entity: changes.entity,
      entityId: changes.entityId,
      threadId: sql<string | null>`${changes.data} ->> 'threadId'`,
    })
    .from(changes)
    .where(
      organizationScope(scope.organizationId).where(
        changes,
        or(...windows),
        inArray(changes.commandId, ids),
        inArray(changes.entity, ['thread', 'thread_state', 'draft']),
      ),
    );
  for (const row of rows) {
    const id = row.entity === 'draft' ? row.threadId : row.entityId;
    if (!row.commandId || !id || !id.startsWith('thr_')) continue;
    const list = found.get(row.commandId) ?? [];
    if (!list.includes(id as Id<'thr'>)) list.push(id as Id<'thr'>);
    found.set(row.commandId, list);
  }
  return found;
}

/** The MCP client an `mcp` run recorded (`mcp_call` step), as it named itself. */
function mcpClientName(row: RunRow): string | null {
  const step = (row.steps as { kind?: unknown; client?: { name?: unknown } }[]).find(
    (entry) => entry.kind === 'mcp_call',
  );
  return typeof step?.client?.name === 'string' ? step.client.name : null;
}

function triggerOf(
  row: RunRow,
  rule: { name: string; trigger: { kind: string } } | undefined,
): ActivityTrigger {
  const recorded = stepsOf(row, 'trigger')[0];
  if (recorded) return recorded.trigger;
  if (row.initiator === 'user') return 'user';
  if (row.initiator === 'labeling') return 'labeling';
  switch (rule?.trigger.kind) {
    case 'mail.received':
    case 'mail.sent':
    case 'schedule':
      return rule.trigger.kind;
    default:
      return 'automation';
  }
}

function summaryOf(row: RunRow): AiRun {
  return {
    id: row.id,
    initiator: row.initiator,
    ruleId: row.ruleId,
    skillKey: row.skillKey,
    skillId: row.skillId,
    task: row.task,
    tier: row.tier,
    providerId: row.providerId,
    model: row.model,
    state: row.state,
    errorCode: row.errorCode,
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    labelResults: row.labelResults,
    commandIds: row.commandIds as Id<'cmd'>[],
    promptLayers: snapshotLayers(row.skillSnapshot),
  };
}

/** The prompt layer keys a skill run recorded (none for older runs and non-skill runs). */
function snapshotLayers(snapshot: unknown): string[] {
  const layers = (snapshot as { layers?: unknown } | null)?.layers;
  return Array.isArray(layers)
    ? layers.filter((key): key is string => typeof key === 'string')
    : [];
}

/** Joins runs (already known to be the caller's) with their rules, commands and threads. */
export async function activityEntries(
  db: Executor,
  scope: RunScope,
  rows: readonly RunRow[],
): Promise<ActivityEntry[]> {
  if (rows.length === 0) return [];
  const runIds = rows.map((row) => row.id);

  // Rules (names and triggers), the caller's or the organization's.
  const ruleIds = [...new Set(rows.flatMap((row) => (row.ruleId ? [row.ruleId] : [])))];
  const ruleRows =
    ruleIds.length === 0
      ? []
      : await db
          .select({ id: rules.id, name: rules.name, trigger: rules.trigger })
          .from(rules)
          .where(
            organizationScope(scope.organizationId).where(
              rules,
              inArray(rules.id, ruleIds),
              or(
                and(eq(rules.ownerType, 'user'), eq(rules.ownerId, scope.userId)),
                eq(rules.ownerType, 'organization'),
              ),
            ),
          );
  const ruleById = new Map(ruleRows.map((rule) => [rule.id, rule]));

  // Proposals of these runs that the user accepted: their commands belong to the run.
  const decided = await db
    .select({ runId: aiProposals.runId, commandId: aiProposals.decidedCommandId })
    .from(aiProposals)
    .where(
      organizationScope(scope.organizationId).where(
        aiProposals,
        inArray(aiProposals.runId, runIds),
        eq(aiProposals.userId, scope.userId),
        isNotNull(aiProposals.decidedCommandId),
      ),
    );

  // The caller's commands: by the run's record, by origin, or by a decided proposal.
  const linkedIds = new Set<Id<'cmd'>>();
  for (const row of rows) for (const id of row.commandIds) linkedIds.add(id as Id<'cmd'>);
  for (const proposal of decided) if (proposal.commandId) linkedIds.add(proposal.commandId);
  const origins = runIds.map((id) => `run:${id}`);
  const commandRows: CommandRow[] = await db
    .select({
      id: commands.id,
      type: commands.type,
      status: commands.status,
      origin: commands.origin,
      createdAt: commands.createdAt,
      result: commands.result,
    })
    .from(commands)
    .where(
      organizationScope(scope.organizationId).where(
        commands,
        eq(commands.actor, `user:${scope.userId}`),
        or(
          inArray(commands.origin, origins),
          linkedIds.size > 0 ? inArray(commands.id, [...linkedIds]) : undefined,
        ),
      ),
    );
  const commandById = new Map(commandRows.map((row) => [row.id, row]));

  // Per run: the command ids it owns, in issue order.
  const decidedByRun = new Map<Id<'run'>, Id<'cmd'>[]>();
  for (const proposal of decided) {
    if (!proposal.commandId) continue;
    const list = decidedByRun.get(proposal.runId) ?? [];
    list.push(proposal.commandId);
    decidedByRun.set(proposal.runId, list);
  }
  const commandsOfRun = new Map<Id<'run'>, Id<'cmd'>[]>();
  for (const row of rows) {
    const ids = new Set<Id<'cmd'>>(row.commandIds as Id<'cmd'>[]);
    for (const id of decidedByRun.get(row.id) ?? []) ids.add(id);
    for (const command of commandRows) {
      if (command.origin === `run:${row.id}`) ids.add(command.id);
    }
    commandsOfRun.set(row.id, [...ids]);
  }

  // Thread ids per command: the run's record first, the change log for the rest.
  const recordedThreads = new Map<Id<'cmd'>, Id<'thr'>[]>();
  const recordedResult = new Map<Id<'cmd'>, { status: 'applied' | 'rejected'; at: string }>();
  const recordedType = new Map<Id<'cmd'>, { type: string; at: string }>();
  for (const row of rows) {
    for (const step of stepsOf(row, 'command')) {
      recordedThreads.set(step.commandId, step.threadIds);
      recordedType.set(step.commandId, { type: step.type, at: step.at });
    }
    for (const step of stepsOf(row, 'command_result')) {
      recordedResult.set(step.commandId, { status: step.status, at: step.at });
    }
  }
  const unrecorded = [...new Set([...commandsOfRun.values()].flat())]
    .filter((id) => (recordedThreads.get(id) ?? []).length === 0)
    .flatMap((id) => {
      const command = commandById.get(id);
      return command?.status === 'applied' ? [command] : [];
    });
  const fromLog = await threadsFromChanges(db, scope, unrecorded);
  const threadsOfCommand = new Map<Id<'cmd'>, Id<'thr'>[]>();
  for (const ids of commandsOfRun.values()) {
    for (const id of ids) {
      threadsOfCommand.set(id, [
        ...new Set([...(recordedThreads.get(id) ?? []), ...(fromLog.get(id) ?? [])]),
      ]);
    }
  }

  // Threads recorded for the runs (input refs, label results, commands, proposal targets).
  const linked = await db
    .select({ runId: aiRunThreads.runId, threadId: aiRunThreads.threadId })
    .from(aiRunThreads)
    .where(
      organizationScope(scope.organizationId).where(
        aiRunThreads,
        inArray(aiRunThreads.runId, runIds),
      ),
    );

  // Message → thread for label results, then subjects, all from readable mailboxes only.
  const mailboxIds = await readableMailboxIds(db, scope);
  // Label results without a thread id: look the message up.
  const messageIds = [
    ...new Set(
      rows.flatMap((row) => row.labelResults.filter((r) => !r.threadId).map((r) => r.messageId)),
    ),
  ];
  const messageThread = new Map<string, Id<'thr'>>();
  if (messageIds.length > 0 && mailboxIds.length > 0) {
    const messageRows = await db
      .select({ id: messages.id, threadId: messages.threadId })
      .from(messages)
      .where(
        organizationScope(scope.organizationId).where(
          messages,
          inArray(messages.id, messageIds),
          inArray(messages.mailboxId, mailboxIds),
        ),
      );
    for (const row of messageRows) if (row.threadId) messageThread.set(row.id, row.threadId);
  }
  const threadsOfRun = new Map<Id<'run'>, Id<'thr'>[]>();
  const allThreads = new Set<Id<'thr'>>();
  for (const row of rows) {
    const ids = new Set<Id<'thr'>>();
    for (const ref of row.inputRefs) if (ref.threadId) ids.add(ref.threadId as Id<'thr'>);
    for (const result of row.labelResults) {
      const thread = result.threadId ?? messageThread.get(result.messageId);
      if (thread) ids.add(thread);
    }
    for (const link of linked) if (link.runId === row.id) ids.add(link.threadId);
    for (const id of commandsOfRun.get(row.id) ?? []) {
      for (const thread of threadsOfCommand.get(id) ?? []) ids.add(thread);
    }
    threadsOfRun.set(row.id, [...ids]);
    for (const id of ids) allThreads.add(id);
  }
  const subjects = new Map<Id<'thr'>, string>();
  if (allThreads.size > 0 && mailboxIds.length > 0) {
    const threadRows = await db
      .select({ id: threads.id, subject: threads.subject })
      .from(threads)
      .where(
        organizationScope(scope.organizationId).where(
          threads,
          inArray(threads.id, [...allThreads]),
          inArray(threads.mailboxId, mailboxIds),
        ),
      );
    for (const row of threadRows) subjects.set(row.id, row.subject);
  }

  return rows.map((row): ActivityEntry => {
    const rule = row.ruleId ? ruleById.get(row.ruleId) : undefined;
    const runCommands: ActivityEntry['commands'] = [];
    for (const id of commandsOfRun.get(row.id) ?? []) {
      const stored = commandById.get(id);
      const recorded = recordedResult.get(id);
      const type = stored?.type ?? recordedType.get(id)?.type;
      const status = stored?.status ?? recorded?.status;
      // Recorded but never run (the run stopped first): nothing changed.
      if (!type || !status) continue;
      runCommands.push({
        id,
        type,
        status,
        threadIds: (threadsOfCommand.get(id) ?? []).filter((thread) => subjects.has(thread)),
        createdAt: stored?.createdAt.toISOString() ?? recorded?.at ?? row.startedAt.toISOString(),
      });
    }
    runCommands.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return {
      ...summaryOf(row),
      trigger: {
        kind: triggerOf(row, rule),
        ruleName: rule?.name ?? null,
        ...(row.initiator === 'mcp' ? { clientName: mcpClientName(row) } : {}),
      },
      commands: runCommands,
      threads: (threadsOfRun.get(row.id) ?? []).flatMap((id) => {
        const subject = subjects.get(id);
        return subject === undefined ? [] : [{ id, subject }];
      }),
    };
  });
}
