// SPDX-License-Identifier: Apache-2.0

// The MCP server's tool set: one catalog served two ways, over Streamable HTTP at `/mcp` (a
// server on a network) and over stdio through the desktop app. Every tool is a read or a command under the signed-in user; no
// tool sends mail. Inputs use JSON-Schema-representable types only (MCP clients see them as JSON
// Schema).
import { z } from 'zod';
import { MAX_TRIAGE_TARGETS } from './mail.ts';
import type { ApiScope } from './api-scopes.ts';

/** An id of `prefix` as a plain string pattern (TypeID: prefix, `_`, 26 base32 characters). */
function mcpId(prefix: string) {
  return z
    .string()
    .regex(new RegExp(`^${prefix}_[0-7][0-9a-hjkmnp-tv-z]{25}$`), `Expected a ${prefix}_ id`);
}

const ThreadId = mcpId('thr');
const LabelId = mcpId('lbl');
const ThreadIds = z.array(ThreadId).min(1).max(MAX_TRIAGE_TARGETS);
const Instant = z.iso.datetime({ offset: true });

/** Threads one search returns at most. */
export const MCP_SEARCH_LIMIT = 20;

/** What a tool does, for MCP tool annotations and the approval policy. */
export type McpToolKind = 'read' | 'write' | 'additive';

export interface McpToolDefinition<S extends z.ZodType = z.ZodType> {
  name: string;
  title: string;
  description: string;
  /** Scopes the caller needs, all of them (an API key also needs `mcp` to reach `/mcp`). */
  scopes: readonly ApiScope[];
  kind: McpToolKind;
  input: S;
}

function defineMcpTool<S extends z.ZodType>(tool: McpToolDefinition<S>): McpToolDefinition<S> {
  return tool;
}

export const MCP_TOOLS = {
  search_mail: defineMcpTool({
    name: 'search_mail',
    title: 'Search mail',
    description:
      'Search the email with keywords and operators (from:, to:, subject:, has:attachment, ' +
      'is:unread, before:YYYY/MM/DD, after:YYYY/MM/DD, "exact phrase", -word to exclude). Every ' +
      'term must match; OR is not supported, so search once per alternative. Returns matching ' +
      'threads, newest first, with their thread ids.',
    scopes: ['read'],
    kind: 'read',
    input: z.strictObject({
      query: z.string().min(1).max(500),
      limit: z.number().int().min(1).max(MCP_SEARCH_LIMIT).optional(),
    }),
  }),
  read_thread: defineMcpTool({
    name: 'read_thread',
    title: 'Read a thread',
    description:
      'Read an email thread by its id: its messages (oldest first) and the labels on it.',
    scopes: ['read'],
    kind: 'read',
    input: z.strictObject({ threadId: ThreadId }),
  }),
  list_labels: defineMcpTool({
    name: 'list_labels',
    title: 'List labels',
    description: 'List the labels label_threads can apply, with their ids.',
    scopes: ['read'],
    kind: 'read',
    input: z.strictObject({}),
  }),
  archive_threads: defineMcpTool({
    name: 'archive_threads',
    title: 'Archive threads',
    description: 'Archive threads (remove them from the Inbox; they stay in All mail).',
    scopes: ['triage'],
    kind: 'write',
    input: z.strictObject({ threadIds: ThreadIds }),
  }),
  label_threads: defineMcpTool({
    name: 'label_threads',
    title: 'Label threads',
    description:
      'Add or remove labels on threads (label ids from list_labels). System folders such as ' +
      'Inbox, Trash or Spam and the mail provider’s own labels cannot be changed.',
    scopes: ['triage'],
    kind: 'write',
    input: z
      .strictObject({
        threadIds: ThreadIds,
        add: z.array(LabelId).max(20).optional(),
        remove: z.array(LabelId).max(20).optional(),
      })
      .refine((v) => (v.add?.length ?? 0) + (v.remove?.length ?? 0) > 0, 'Nothing to change'),
  }),
  mark_read: defineMcpTool({
    name: 'mark_read',
    title: 'Mark read or unread',
    description: 'Mark threads read (read: true) or unread (read: false).',
    scopes: ['triage'],
    kind: 'write',
    input: z.strictObject({ threadIds: ThreadIds, read: z.boolean() }),
  }),
  star_threads: defineMcpTool({
    name: 'star_threads',
    title: 'Star threads',
    description: 'Star threads (starred: true) or remove the star (starred: false).',
    scopes: ['triage'],
    kind: 'write',
    input: z.strictObject({ threadIds: ThreadIds, starred: z.boolean() }),
  }),
  snooze_threads: defineMcpTool({
    name: 'snooze_threads',
    title: 'Snooze threads',
    description: 'Snooze threads until a time (they leave the Inbox and come back then).',
    scopes: ['triage'],
    kind: 'write',
    input: z.strictObject({ threadIds: ThreadIds, until: Instant }),
  }),
  create_draft: defineMcpTool({
    name: 'create_draft',
    title: 'Create a reply draft',
    description:
      'Write a reply to the latest message of a thread as a draft for the user to review and ' +
      'send themselves. Nothing is ever sent. Give only the body as plain text.',
    // It reads the message it answers.
    scopes: ['compose', 'read'],
    kind: 'additive',
    input: z.strictObject({ threadId: ThreadId, text: z.string().min(1).max(20_000) }),
  }),
} as const;

export type McpToolName = keyof typeof MCP_TOOLS;
export const MCP_TOOL_NAMES = Object.keys(MCP_TOOLS) as McpToolName[];

/** The scopes MCP tools use; an MCP grant or key carries a subset. */
export const MCP_TOOL_SCOPES = ['read', 'triage', 'compose'] as const satisfies readonly ApiScope[];
export type McpToolScope = (typeof MCP_TOOL_SCOPES)[number];

/** The tools a caller with `scopes` may call. */
export function mcpToolsFor(scopes: readonly string[]): McpToolName[] {
  return MCP_TOOL_NAMES.filter((name) =>
    MCP_TOOLS[name].scopes.every((scope) => scopes.includes(scope)),
  );
}

export function isMcpToolName(value: string): value is McpToolName {
  return Object.hasOwn(MCP_TOOLS, value);
}

/**
 * The OAuth scopes an MCP client may ask for: the tool scopes, plus `offline_access` for a
 * refresh token. Consent shows them with these lines.
 */
export const MCP_OAUTH_SCOPES = [...MCP_TOOL_SCOPES, 'offline_access'] as const;
export const MCP_OAUTH_SCOPE_DESCRIPTIONS: Record<(typeof MCP_OAUTH_SCOPES)[number], string> = {
  read: 'Search and read your mail and labels',
  triage: 'Archive, label, star, snooze and mark mail read',
  compose: 'Write reply drafts (it can never send them)',
  offline_access: 'Stay connected until you disconnect it',
};

/**
 * One tool call's outcome, as the server's tool runner returns it and the MCP layer turns into a
 * tool result.
 * - `ok`: the result as text. `untrusted`: it carries mail (data, never instructions).
 * - `pending_approval`: the user's approval policy asks first; the call waits in the app's
 *   approvals and runs there once approved.
 * - `refused`: not run (a missing scope, a rejected command, nothing found).
 */
export const McpToolOutcome = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    text: z.string(),
    untrusted: z.boolean(),
    runId: z.string().optional(),
  }),
  z.object({
    status: z.literal('pending_approval'),
    runId: z.string(),
    message: z.string(),
  }),
  z.object({
    status: z.literal('refused'),
    code: z.string(),
    message: z.string(),
  }),
]);
export type McpToolOutcome = z.infer<typeof McpToolOutcome>;

/**
 * `POST /v1/mcp/tools/call` (the desktop app's embedded server only): how the desktop app forwards a local MCP client's
 * call to its embedded server, as the local user. `client` names the approved client (Activity).
 */
export const McpToolCallRequest = z.strictObject({
  name: z.string().min(1).max(64),
  arguments: z.unknown().optional(),
  client: z.strictObject({ id: z.string().min(1).max(64), name: z.string().min(1).max(200) }),
});
export type McpToolCallRequest = z.infer<typeof McpToolCallRequest>;

/** The text shown when the desktop app can't be reached. */
export const MCP_APP_NOT_RUNNING = 'Open CoPhrase: it must be running to use your mail from here.';

/** The protected-resource metadata path (RFC 9728) for the MCP endpoint at `/mcp`. */
export const MCP_PROTECTED_RESOURCE_PATH = '/.well-known/oauth-protected-resource';

/** The longest name an MCP client shows with in a consent prompt. */
export const MAX_SHOWN_CLIENT_NAME = 40;

/**
 * A client's self-chosen name as a prompt may show it: control characters, line breaks and
 * bidirectional overrides removed (they could fake the dialog's text), spaces collapsed, cut to
 * `MAX_SHOWN_CLIENT_NAME` characters.
 */
export function shownClientName(name: string): string {
  const cleaned = name
    .normalize('NFC')
    // eslint-disable-next-line no-control-regex -- removing control characters is the point
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]|\p{Cf}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(cleaned);
  const cut =
    chars.length > MAX_SHOWN_CLIENT_NAME
      ? `${chars.slice(0, MAX_SHOWN_CLIENT_NAME - 1).join('')}…`
      : cleaned;
  return cut || 'Unnamed app';
}

/**
 * What an MCP client's OAuth redirect URI is (RFC 8252):
 * - `web`: `https://` anywhere (a website receives the grant);
 * - `loopback`: `http://` on 127.0.0.1, [::1] or localhost (an app on this computer);
 * - `app`: a private-use scheme in reverse-DNS form (`com.example.agent:/callback`), which only
 *   the app that registered it opens (RFC 8252 section 7.1);
 * - null: anything else, refused at registration. Schemes without a dot include those that
 *   launch a browser (`microsoft-edge:`, `intent:`, `googlechrome:`, `web+…:`), which could hand
 *   the code to any website.
 */
export type McpRedirectKind = 'web' | 'loopback' | 'app';

const PRIVATE_USE_SCHEME = /^[a-z][a-z0-9+.-]*\.[a-z0-9.-]+$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);
/** Never private-use, whatever their shape. */
const REFUSED_SCHEMES = /^(javascript|data|file|blob|about|vbscript|ftp|ws|wss|intent|web\+.*)$/;

export function mcpRedirectKind(uri: string): McpRedirectKind | null {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return null;
  }
  if (url.username || url.password || url.hash) return null;
  const scheme = url.protocol.slice(0, -1).toLowerCase();
  if (scheme === 'https') return url.hostname ? 'web' : null;
  if (scheme === 'http') return LOOPBACK_HOSTS.has(url.hostname.toLowerCase()) ? 'loopback' : null;
  if (REFUSED_SCHEMES.test(scheme) || !PRIVATE_USE_SCHEME.test(scheme)) return null;
  return 'app';
}
