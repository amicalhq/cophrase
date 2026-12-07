// SPDX-License-Identifier: Apache-2.0

// Several workspaces per server (multi-workspace mode): naming the workspace on a request, the
// errors of resolving it, and the list of the person's workspaces. A workspace is an
// `organization` in the API, as in `workspace.ts`.
import { idSchema } from '@cophrase/ids';
import { z } from 'zod';
import { WorkspaceLogoRead, WorkspaceRole } from './workspace.ts';

// ---------------------------------------------------------------------------------------------
// The workspace on a request

/**
 * Names the workspace a request acts in: `X-CoPhrase-Workspace: <organization id>`. Lowercase
 * here because HTTP header names are case-insensitive and Node reports them lowercase.
 *
 * - `multi` mode: every `/v1` request with an identity names its workspace with this header.
 *   A browser session without it acts in the person's home workspace. A client session without
 *   it answers `workspace_required`.
 * - The named workspace must be one the caller is a member of; otherwise `not_a_member`, with
 *   no hint whether the workspace exists.
 * - A token caller belongs to the workspace its token was made in: no header, or a header
 *   naming that workspace; any other answers `not_a_member`.
 * - `single` mode: the header is optional; when sent it must name the one workspace.
 * - The change feed is per workspace. Server events (`GET /v1/events`) may serve several
 *   workspaces on one stream; each event names its workspace (`ServerEvent.organizationId`).
 */
export const WORKSPACE_HEADER = 'x-cophrase-workspace';

/** The header's value: an organization id. Anything else answers `bad_request`. */
export const WorkspaceHeaderValue = idSchema('org');

/**
 * Why a request's workspace could not be resolved, in `ApiError.details.reason`:
 * `workspace_required` with code `bad_request` (400), `not_a_member` with code `forbidden` (403).
 * Reasons, not new error codes: the response keeps the generic code.
 */
export const WORKSPACE_RESOLUTION_ERRORS = {
  workspace_required: 'bad_request',
  not_a_member: 'forbidden',
} as const;
export const WorkspaceResolutionError = z.enum(['workspace_required', 'not_a_member']);
export type WorkspaceResolutionError = z.infer<typeof WorkspaceResolutionError>;

/**
 * A command whose `CommandRequest.organizationId` differs from the request's workspace is
 * refused with code `conflict` and this reason, so a queued command never replays in another
 * workspace.
 */
export const WORKSPACE_MISMATCH_REASON = 'workspace_mismatch';

// ---------------------------------------------------------------------------------------------
// Workspaces of a person

/**
 * A workspace's kind: lowercase snake_case. Open, so a module can add kinds of its own; code that
 * meets a kind it does not know treats it as an ordinary shared workspace.
 */
export const WORKSPACE_KIND_FORMAT = /^[a-z][a-z0-9_]{0,39}$/;
export const WorkspaceKind = z.string().regex(WORKSPACE_KIND_FORMAT);
export type WorkspaceKind = z.infer<typeof WorkspaceKind>;

/** Made with the account, one per user, deleted only with the account. */
export const PERSONAL_WORKSPACE_KIND = 'personal' satisfies WorkspaceKind;

export const WORKSPACE_NAME_MAX_LENGTH = 80;
export const WorkspaceName = z.string().trim().min(1).max(WORKSPACE_NAME_MAX_LENGTH);

/**
 * Whether a workspace can be used now, as the server's workspace policy reports it (always `ok`
 * on a server without one):
 *
 * - `ok`: no action is refused because of the workspace's state.
 * - `restricted`: the workspace works, but the policy refuses some actions (such as linking a
 *   mailbox); those refusals carry their own reason.
 * - `suspended`: requests in the workspace are refused (`forbidden` with `reason`), except
 *   reading the workspace list, capabilities and session, the event stream, leaving and deleting
 *   the workspace, and what the policy lets through. Clients show it locked.
 */
export const WORKSPACE_ACCESS_STATES = ['ok', 'restricted', 'suspended'] as const;
export const WorkspaceAccessState = z.enum(WORKSPACE_ACCESS_STATES);
export type WorkspaceAccessState = z.infer<typeof WorkspaceAccessState>;

/**
 * A workspace's access. `reason` is the policy's own short code, passed through untouched (empty
 * when `ok`); clients may know some reasons and fall back to the state for the rest. `until`: when
 * the policy expects the state to change, if known. The app itself shows only `suspended` (a lock
 * and a general line); an app extension may show `restricted`, `until` and `reason` through its
 * workspace marks.
 */
export const WorkspaceAccess = z.object({
  state: WorkspaceAccessState,
  reason: z.string().max(64),
  until: z.iso.datetime({ offset: true }).nullable(),
});
export type WorkspaceAccess = z.infer<typeof WorkspaceAccess>;

/** The access of a workspace nothing restricts. */
export const WORKSPACE_ACCESS_OK: WorkspaceAccess = { state: 'ok', reason: '', until: null };

/**
 * One workspace the caller belongs to.
 *
 * - `home`: the caller's own workspace (made with the account; it can't be left or deleted as a
 *   workspace, and it holds the person's UI settings and views). Exactly one entry is the home.
 * - `access`: whether the workspace can be used now (`WorkspaceAccess`).
 */
export const WorkspaceSummary = z.object({
  organization: z.object({
    id: idSchema('org'),
    name: z.string(),
    slug: z.string(),
    /** Its icon (`WorkspaceLogo`); null, left out or not an image: none (its initial shows). */
    logo: WorkspaceLogoRead,
  }),
  home: z.boolean(),
  access: WorkspaceAccess,
  role: WorkspaceRole,
  memberCount: z.number().int().nonnegative(),
});
export type WorkspaceSummary = z.infer<typeof WorkspaceSummary>;

/**
 * `GET /v1/workspaces` (any signed-in person, not tokens): every workspace the caller belongs
 * to, the home first, then by name, each with its access. Clients show every workspace at once;
 * requests name theirs with the workspace header.
 */
export const WorkspacesResponse = z.object({
  workspaces: z.array(WorkspaceSummary),
});
export type WorkspacesResponse = z.infer<typeof WorkspacesResponse>;

/**
 * Refusals that come from the server's workspace policy (creating a workspace, adding a member,
 * linking a mailbox, or a suspended workspace) carry the policy's own reason in
 * `ApiError.details.reason`, passed through as a string. Clients must not assume a closed set.
 */
export const WorkspacePolicyReason = z.string().min(1).max(64);
export type WorkspacePolicyReason = z.infer<typeof WorkspacePolicyReason>;
