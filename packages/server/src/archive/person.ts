// SPDX-License-Identifier: AGPL-3.0-only

// A signed-in person, never a token: for a user's data archive and the secrets that never travel
// in one.
import { ServerError } from '../errors.ts';
import type { AuthMethod, RequestContext } from '../module.ts';

/** How a caller may prove who they are here: a person, never a token. */
export const PERSON_AUTH_METHODS: readonly AuthMethod[] = ['local', 'session', 'bearer'];

/**
 * Refuses (`forbidden`) unless a signed-in person is calling: an allowlist, so tokens (whatever
 * their scopes) and any later kind of credential are refused.
 */
export function requirePerson(ctx: Pick<RequestContext, 'authMethod'>): void {
  if (!PERSON_AUTH_METHODS.includes(ctx.authMethod)) {
    throw new ServerError('forbidden', 'Only a signed-in person can do this');
  }
}
