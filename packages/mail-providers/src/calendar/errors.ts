// SPDX-License-Identifier: AGPL-3.0-only

// Calendar adapter errors shared by the Google Calendar and Graph adapters.
import { ProviderError } from '../adapter.ts';
import type { ProviderRefusal } from '../adapter.ts';

/**
 * The grant lacks calendar access (Google 403 `insufficientPermissions`, a Graph 403 on the
 * calendar list): `auth_revoked` as for any scope refusal, with `scope: 'calendar'` so the caller
 * switches the account's calendar service off instead of pausing the mailbox (its mail grant
 * still works). A 401 stays a plain `auth_expired`: the token itself is bad.
 */
export class CalendarScopeError extends ProviderError {
  readonly scope = 'calendar' as const;

  constructor(message: string, refusal?: ProviderRefusal) {
    super('auth_revoked', message, null, refusal);
    this.name = 'CalendarScopeError';
  }
}

export function isCalendarScopeError(error: unknown): error is CalendarScopeError {
  return error instanceof ProviderError && (error as { scope?: unknown }).scope === 'calendar';
}
