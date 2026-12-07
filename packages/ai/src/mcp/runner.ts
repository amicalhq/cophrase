// SPDX-License-Identifier: AGPL-3.0-only

// MCP tool calls: each call from an
// MCP client is one `mcp` run, so it goes through the same tools, approval policy, Activity and
// undo as in-app AI. The run records the client; the call runs the registry's mail tool (or the
// star tool below, which only MCP offers) with the run's provenance, under the caller's context
// (its token or grant scopes still apply to every command, with a member's powers).
//
// The run is untrusted from the start, so every write and every draft on a thread waits in the
// app's approvals (the dock), whatever the user's auto settings; reads run. The client is told
// so, and once approved the call runs from the resume job (`resumeMcpRun`). Read results
// are mail wrapped as untrusted data. No MCP tool maps to a send: the catalog has none.
import {
  MCP_TOOLS,
  MAX_TRIAGE_TARGETS,
  type ApiScope,
  type McpToolName,
  type McpToolOutcome,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import {
  actorFor,
  createNotificationIn,
  defineTool,
  ServerError,
  type McpClientInfo,
  type McpToolProvider,
  type RequestContext,
} from '@cophrase/server';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { AiDeps } from '../contribution.ts';
import { AI_MODULE_ID } from '../ids.ts';
import { toolRegistry } from '../policy/agent.ts';
import { evaluateCall } from '../policy/policy.ts';
import { createRunTrust } from '../runtime/budget.ts';
import { loadAiSettings } from '../runtime/settings.ts';
import { waitForApproval } from '../runs/approvals.ts';
import { createRun, loadRun, setRunState, updateRun, type RunScope } from '../runs/lifecycle.ts';
import { stepsOf, type AreaRunStep, type RunRow } from '../runs/steps.ts';
import { aiRuns } from '../schema.ts';
import { CitationRegistry } from '../skills/context.ts';
import { stableId } from '../skills/output.ts';
import type { RegisteredTool } from '../tools/registry.ts';
import { toolId } from '../tools/schema.ts';
import { buildToolSet, commandResult } from '../tools/toolset.ts';

/** In-app AI never stars; MCP clients may (a triage action the user can undo). */
export const STAR_THREAD_TOOL = 'star_thread';

export const starThreadTool: RegisteredTool = {
  ...defineTool({
    key: STAR_THREAD_TOOL,
    effect: 'write',
    threadScoped: true,
    description: 'Star or unstar threads.',
    input: z.strictObject({
      threadIds: z.array(toolId('thr')).min(1).max(MAX_TRIAGE_TARGETS),
      starred: z.boolean(),
    }),
    threadOf: (input) => input.threadIds,
    async run(ctx, input) {
      return commandResult(
        await ctx.runCommand({
          type: 'mail.thread.set_starred',
          payload: { threadIds: input.threadIds, starred: input.starred },
        }),
      );
    },
  }),
  moduleId: AI_MODULE_ID,
};

/** The registry tool each MCP tool runs. */
export const MCP_REGISTRY_KEYS: Record<McpToolName, string> = {
  search_mail: 'search_mail',
  read_thread: 'get_thread',
  list_labels: 'list_labels',
  archive_threads: 'archive_thread',
  label_threads: 'label_thread',
  mark_read: 'mark_read',
  star_threads: STAR_THREAD_TOOL,
  snooze_threads: 'snooze_thread',
  create_draft: 'create_draft',
};

const PENDING_MESSAGE =
  'Nothing was done yet: this needs the user’s approval in CoPhrase (its approvals list). ' +
  'Once they approve it, it runs there on its own; do not call it again.';

function refused(code: string, message: string): McpToolOutcome {
  return { status: 'refused', code, message };
}

function toolFor(deps: AiDeps, key: string): RegisteredTool | undefined {
  return key === STAR_THREAD_TOOL ? starThreadTool : toolRegistry(deps).get(key);
}

/** An `mcp_call` step: who asked for what (Activity shows the client's name). */
interface McpCallStep extends AreaRunStep {
  kind: 'mcp_call';
  key: string;
  client: McpClientInfo;
  tool: McpToolName;
  at: string;
}

/**
 * The context an MCP run's commands run under: the caller's, acting as the user (commands and
 * undo are the user's own) with a member's powers, keeping a token's or grant's scopes.
 */
function commandContext(ctx: RequestContext): RequestContext {
  return { ...ctx, actor: actorFor(ctx.userId), role: 'member' };
}

/** Runs one tool call of an `mcp` run and records how it ended. */
async function execute(
  deps: AiDeps,
  ctx: RequestContext,
  run: Pick<RunRow, 'id' | 'organizationId' | 'userId'>,
  tool: RegisteredTool,
  input: unknown,
  call: { toolCallId: string; segment: number; signal?: AbortSignal },
): Promise<McpToolOutcome> {
  const db = deps.database();
  const now = () => new Date(deps.now());
  const scope: RunScope = { organizationId: run.organizationId, userId: run.userId };
  const set = buildToolSet({
    deps,
    ctx,
    run: { id: run.id, organizationId: run.organizationId, userId: run.userId },
    tools: [tool],
    // An external agent: its run is untrusted from the start.
    trust: createRunTrust(true),
    citations: new CitationRegistry(),
    segment: call.segment,
  });
  let output: unknown;
  try {
    const execute = set[tool.key]?.execute as
      ((input: unknown, options: object) => Promise<unknown>) | undefined;
    if (!execute) throw new ServerError('internal', 'Tool missing');
    output = await execute(input, {
      toolCallId: call.toolCallId,
      messages: [],
      ...(call.signal ? { abortSignal: call.signal } : {}),
    });
  } catch (error) {
    const code = error instanceof ServerError ? error.code : 'internal';
    await setRunState(db, scope, run.id, 'failed', now(), { errorCode: code });
    return refused(
      code,
      error instanceof ServerError && code !== 'internal'
        ? error.message
        : 'CoPhrase could not run this tool.',
    );
  }
  const rejected =
    typeof output === 'object' &&
    output !== null &&
    (output as { status?: unknown }).status === 'rejected'
      ? (output as { code?: unknown; message?: unknown })
      : null;
  if (rejected) {
    const code = typeof rejected.code === 'string' ? rejected.code : 'rejected';
    await setRunState(db, scope, run.id, 'failed', now(), { errorCode: code });
    return refused(code, typeof rejected.message === 'string' ? rejected.message : 'Not done');
  }
  await setRunState(db, scope, run.id, 'succeeded', now());
  return {
    status: 'ok',
    text: typeof output === 'string' ? output : JSON.stringify(output ?? null),
    // Reads carry mail (the mail tools wrap it as untrusted data).
    untrusted: tool.effect === 'read',
    runId: run.id,
  };
}

/** The `mcpTools` the ai module provides. */
export function createMcpToolRunner(deps: AiDeps): McpToolProvider {
  return {
    async cancelPending(db, userId, clientId) {
      const client =
        clientId === null
          ? sql`(${aiRuns.steps} @> ${JSON.stringify([{ kind: 'mcp_call', client: { kind: 'oauth' } }])}::jsonb
              or ${aiRuns.steps} @> ${JSON.stringify([{ kind: 'mcp_call', client: { kind: 'token' } }])}::jsonb)`
          : sql`${aiRuns.steps} @> ${JSON.stringify([{ kind: 'mcp_call', client: { id: clientId } }])}::jsonb`;
      // Across the user's organizations: each run is cancelled in its own.
      const waiting = await db
        .select({ id: aiRuns.id, organizationId: aiRuns.organizationId })
        .from(aiRuns)
        .where(
          and(
            eq(aiRuns.userId, userId),
            eq(aiRuns.initiator, 'mcp'),
            inArray(aiRuns.state, ['running', 'waiting_for_approval']),
            client,
          ),
        );
      const now = new Date(deps.now());
      for (const row of waiting) {
        await setRunState(
          db,
          { organizationId: row.organizationId, userId },
          row.id,
          'cancelled',
          now,
          {
            errorCode: 'client_revoked',
          },
        );
      }
    },
    async call(callerCtx, client, scopes: readonly ApiScope[], name, rawInput, signal) {
      const definition = MCP_TOOLS[name];
      if (!definition.scopes.every((scope) => scopes.includes(scope))) {
        return refused(
          'forbidden',
          `This needs the ${definition.scopes.join(' and ')} scope${definition.scopes.length > 1 ? 's' : ''}`,
        );
      }
      const parsedMcp = definition.input.safeParse(rawInput);
      const tool = toolFor(deps, MCP_REGISTRY_KEYS[name]);
      if (!tool) return refused('unavailable', 'This tool is not available on this server');
      const parsed = parsedMcp.success ? tool.input.safeParse(parsedMcp.data) : parsedMcp;
      if (!parsed.success) return refused('bad_request', 'The input is not valid for this tool');
      const input: unknown = parsed.data;

      const db = deps.database();
      const now = new Date(deps.now());
      const ctx = commandContext(callerCtx);
      const scope: RunScope = { organizationId: ctx.organizationId, userId: ctx.userId };
      const { run } = await createRun(db, scope, { initiator: 'mcp', trigger: 'mcp' }, now);
      const step: McpCallStep = {
        kind: 'mcp_call',
        key: 'mcp_call',
        client: {
          kind: client.kind,
          id: client.id,
          name: client.name === null ? null : client.name.slice(0, 200),
        },
        tool: name,
        at: now.toISOString(),
      };
      await updateRun(db, scope, run.id, { steps: [step] }, now);

      // An MCP client is an outside agent that reads mail: its run is untrusted from the start,
      // on no invoked thread. So under the policy's untrusted floors every write and every draft
      // on a thread asks, whatever the user's own policy lets in-app AI do; reads run.
      const settings = await loadAiSettings(db, scope);
      const verdict = evaluateCall(
        tool,
        input,
        { readUntrusted: true },
        {
          policy: settings.ai.approvalPolicy,
          toolApprovals: {},
          invokedThreadId: null,
          skillTrust: 'builtin',
        },
      );
      const toolCallId = `mcp_${randomUUID()}`;
      if (verdict.action === 'ask') {
        const waiting = await waitForApproval(
          db,
          scope,
          run.id,
          [
            {
              callId: toolCallId,
              toolKey: tool.key,
              input,
              effect: verdict.effect,
              reason: verdict.reason,
              toolCallId,
            },
          ],
          now,
        );
        if (!waiting) return refused('cancelled', 'The action was cancelled');
        await notifyApproval(deps, ctx, run.id);
        return { status: 'pending_approval', runId: run.id, message: PENDING_MESSAGE };
      }
      return execute(deps, ctx, run, tool, input, {
        toolCallId,
        segment: 0,
        ...(signal ? { signal } : {}),
      });
    },
  };
}

/** A notification for the waiting call, so the user sees it outside the dock too. */
async function notifyApproval(deps: AiDeps, ctx: RequestContext, runId: Id<'run'>): Promise<void> {
  const notice = await deps.database().transaction((tx) =>
    createNotificationIn(tx, {
      id: stableId('ntf', `${runId}:mcp:approval`),
      organizationId: ctx.organizationId,
      userId: ctx.userId,
      data: { kind: 'ai_approval', runId },
    }),
  );
  if (notice.seq) {
    deps.api().publish(ctx.organizationId, { type: 'changes', seq: notice.seq });
  }
}

/**
 * Finishes an `mcp` run once the user decided its waiting call (from `ai.run.resume`): runs it
 * if approved, else ends the run as denied. Returns false for a run that isn't an `mcp` run
 * waiting on decided calls.
 */
export async function resumeMcpRun(
  deps: AiDeps,
  ref: RunScope & { runId: Id<'run'> },
  claim: () => Promise<boolean>,
): Promise<boolean> {
  const db = deps.database();
  const run = await loadRun(db, ref, ref.runId);
  if (!run || run.initiator !== 'mcp' || run.state !== 'running') return false;
  const decisions = new Map(stepsOf(run, 'decision').map((d) => [d.callId, d.approve] as const));
  const approvals = stepsOf(run, 'approval');
  if (approvals.length === 0 || approvals.some((a) => !decisions.has(a.callId))) return false;
  if (!(await claim())) return false;
  const now = () => new Date(deps.now());
  const approved = approvals.filter((a) => decisions.get(a.callId) === true);
  if (approved.length === 0) {
    await setRunState(db, ref, ref.runId, 'cancelled', now(), { errorCode: 'denied' });
    return true;
  }
  // Run as the user who approved it (a person decided), with a member's powers.
  const ctx: RequestContext = {
    deployment: deps.options.deployment ?? 'remote',
    userId: run.userId,
    organizationId: run.organizationId,
    actor: actorFor(run.userId),
    authMethod: (deps.options.deployment ?? 'remote') === 'embedded' ? 'local' : 'session',
    role: 'member',
  };
  for (const call of approved) {
    const tool = toolFor(deps, call.toolKey);
    if (!tool) {
      await setRunState(db, ref, ref.runId, 'failed', now(), { errorCode: 'tool_removed' });
      return true;
    }
    await execute(deps, ctx, run, tool, call.input, {
      toolCallId: call.toolCallId ?? call.callId,
      segment: 1,
    });
  }
  return true;
}
