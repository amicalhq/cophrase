// SPDX-License-Identifier: AGPL-3.0-only

// The workspace policy: a host's say over what a workspace may do and whether it can be used. A
// server has one policy; the default allows everything and reports every workspace `ok`.
//
// The server enforces only the access state and passes every `reason` through untouched: the
// reasons are the policy's own short codes, and nothing here knows them.
import type { WorkspaceAccessState } from '@cophrase/contracts';
import type { Executor } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { ServerError } from './errors.ts';

/** A policy's answer to "may this happen?". `reason` goes to the client in the refusal. */
export type PolicyAnswer = { ok: true } | { ok: false; reason: string };

/**
 * A workspace's access as the policy sees it (`WorkspaceAccess` in the contracts, with a `Date`):
 *
 * - `ok`: no restriction.
 * - `restricted`: reported to clients; the policy itself refuses what it restricts through the
 *   other methods.
 * - `suspended`: requests in the workspace are refused during context resolution (`forbidden`
 *   with `reason`), except routes and commands that declare they work while suspended; the
 *   workspace's scheduled work stops.
 *
 * `until`: when the state is expected to change (a restriction turning into a suspension).
 */
export interface WorkspaceAccessAnswer {
  state: WorkspaceAccessState;
  reason: string;
  until?: Date;
}

/** What a host decides about workspaces. Every method reads only. */
export interface WorkspacePolicy {
  /** Whether a mailbox may be linked in `organizationId` now. */
  canLinkMailbox(db: Executor, organizationId: Id<'org'>): Promise<PolicyAnswer>;
  /** Whether the workspace can be used now. */
  access(db: Executor, organizationId: Id<'org'>): Promise<WorkspaceAccessAnswer>;
}

/** The policy of a server without one: everything allowed, every workspace `ok`. */
export const OPEN_WORKSPACE_POLICY: WorkspacePolicy = Object.freeze({
  canLinkMailbox: () => Promise.resolve({ ok: true as const }),
  access: () => Promise.resolve({ state: 'ok' as const, reason: '' }),
});

// The server installs its policy here when it starts and removes it when it closes, so code deep
// in a module (a link, a sync run, a job, which have only an executor) asks the same policy
// without a reference to the server. One policy per process: a second, different one refuses to
// install (several servers in one process, as tests run them, share one or have none).
let installed: { policy: WorkspacePolicy; count: number } | undefined;

/** Called by the server at start with the host's policy; returns the removal for its close. */
export function installWorkspacePolicy(policy: WorkspacePolicy | undefined): () => void {
  if (!policy) return () => {};
  if (installed && installed.policy !== policy) {
    throw new Error('Another workspace policy is installed in this process');
  }
  installed = { policy, count: (installed?.count ?? 0) + 1 };
  let removed = false;
  return () => {
    if (removed || !installed) return;
    removed = true;
    installed.count -= 1;
    if (installed.count <= 0) installed = undefined;
  };
}

/** The installed policy, or the open one. */
export function workspacePolicy(): WorkspacePolicy {
  return installed?.policy ?? OPEN_WORKSPACE_POLICY;
}

/** The workspace's access now (`ok` without a policy). */
export function workspaceAccess(
  db: Executor,
  organizationId: Id<'org'>,
): Promise<WorkspaceAccessAnswer> {
  return workspacePolicy().access(db, organizationId);
}

/** Whether scheduled work (mail sync, push) runs for the workspace: not while it is suspended. */
export async function workspaceRunsScheduledWork(
  db: Executor,
  organizationId: Id<'org'>,
): Promise<boolean> {
  return (await workspaceAccess(db, organizationId)).state !== 'suspended';
}

/**
 * The workspaces of `organizationIds` that aren't suspended, in order: what a request covering
 * several workspaces (an MCP grant's search) fans out over.
 */
export async function usableWorkspaces(
  db: Executor,
  organizationIds: readonly Id<'org'>[],
): Promise<Id<'org'>[]> {
  const usable: Id<'org'>[] = [];
  for (const organizationId of organizationIds) {
    if (await workspaceRunsScheduledWork(db, organizationId)) usable.push(organizationId);
  }
  return usable;
}

/** The refusal of a request in a suspended workspace: `forbidden`, the policy's reason. */
export function workspaceSuspendedError(answer: WorkspaceAccessAnswer): ServerError {
  return new ServerError('forbidden', 'This workspace is suspended', {
    reason: answer.reason || 'suspended',
    access: 'suspended',
  });
}

/** Refuses (`forbidden`) when the workspace is suspended. */
export async function assertWorkspaceUsable(
  db: Executor,
  organizationId: Id<'org'>,
): Promise<void> {
  const answer = await workspaceAccess(db, organizationId);
  if (answer.state === 'suspended') throw workspaceSuspendedError(answer);
}

/**
 * Refuses a policy's "no" with `capability_unavailable` and its reason, passed through. Every
 * policy check that can refuse answers this way.
 */
export function assertPolicyAllows(answer: PolicyAnswer, message: string): void {
  if (answer.ok) return;
  throw new ServerError('capability_unavailable', message, { reason: answer.reason });
}
