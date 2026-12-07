// SPDX-License-Identifier: Apache-2.0

// API scopes: what a token caller may do. Every route and command declares the scope it needs
// (or that only a person may use it), and the API reference lists them. The MCP tools declare
// theirs too (`MCP_TOOL_SCOPES`). Token callers exist when the server's identity provider
// resolves them.
import { z } from 'zod';

/**
 * What a token caller may do. Each route and command declares the one scope it needs
 * (reads included); a token passes only with that scope. Scopes don't imply each other.
 * - `read`: reads (threads, search, settings, the change feed and snapshots).
 * - `triage`: acting on mail (archive, labels, read state, snooze, undo).
 * - `compose`: drafts and attachments.
 * - `send`: sending a draft, and undoing a send.
 * - `settings`: the user's own settings, labels, views, rules, automations, skills, webhooks.
 * - `mcp`: the MCP server at `/mcp` only; never the rest of the API.
 */
export const API_SCOPES = ['read', 'triage', 'compose', 'send', 'settings', 'mcp'] as const;
export const ApiScope = z.enum(API_SCOPES);
export type ApiScope = z.infer<typeof ApiScope>;

/**
 * The declaration of a route or command no token may use, whatever its scopes: only a person
 * signed in (the local identity, a browser session or a client session). The caller's own
 * account and workspace administration declare it.
 */
export const PERSON_ONLY = 'person';

/**
 * What a route or command declares: the scope a token needs, several scopes it needs all of
 * (an automation acts on mail, so it needs what its actions need), or `person` (never a token).
 */
export const RequiredScope = z.union([
  ApiScope,
  z.array(ApiScope).min(1).readonly(),
  z.literal(PERSON_ONLY),
]);
export type RequiredScope = z.infer<typeof RequiredScope>;

/** One line per scope, for the API reference and any screen that lists scopes. */
export const API_SCOPE_DESCRIPTIONS: Record<ApiScope, string> = {
  read: 'Read mail, search, settings and the change feed',
  triage: 'Archive, label, mark read, snooze and undo',
  compose: 'Create and edit drafts and attachments',
  send: 'Send drafts and undo a send',
  settings: 'Change your settings, labels, views, rules, automations, skills and webhooks',
  mcp: 'Use the MCP server (/mcp) only',
};
