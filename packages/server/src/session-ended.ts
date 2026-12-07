// SPDX-License-Identifier: AGPL-3.0-only

// Ended sessions, reachable from code that has only an executor (a job): each running server
// installs its `closeSessionStreams` here at start (which also tells the modules' notification
// hooks) and removes it when it closes. Sessions come from the identity provider
// (identity.ts): the default local identity never ends one, so nothing calls this there. An
// identity provider with sign-in whose code ends sessions outside a request (in a job) passes
// their ids to `sessionsEnded` after its transaction commits.
const listeners = new Set<(sessionIds: readonly string[]) => void>();

/** Called by the server at start; returns the removal for its close. */
export function installSessionEndedListener(
  listener: (sessionIds: readonly string[]) => void,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** These sessions ended: every running server closes their streams and tells its hook. */
export function sessionsEnded(sessionIds: readonly string[]): void {
  if (sessionIds.length === 0) return;
  for (const listener of listeners) listener(sessionIds);
}
