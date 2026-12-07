// SPDX-License-Identifier: AGPL-3.0-only

// Registered tools as the AI SDK tool set one agent run sees. Each call runs as the run's user:
// its commands go through the in-process runner with the run's provenance (`origin = run:<id>`,
// change actor `system:<runId>`) and ids derived from the run, the agent segment, the call's
// position in it and the call id, so a resumed segment replays a command instead of applying it
// twice and a different call can never take an earlier call's id.
//
// Results: this module's own tools format their output (mail and events wrapped as untrusted
// data, with reference tags); another module's result is tagged with citations where it names
// messages, threads or events, and a read tool's result is wrapped as untrusted data whole.
import type { Citation, CommandResponse } from '@cophrase/contracts';
import type { Database } from '@cophrase/db';
import { type IdPrefix, type Id } from '@cophrase/ids';
import type { CommandOutcome, RequestContext, ToolContext } from '@cophrase/server';
import { tool, type ToolSet } from 'ai';
import { idSchema } from '@cophrase/ids';
import type { AiDeps } from '../contribution.ts';
import { untrustedContent, type RunTrust } from '../runtime/budget.ts';
import { issueRunCommand } from '../runs/commands.ts';
import type { CitationRegistry } from '../skills/context.ts';
import { stableId } from '../skills/output.ts';
import { skillServices } from '../skills/services.ts';
import { AI_MODULE_ID } from '../ids.ts';
import { threadsOfCall, type RegisteredTool } from './registry.ts';

/** What this module's own tools get beside the server's `ToolContext`. */
export interface AiToolExtras {
  deps: AiDeps;
  trust: RunTrust;
  citations: CitationRegistry;
  toolCallId: string;
  /** This execution of the call: `<segment>:<position>:<toolCallId>` (its command step keys). */
  callKey: string;
  /**
   * A deterministic id for a row the call creates (a draft, an event), derived from the server's
   * keyed command id for the call, so a replayed call names the same row and no client can
   * predict it.
   */
  deriveId<P extends IdPrefix>(prefix: P, part: string): Promise<Id<P>>;
}

const extras = new WeakMap<ToolContext, AiToolExtras>();

/** The extras of a tool context this module built (throws for any other). */
export function toolExtras(ctx: ToolContext): AiToolExtras {
  const found = extras.get(ctx);
  if (!found) throw new Error('This tool runs only inside an AI run');
  return found;
}

/** Read tools whose output is the user's own data, not mail or external content. */
export const TRUSTED_OUTPUT_TOOLS: ReadonlySet<string> = new Set(['availability']);

/** Whether running the tool puts untrusted content in the run's context. */
export function untrustedOutput(
  tool: Pick<RegisteredTool, 'key' | 'effect' | 'moduleId'>,
): boolean {
  if (tool.effect !== 'read') return false;
  return !(tool.moduleId === AI_MODULE_ID && TRUSTED_OUTPUT_TOOLS.has(tool.key));
}

export interface ToolSetInput {
  deps: AiDeps;
  ctx: RequestContext;
  run: { id: Id<'run'>; organizationId: Id<'org'>; userId: Id<'usr'> };
  tools: readonly RegisteredTool[];
  trust: RunTrust;
  citations: CitationRegistry;
  /**
   * Which agent call of the run this is (0 for the first, one more per resume): part of every
   * command id, so a resumed segment's calls never collide with an earlier segment's.
   */
  segment: number;
  /**
   * An ask across workspaces: the workspace a call runs in (the workspace of the mail it names),
   * as the run's user there. Default: the run's own (`ctx`).
   */
  workspaceOf?: (
    tool: RegisteredTool,
    input: unknown,
    threadIds: readonly Id<'thr'>[],
  ) => Promise<RequestContext>;
}

const ThreadId = idSchema('thr');
const MessageId = idSchema('msg');
const EventId = idSchema('cev');

/**
 * Tags every object in a result that names a message (`messageId` + `threadId`), a thread
 * (`threadId`) or an event (`eventId`) with its reference tag (`ref: "[m1]"`), so the model can
 * cite it. Only ids of the right shape are tagged; the tool's own access checks decided what it
 * returned.
 */
export function tagCitations(value: unknown, citations: CitationRegistry, depth = 0): unknown {
  if (depth > 8 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => tagCitations(item, citations, depth + 1));
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) {
    out[key] = tagCitations(item, citations, depth + 1);
  }
  let citation: Citation | null = null;
  const thread = ThreadId.safeParse(record.threadId);
  const message = MessageId.safeParse(record.messageId);
  const event = EventId.safeParse(record.eventId);
  if (message.success && thread.success) {
    citation = { kind: 'message', messageId: message.data, threadId: thread.data };
  } else if (thread.success && record.messageId === undefined) {
    citation = { kind: 'thread', threadId: thread.data };
  } else if (event.success) {
    citation = {
      kind: 'event',
      eventId: event.data,
      ...(typeof record.instanceKey === 'string' ? { instanceKey: record.instanceKey } : {}),
    };
  }
  if (citation) out.ref = `[${citations.tag(citation)}]`;
  return out;
}

/** A command outcome as a tool result: applied with its result, or the rejection's code. */
export function commandResult(outcome: CommandOutcome): unknown {
  const response: CommandResponse = outcome.response;
  return response.status === 'applied'
    ? { status: 'applied' }
    : { status: 'rejected', code: response.error.code, message: response.error.message };
}

/** The registered tools as AI SDK tools for one agent call of a run. */
export function buildToolSet(input: ToolSetInput): ToolSet {
  const { deps, ctx, run, trust, citations, segment } = input;
  const services = skillServices(deps);
  const db: Database = deps.database();
  const now = () => new Date(deps.now());
  let position = 0;
  const set: ToolSet = {};
  for (const registered of input.tools) {
    set[registered.key] = tool({
      description: registered.description,
      inputSchema: registered.input,
      execute: async (
        callInput: unknown,
        options: { toolCallId: string; abortSignal?: AbortSignal },
      ) => {
        const call = `${segment}:${position++}:${options.toolCallId}`;
        let issued = 0;
        const threadIds = threadsOfCall(registered, callInput) ?? [];
        const where = input.workspaceOf
          ? await input.workspaceOf(registered, callInput, threadIds)
          : ctx;
        const toolCtx: ToolContext = {
          ...where,
          db,
          runId: run.id,
          signal: options.abortSignal ?? new AbortController().signal,
          runCommand: (request) =>
            issueRunCommand(
              services,
              db,
              { ...run, ruleId: null },
              {
                step: `tool:${call}:${issued++}`,
                type: request.type,
                payload: request.payload,
                ...(request.expectedRevision !== undefined
                  ? { expectedRevision: request.expectedRevision }
                  : {}),
                threadIds,
                mode: 'tool',
                ctx,
                ...(where !== ctx ? { workspace: where } : {}),
              },
              now,
            ),
        };
        // A call run in another workspace (an ask across workspaces) cites mail there.
        const callCitations =
          where.organizationId !== ctx.organizationId
            ? citations.within(where.organizationId)
            : citations;
        extras.set(toolCtx, {
          deps,
          trust,
          citations: callCitations,
          toolCallId: options.toolCallId,
          callKey: call,
          async deriveId(prefix, part) {
            const key = await services.deriveCommandId(
              run.organizationId,
              'run',
              run.id,
              `tool-row:${call}:${part}`,
            );
            return stableId(prefix, `${prefix}:${key}`);
          },
        });
        const output = await registered.run(toolCtx, callInput);
        if (registered.moduleId === AI_MODULE_ID) return output;
        const tagged = tagCitations(output, callCitations);
        if (!untrustedOutput(registered)) return tagged;
        const text = typeof tagged === 'string' ? tagged : JSON.stringify(tagged ?? null);
        return untrustedContent(trust, text, `Result of ${registered.key}`);
      },
    });
  }
  return set;
}
