// SPDX-License-Identifier: AGPL-3.0-only

// Mail tools: typed wrappers over mail's read APIs and commands, declared by this module on the
// mail module's behalf (mail never depends on the ai module, and its results must be wrapped as
// untrusted data with reference tags, which only this module knows how to do). They run as the
// invoking user: reads check access like the mail routes (`threadDetail`, `readableMessage`,
// `accessibleMailboxes`), and writes are ordinary mail commands issued through the run.
//
// No tool deletes, trashes, moves to spam, stars or forwards. `label_thread` changes only app
// labels the user may apply (their own and the organization's, which stay local): never a
// provider label (system folders such as Inbox, Trash, Spam or Important, categories, or the
// provider's user labels), so a label change can never stand in for a move, and AI never writes
// to the provider's labels (the same rule as the labeling pass's `set_app_labels`).
import { organizationScope, type ScopeOrganizationId } from '@cophrase/db';
import { MAX_TRIAGE_TARGETS } from '@cophrase/contracts';
import type { Executor } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { toolId } from './schema.ts';
import {
  accessibleMailboxes,
  parseSearchQuery,
  readableMessage,
  searchLocal,
  threadDetail,
  toThreadSummary,
} from '@cophrase/mail';
import { labels, messageBodies, messages, threads, threadStates } from '@cophrase/mail/schema';
import { defineTool, ServerError, type ModuleTool, type ToolContext } from '@cophrase/server';
import { and, asc, desc, eq, inArray, isNull, or } from 'drizzle-orm';
import { z } from 'zod';
import type { AiDeps } from '../contribution.ts';
import { reciprocalRankFusion, semanticThreads, type SemanticHit } from '../embeddings/search.ts';
import { bodyText, fitThreadContext, untrustedContent } from '../runtime/budget.ts';
import { aiDraftHtml, draftPreview } from './draft-preview.ts';
import { loadRun, updateRun } from '../runs/lifecycle.ts';
import { stepsOf } from '../runs/steps.ts';
import { commandResult, toolExtras } from './toolset.ts';

/** Mail text one tool result carries (tokens), and per message. */
export const TOOL_MAIL_TOKENS = 6_000;
export const TOOL_MESSAGE_TOKENS = 2_000;
/** Threads one search returns at most. */
export const SEARCH_TOOL_LIMIT = 20;

const ThreadId = toolId('thr');
const MessageId = toolId('msg');
const LabelId = toolId('lbl');
const ThreadIds = z.array(ThreadId).min(1).max(MAX_TRIAGE_TARGETS);
const Instant = z.iso.datetime({ offset: true });

type MessageRow = typeof messages.$inferSelect;

function person(address: { name?: string | null; email: string } | null | undefined): string {
  if (!address) return 'unknown sender';
  return address.name ? `${address.name} <${address.email}>` : address.email;
}

async function bodiesOf(
  db: Executor,
  organizationId: ScopeOrganizationId,
  rows: readonly MessageRow[],
): Promise<Map<Id<'msg'>, { text: string | null; html: string | null }>> {
  if (rows.length === 0) return new Map();
  const bodies = await db
    .select({
      messageId: messageBodies.messageId,
      text: messageBodies.text,
      html: messageBodies.html,
    })
    .from(messageBodies)
    .where(
      organizationScope(organizationId).where(
        messageBodies,
        inArray(
          messageBodies.messageId,
          rows.map((row) => row.id),
        ),
      ),
    );
  return new Map(bodies.map((b) => [b.messageId, { text: b.text, html: b.html }]));
}

/** Messages as untrusted blocks with reference tags, newest kept within the tool budget. */
async function messageBlocks(ctx: ToolContext, rows: readonly MessageRow[]): Promise<string[]> {
  const { trust, citations } = toolExtras(ctx);
  const bodies = await bodiesOf(ctx.db, ctx.organizationId, rows);
  const fitted = fitThreadContext(
    rows.map((row) => {
      const text = bodyText(bodies.get(row.id) ?? {}, TOOL_MESSAGE_TOKENS);
      return {
        label:
          `Message ${row.id} · From: ${person(row.addresses.from)} · ` +
          `${row.internalDate.toISOString()} · Subject: ${row.subject}` +
          (text ? '' : ' · Content: preview only, the full message is not available'),
        text: text || row.snippet,
      };
    }),
    { perMessage: TOOL_MESSAGE_TOKENS, total: TOOL_MAIL_TOKENS },
  );
  const kept = rows.slice(rows.length - fitted.messages.length);
  const blocks = kept.map((row, index) => {
    const entry = fitted.messages[index]!;
    const tag = row.threadId
      ? `[${citations.tag({ kind: 'message', messageId: row.id, threadId: row.threadId })}] `
      : '';
    const cut = entry.text.endsWith('…') ? ' · Content: truncated' : '';
    return `${tag}${untrustedContent(trust, entry.text, `${entry.label}${cut}`)}`;
  });
  if (fitted.dropped > 0) blocks.unshift(`${fitted.dropped} earlier messages were left out.`);
  return blocks;
}

/**
 * Names of a thread's labels: only labels of the caller's workspace, of the thread's mailbox or
 * app labels (no mailbox), so a stale or foreign id names nothing.
 */
async function labelNames(
  db: Executor,
  scope: { organizationId: ScopeOrganizationId; mailboxId: Id<'mbx'> },
  ids: readonly Id<'lbl'>[],
): Promise<{ id: Id<'lbl'>; name: string }[]> {
  if (ids.length === 0) return [];
  return db
    .select({ id: labels.id, name: labels.name })
    .from(labels)
    .where(
      organizationScope(scope.organizationId).where(
        labels,
        inArray(labels.id, [...ids]),
        or(eq(labels.mailboxId, scope.mailboxId), isNull(labels.mailboxId)),
      ),
    );
}

/** A bare `OR` (or `|`) between terms, outside quotes: a Gmail operator local search lacks. */
export function hasOrOperator(query: string): boolean {
  const unquoted = query.replace(/"[^"]*"?/g, ' ');
  return /(^|\s)(OR|\|)(\s|$)/.test(unquoted);
}

/**
 * The semantic half of `search_mail`, never failing the search: any error (a failed query, a
 * database without the vector extension's settings) is recorded on the run as a code-only step
 * and the search goes on with keyword results.
 */
async function semanticOrNull(
  ctx: ToolContext,
  deps: AiDeps,
  words: string,
  mailboxIds: readonly Id<'mbx'>[],
): Promise<SemanticHit[] | null> {
  try {
    return await semanticThreads(
      deps,
      ctx.db,
      {
        organizationId: ctx.organizationId,
        userId: ctx.userId,
        deployment: ctx.deployment,
        runId: ctx.runId,
        signal: ctx.signal,
      },
      words,
      mailboxIds,
    );
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    const code = (error as { code?: unknown }).code;
    await updateRun(
      ctx.db,
      { organizationId: ctx.organizationId, userId: ctx.userId },
      ctx.runId,
      {
        steps: [
          {
            kind: 'semantic_search_failed',
            code: typeof code === 'string' && /^[\w.-]{1,40}$/.test(code) ? code : 'error',
            at: new Date(deps.now()).toISOString(),
          },
        ],
      },
      new Date(deps.now()),
    ).catch(() => false);
    return null;
  }
}

export const searchMailTool = defineTool({
  key: 'search_mail',
  effect: 'read',
  threadScoped: false,
  description:
    "Search the user's email with keywords and operators (from:, to:, subject:, has:attachment, " +
    'is:unread, before:YYYY/MM/DD, after:YYYY/MM/DD, "exact phrase", -word to exclude). Every ' +
    'term must match (AND); OR and parentheses are not supported, so search once per ' +
    'alternative. Use few, distinctive words. Returns matching threads, newest first, with ' +
    'their thread ids.',
  input: z.strictObject({
    query: z.string().min(1).max(500),
    limit: z.number().int().min(1).max(SEARCH_TOOL_LIMIT).optional(),
  }),
  async run(ctx, input) {
    if (hasOrOperator(input.query)) {
      return {
        status: 'rejected',
        code: 'unsupported_query',
        message: 'OR is not supported: every term must match. Search once per alternative.',
      };
    }
    const { deps, trust, citations } = toolExtras(ctx);
    const mailboxIds = (await accessibleMailboxes(ctx, ctx.db, { right: 'read' })).map(
      (mailbox) => mailbox.id,
    );
    const limit = input.limit ?? 10;
    const parsed = parseSearchQuery(input.query);
    const result = await searchLocal(
      ctx.db,
      parsed,
      { organizationId: ctx.organizationId, mailboxIds },
      undefined,
      limit,
    );
    let rows = result.threads.slice(0, limit);
    // Hybrid with semantic search (when the user turned it on): plain words only; operators and
    // exclusions are exact intents and stay keyword-only.
    const words = parsed.clauses.every((clause) => clause.kind === 'text' && !clause.negated)
      ? parsed.clauses.map((clause) => clause.value as string).join(' ')
      : '';
    const semantic = words ? await semanticOrNull(ctx, deps, words, mailboxIds) : null;
    if (semantic && semantic.length > 0) {
      const byId = new Map(rows.map((row) => [row.id, row]));
      const merged = reciprocalRankFusion([
        rows.map((row) => row.id),
        semantic.map((hit) => hit.threadId),
      ]).slice(0, limit);
      const missing = merged.filter((id) => !byId.has(id));
      if (missing.length > 0) {
        const extra = await ctx.db
          .select()
          .from(threads)
          .where(
            organizationScope(ctx).where(
              threads,
              and(inArray(threads.id, missing), inArray(threads.mailboxId, mailboxIds)),
            ),
          );
        for (const row of extra) byId.set(row.id, row);
      }
      rows = merged.flatMap((id) => {
        const row = byId.get(id);
        return row ? [row] : [];
      });
    }
    const summaries = rows.map(toThreadSummary);
    if (summaries.length === 0) return `No threads match "${input.query}".`;
    return summaries
      .map((summary) => {
        const tag = citations.tag({ kind: 'thread', threadId: summary.id });
        return `[${tag}] ${untrustedContent(
          trust,
          summary.snippet,
          `Thread ${summary.id} · ${summary.lastMessageAt} · ` +
            `${summary.participants.map(person).join(', ')} · Subject: ${summary.subject}`,
        )}`;
      })
      .join('\n\n');
  },
});

export const getThreadTool = defineTool({
  key: 'get_thread',
  effect: 'read',
  threadScoped: true,
  description: 'Read an email thread by its id: its messages (oldest first) and the labels on it.',
  input: z.strictObject({ threadId: ThreadId }),
  threadOf: (input) => input.threadId,
  async run(ctx, input) {
    const { trust, citations } = toolExtras(ctx);
    const detail = await threadDetail(ctx, ctx.db, input.threadId);
    const visible = detail.messages.filter((m) => !m.draft).map((m) => m.id);
    const rows =
      visible.length === 0
        ? []
        : await ctx.db
            .select()
            .from(messages)
            .where(
              organizationScope(ctx).where(
                messages,
                and(inArray(messages.id, visible), isNull(messages.deletedAt)),
              ),
            )
            .orderBy(asc(messages.internalDate), asc(messages.id));
    const tag = citations.tag({ kind: 'thread', threadId: input.threadId });
    const names = await labelNames(
      ctx.db,
      { organizationId: ctx.organizationId, mailboxId: detail.thread.mailboxId },
      detail.thread.labelIds,
    );
    return [
      `[${tag}] ${untrustedContent(
        trust,
        names.map((l) => `${l.name} (${l.id})`).join(', ') || 'none',
        `Thread ${input.threadId} · Subject: ${detail.thread.subject} · Labels`,
      )}`,
      ...(await messageBlocks(ctx, rows)),
    ].join('\n\n');
  },
});

export const getMessageTool = defineTool({
  key: 'get_message',
  effect: 'read',
  threadScoped: false,
  description: 'Read one email message by its id.',
  input: z.strictObject({ messageId: MessageId }),
  async run(ctx, input) {
    const message = await readableMessage(ctx, ctx.db, input.messageId);
    return (await messageBlocks(ctx, [message])).join('\n\n');
  },
});

export const listLabelsTool = defineTool({
  key: 'list_labels',
  effect: 'read',
  threadScoped: false,
  description: "List the user's CoPhrase labels (the ones label_thread can apply), with their ids.",
  input: z.strictObject({}),
  async run(ctx) {
    const { trust } = toolExtras(ctx);
    const rows = await ctx.db
      .select({ id: labels.id, name: labels.name })
      .from(labels)
      .where(organizationScope(ctx).where(labels, applicableLabels(ctx)))
      .orderBy(asc(labels.name))
      .limit(500);
    if (rows.length === 0) return 'The user has no labels.';
    // Label names may come from the provider or from shared labels: data, not instructions.
    return untrustedContent(
      trust,
      rows.map((row) => `${row.name} (${row.id})`).join('\n'),
      'Labels',
    );
  },
});

/** App labels `ctx`'s user may apply: their own and the organization's (never a provider's). */
function applicableLabels(ctx: ToolContext) {
  return and(
    eq(labels.organizationId, ctx.organizationId),
    eq(labels.source, 'app'),
    isNull(labels.systemId),
    or(
      and(eq(labels.ownerType, 'user'), eq(labels.ownerId, ctx.userId)),
      and(eq(labels.ownerType, 'organization'), eq(labels.ownerId, ctx.organizationId)),
    ),
  );
}

/** The newest live, non-draft message of a thread the user can read. */
async function latestMessage(ctx: ToolContext, threadId: Id<'thr'>): Promise<MessageRow> {
  const detail = await threadDetail(ctx, ctx.db, threadId);
  const visible = detail.messages.filter((m) => !m.draft).map((m) => m.id);
  const [row] =
    visible.length === 0
      ? []
      : await ctx.db
          .select()
          .from(messages)
          .where(
            organizationScope(ctx).where(
              messages,
              and(inArray(messages.id, visible), isNull(messages.deletedAt)),
            ),
          )
          .orderBy(desc(messages.internalDate), desc(messages.id))
          .limit(1);
  if (!row) throw new ServerError('not_found', 'The thread has no message to reply to');
  return row;
}

export const createDraftTool = defineTool({
  key: 'create_draft',
  effect: 'additive',
  threadScoped: true,
  description:
    'Write a reply to the latest message of a thread as a draft for the user to review. It is ' +
    'never sent by this tool. Give only the body as plain text.',
  input: z.strictObject({ threadId: ThreadId, text: z.string().min(1).max(20_000) }),
  threadOf: (input) => input.threadId,
  async run(ctx, input) {
    const parent = await latestMessage(ctx, input.threadId);
    const draftId = await toolExtras(ctx).deriveId('drf', 'draft');
    const created = await ctx.runCommand({
      type: 'mail.draft.create',
      payload: { id: draftId, kind: 'reply', parentMessageId: parent.id },
    });
    if (created.response.status !== 'applied') return commandResult(created);
    const revision = (created.response.result as { draft: { revision: number } }).draft.revision;
    const saved = await ctx.runCommand({
      type: 'mail.draft.save',
      payload: {
        id: draftId,
        patch: { body: { doc: null, html: aiDraftHtml(input.text), text: input.text } },
      },
      expectedRevision: revision,
    });
    if (saved.response.status !== 'applied') return commandResult(saved);
    return { status: 'applied', draftId, threadId: input.threadId };
  },
});

export const setReminderTool = defineTool({
  key: 'set_reminder',
  effect: 'additive',
  threadScoped: true,
  description:
    'Return a thread to the Inbox at a time (a follow-up reminder); with ifNoReply it is cleared ' +
    'when someone replies first. A thread that already has a reminder keeps it.',
  input: z.strictObject({ threadId: ThreadId, at: Instant, ifNoReply: z.boolean().optional() }),
  threadOf: (input) => input.threadId,
  async run(ctx, input) {
    // Additive only while it adds: moving or replacing a reminder the thread already has would
    // be a change, which this tool never makes (the user changes it themselves).
    const [state] = await ctx.db
      .select({ remindAt: threadStates.remindAt })
      .from(threadStates)
      .where(
        organizationScope(ctx.organizationId).where(
          threadStates,
          eq(threadStates.userId, ctx.userId),
          eq(threadStates.threadId, input.threadId),
        ),
      );
    if (state?.remindAt) {
      return {
        status: 'rejected',
        code: 'reminder_exists',
        message: 'The thread already has a reminder; only the user can change it.',
      };
    }
    return commandResult(
      await ctx.runCommand({
        type: 'mail.thread.set_reminder',
        payload: {
          threadId: input.threadId,
          at: input.at,
          ...(input.ifNoReply !== undefined ? { ifNoReply: input.ifNoReply } : {}),
        },
      }),
    );
  },
});

export const labelThreadTool = defineTool({
  key: 'label_thread',
  effect: 'write',
  threadScoped: true,
  description:
    "Add or remove the user's CoPhrase labels on threads (label ids from list_labels). " +
    'Provider labels and system folders such as Inbox, Trash or Spam cannot be changed with ' +
    'this tool.',
  input: z
    .strictObject({
      threadIds: ThreadIds,
      add: z.array(LabelId).max(20).optional(),
      remove: z.array(LabelId).max(20).optional(),
    })
    .refine((v) => (v.add?.length ?? 0) + (v.remove?.length ?? 0) > 0, 'Nothing to change'),
  threadOf: (input) => input.threadIds,
  async run(ctx, input) {
    const ids = [...new Set([...(input.add ?? []), ...(input.remove ?? [])])];
    const rows = await ctx.db
      .select({ id: labels.id })
      .from(labels)
      .where(
        organizationScope(ctx).where(labels, and(applicableLabels(ctx), inArray(labels.id, ids))),
      );
    if (rows.length !== ids.length) {
      return {
        status: 'rejected',
        code: 'forbidden',
        message: "Only the user's CoPhrase labels can be changed with this tool",
      };
    }
    return commandResult(
      await ctx.runCommand({
        type: 'mail.thread.set_labels',
        payload: { threadIds: input.threadIds, add: input.add ?? [], remove: input.remove ?? [] },
      }),
    );
  },
});

export const archiveThreadTool = defineTool({
  key: 'archive_thread',
  effect: 'write',
  threadScoped: true,
  description: 'Archive threads (remove them from the Inbox; they stay in All mail).',
  input: z.strictObject({ threadIds: ThreadIds }),
  threadOf: (input) => input.threadIds,
  async run(ctx, input) {
    return commandResult(
      await ctx.runCommand({
        type: 'mail.thread.archive',
        payload: { threadIds: input.threadIds, archived: true },
      }),
    );
  },
});

export const snoozeThreadTool = defineTool({
  key: 'snooze_thread',
  effect: 'write',
  threadScoped: true,
  description: 'Snooze threads until a time (they leave the Inbox and come back then).',
  input: z.strictObject({ threadIds: ThreadIds, until: Instant }),
  threadOf: (input) => input.threadIds,
  async run(ctx, input) {
    return commandResult(
      await ctx.runCommand({
        type: 'mail.thread.snooze',
        payload: { threadIds: input.threadIds, until: input.until },
      }),
    );
  },
});

export const markReadTool = defineTool({
  key: 'mark_read',
  effect: 'write',
  threadScoped: true,
  description: 'Mark threads read or unread.',
  input: z.strictObject({ threadIds: ThreadIds, read: z.boolean() }),
  threadOf: (input) => input.threadIds,
  async run(ctx, input) {
    return commandResult(
      await ctx.runCommand({
        type: 'mail.thread.set_read',
        payload: { threadIds: input.threadIds, read: input.read },
      }),
    );
  },
});

export const SEND_DRAFT_TOOL = 'send_draft';

const DRAFT_CHANGED = {
  status: 'rejected',
  code: 'draft_changed',
  message:
    'The draft changed after the user approved sending it, so it was not sent. Call send_draft ' +
    'again to ask the user about the draft as it is now.',
} as const;

const NEEDS_MANUAL_SEND = {
  status: 'rejected',
  code: 'needs_manual_send',
  message:
    'Only plain-text drafts that fit in the approval can be sent for the user. This draft was ' +
    'not sent; the user can send it from the composer.',
} as const;

const NOT_APPROVED = {
  status: 'rejected',
  code: 'not_approved',
  message: 'The user has not approved sending this draft.',
} as const;

/** The tool call id in a tool command's step key (`command:tool:<segment>:<position>:<id>:<n>`). */
function toolCallIdOfStep(key: string): string | null {
  const match = /^command:tool:\d+:\d+:(.*):\d+$/.exec(key);
  return match ? match[1]! : null;
}

/**
 * The approval the user gave for this exact call (by tool call id) and the draft content it
 * showed, or null. A send runs only with one: the policy always asks for `send`, and the
 * approval holds for the content it showed. One approval, one send: approvals for a tool call
 * id are used up by the sends already issued under that id (by other executions than this one,
 * whose retry replays its own command), so a call the model repeats needs a new approval.
 */
async function approvedPreview(
  ctx: ToolContext,
  toolCallId: string,
  callKey: string,
  draftId: Id<'drf'>,
) {
  const run = await loadRun(ctx.db, ctx, ctx.runId);
  if (!run) return null;
  const approved = new Set(
    stepsOf(run, 'decision')
      .filter((d) => d.approve)
      .map((d) => d.callId),
  );
  const approvals = stepsOf(run, 'approval').filter(
    (a) => a.toolCallId === toolCallId && approved.has(a.callId),
  );
  const sends = stepsOf(run, 'command').filter(
    (c) =>
      c.type === 'mail.draft.send' &&
      toolCallIdOfStep(c.key) === toolCallId &&
      !c.key.startsWith(`command:tool:${callKey}:`),
  );
  if (approvals.length <= sends.length) return null;
  // The newest one: a tool call id is the model's, so an earlier approval may share it.
  const preview = approvals.at(-1)?.preview;
  return preview?.kind === 'draft' && preview.draftId === draftId ? preview : null;
}

export const sendDraftTool = defineTool({
  key: SEND_DRAFT_TOOL,
  effect: 'send',
  threadScoped: false,
  description: "Send one of the user's drafts. The user always confirms first.",
  input: z.strictObject({ draftId: toolId('drf') }),
  async run(ctx, input) {
    const extras = toolExtras(ctx);
    const now = await draftPreview(ctx.db, ctx, input.draftId, null);
    if (!now) {
      return { status: 'rejected', code: 'not_found', message: 'There is no such draft.' };
    }
    // Rich HTML or text too long to show: never sent for the model, approved or not (the
    // policy does not ask the user about such a draft, see policy/agent.ts).
    if (now.needsManualSend) return NEEDS_MANUAL_SEND;
    const approved = await approvedPreview(ctx, extras.toolCallId, extras.callKey, input.draftId);
    if (!approved) return NOT_APPROVED;
    // The content now must be the content the user saw; the send command checks the revision
    // again under its lock, so an edit racing this check is refused too.
    if (
      now.editedRevision !== approved.editedRevision ||
      now.contentHash !== approved.contentHash ||
      approved.needsManualSend
    ) {
      return DRAFT_CHANGED;
    }
    const outcome = await ctx.runCommand({
      type: 'mail.draft.send',
      payload: { id: input.draftId },
      expectedRevision: approved.editedRevision,
    });
    if (
      outcome.response.status === 'rejected' &&
      outcome.response.error.code === 'revision_mismatch'
    ) {
      return DRAFT_CHANGED;
    }
    return commandResult(outcome);
  },
});

/** The mail tools, in the order the model sees them. */
export const MAIL_TOOLS: readonly ModuleTool[] = [
  searchMailTool,
  getThreadTool,
  getMessageTool,
  listLabelsTool,
  createDraftTool,
  setReminderTool,
  labelThreadTool,
  archiveThreadTool,
  snoozeThreadTool,
  markReadTool,
  sendDraftTool,
];
