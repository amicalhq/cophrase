// SPDX-License-Identifier: AGPL-3.0-only

// Workspace limits: bounds a host may set on a workspace, checked where the work starts (linking
// a mailbox, the indexing window, the mailbox sync). A host that sets them supplies a source;
// without one there are none.
import type { Executor, ScopeOrganizationId } from '@cophrase/db';

/**
 * `null` means no limit. Grows by optional or nullable fields only (a source that doesn't know a
 * field leaves it out, which means no limit); every refusal at a limit is
 * `capability_unavailable` with `details.reason` `limit_reached`.
 */
export interface WorkspaceLimits {
  /** Linked mailboxes per user. Over it, linking is refused and the newest extra ones pause. */
  mailboxesPerUser: number | null;
  /** How far back a newly linked mailbox is indexed, in days. */
  searchWindowDays: number | null;
  /**
   * Days a mailbox may wait in `reconnect_required` (its access was revoked or no longer works)
   * before its data is purged. Absent or null: never.
   */
  reconnectPurgeAfterDays?: number | null;
  /**
   * Optional features a module offers, by that module's own key. Core modules gate none; a
   * module that gates one checks it with `featureAllowed` and refuses the feature's commands
   * when it is `false` (absent or true: allowed). Unrelated to the server's feature flags
   * (`ModuleApi.features`).
   */
  features?: Readonly<Record<string, boolean>>;
}

/** Whether the limits allow the feature `key`: only an explicit `false` refuses. */
export function featureAllowed(limits: WorkspaceLimits, key: string): boolean {
  return limits.features?.[key] !== false;
}

/** Where the limits of a workspace come from (the host's limit source). */
export interface WorkspaceLimitSource {
  /** The limits now. Reads only; runs inside the caller's transaction when given one. */
  limits(db: Executor, organizationId: ScopeOrganizationId): Promise<WorkspaceLimits>;
  /**
   * Whether the workspace's mailboxes skip their sync run now (epoch milliseconds), asked by
   * mail's sync before each run. Absent: they never do.
   */
  pausesSync?(db: Executor, organizationId: ScopeOrganizationId, now: number): Promise<boolean>;
}

/** No limits: the default of every server without a limit source. */
export const NO_WORKSPACE_LIMITS: WorkspaceLimits = Object.freeze({
  mailboxesPerUser: null,
  searchWindowDays: null,
  reconnectPurgeAfterDays: null,
});

/** The details of a refusal at a limit (`capability_unavailable`, `details.reason`). */
export const LIMIT_REACHED_REASON = 'limit_reached';
