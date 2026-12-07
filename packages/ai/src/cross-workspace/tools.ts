// SPDX-License-Identifier: AGPL-3.0-only

// The tools of an ask across workspaces: the skill's registry tools, with `search_mail` searching
// every reachable workspace and `list_labels` listing each workspace's labels (retrieval.ts), and
// every other call run in the workspace of the mail it names, as the user there, its commands
// issued in that workspace. A call naming threads of more than one workspace is refused.
// Not offered: `send_draft` (a draft is sent from its own workspace) and `run_skill` (a skill
// reads one workspace's mail).
import { ServerError, type RequestContext } from '@cophrase/server';
import type { ToolSet } from 'ai';
import { idSchema, type Id } from '@cophrase/ids';
import { toThreadSummary } from '@cophrase/mail';
import type { AiDeps } from '../contribution.ts';
import { AI_MODULE_ID } from '../ids.ts';
import { untrustedContent, type RunTrust } from '../runtime/budget.ts';
import type { CitationRegistry } from '../skills/context.ts';
import { hasOrOperator, listLabelsTool, searchMailTool, SEND_DRAFT_TOOL } from '../tools/mail.ts';
import type { RegisteredTool } from '../tools/registry.ts';
import { buildToolSet, toolExtras } from '../tools/toolset.ts';
import {
  labelsAcrossWorkspaces,
  searchAcrossWorkspaces,
  workspaceOfMessage,
  workspaceOfThreads,
  type AskSource,
} from './retrieval.ts';

/** Tools never offered to an ask across workspaces. */
export const CROSS_WORKSPACE_EXCLUDED_TOOLS: ReadonlySet<string> = new Set([
  SEND_DRAFT_TOOL,
  'run_skill',
]);

const MessageId = idSchema('msg');

function person(address: { name?: string | null; email: string } | null | undefined): string {
  if (!address) return 'unknown sender';
  return address.name ? `${address.name} <${address.email}>` : address.email;
}

/** `search_mail` over every reachable workspace (same key, input and output shape). */
export function crossSearchMailTool(
  deps: AiDeps,
  contexts: readonly RequestContext[],
  askSource: AskSource | null,
): RegisteredTool {
  return {
    ...searchMailTool,
    moduleId: AI_MODULE_ID,
    async run(ctx, raw) {
      const input = raw as { query: string; limit?: number };
      if (hasOrOperator(input.query)) {
        return {
          status: 'rejected',
          code: 'unsupported_query',
          message: 'OR is not supported: every term must match. Search once per alternative.',
        };
      }
      const { trust, citations } = toolExtras(ctx);
      const hits = await searchAcrossWorkspaces(deps, ctx.db, contexts, {
        query: input.query,
        limit: input.limit ?? 10,
        runId: ctx.runId,
        signal: ctx.signal,
        askSource,
      });
      if (hits.length === 0) return `No threads match "${input.query}".`;
      return hits
        .map(({ ctx: where, thread }) => {
          const summary = toThreadSummary(thread);
          const tag = citations.tag({
            kind: 'thread',
            threadId: summary.id,
            organizationId: where.organizationId,
          });
          return `[${tag}] ${untrustedContent(
            trust,
            summary.snippet,
            `Thread ${summary.id} · ${summary.lastMessageAt} · ` +
              `${summary.participants.map(person).join(', ')} · Subject: ${summary.subject}`,
          )}`;
        })
        .join('\n\n');
    },
  };
}

/** `list_labels` over every reachable workspace, grouped by workspace. */
export function crossListLabelsTool(contexts: readonly RequestContext[]): RegisteredTool {
  return {
    ...listLabelsTool,
    moduleId: AI_MODULE_ID,
    description:
      "List the user's CoPhrase labels (the ones label_thread can apply), with their ids, " +
      'grouped by workspace. A label applies only to threads of its own workspace.',
    async run(ctx) {
      const { trust } = toolExtras(ctx);
      const groups = await labelsAcrossWorkspaces(ctx.db, contexts);
      const text = groups
        .filter((group) => group.labels.length > 0)
        .map(
          (group, index) =>
            `Workspace ${index + 1}:\n` +
            group.labels.map((label) => `${label.name} (${label.id})`).join('\n'),
        )
        .join('\n\n');
      if (!text) return 'The user has no labels.';
      return untrustedContent(trust, text, 'Labels');
    },
  };
}

export interface CrossToolSetInput {
  deps: AiDeps;
  /** The home's context (the run's workspace), first in `contexts`. */
  home: RequestContext;
  contexts: readonly RequestContext[];
  runId: Id<'run'>;
  /** The skill's registry tools (already picked for it). */
  tools: readonly RegisteredTool[];
  trust: RunTrust;
  citations: CitationRegistry;
  segment: number;
  /** The source row that answers the ask (null: the user's own key). */
  askSource: AskSource | null;
}

/** The workspace a call runs in: that of the mail it names, else the home. */
export function crossWorkspaceRouter(
  deps: AiDeps,
  home: RequestContext,
  contexts: readonly RequestContext[],
) {
  return async (
    _tool: RegisteredTool,
    input: unknown,
    threadIds: readonly Id<'thr'>[],
  ): Promise<RequestContext> => {
    const db = deps.database();
    if (threadIds.length > 0) {
      const found = await workspaceOfThreads(db, contexts, threadIds);
      if (found) return found;
      if (threadIds.length > 1) {
        // Threads of several workspaces (or unknown ones) in one call: one workspace per call.
        throw new ServerError('bad_request', 'Act on the threads of one workspace at a time');
      }
      return home;
    }
    const messageId = MessageId.safeParse((input as { messageId?: unknown } | null)?.messageId);
    if (messageId.success) return (await workspaceOfMessage(db, contexts, messageId.data)) ?? home;
    return home;
  };
}

/** The registry tools an ask across workspaces offers (see the header), before replacements. */
export function crossWorkspaceTools(tools: readonly RegisteredTool[]): RegisteredTool[] {
  return tools.filter((tool) => !CROSS_WORKSPACE_EXCLUDED_TOOLS.has(tool.key));
}

/** The AI SDK tools of one agent call of an ask across workspaces. */
export function crossWorkspaceToolSet(input: CrossToolSetInput): ToolSet {
  const tools = crossWorkspaceTools(input.tools).map((tool) => {
    if (tool.moduleId !== AI_MODULE_ID) return tool;
    if (tool.key === searchMailTool.key) {
      return crossSearchMailTool(input.deps, input.contexts, input.askSource);
    }
    if (tool.key === listLabelsTool.key) return crossListLabelsTool(input.contexts);
    return tool;
  });
  return buildToolSet({
    deps: input.deps,
    ctx: input.home,
    run: { id: input.runId, organizationId: input.home.organizationId, userId: input.home.userId },
    tools,
    trust: input.trust,
    citations: input.citations,
    segment: input.segment,
    workspaceOf: crossWorkspaceRouter(input.deps, input.home, input.contexts),
  });
}
