// SPDX-License-Identifier: AGPL-3.0-only

// How a provider failure of an account feature (automatic replies, contacts, calendar
// management) reaches the client. A refused scope is `capability_unavailable` with reason
// `not_granted`, which the screens answer with the reconnect path, never an error.
import { ProviderError } from '@cophrase/mail-providers';
import { ServerError } from '@cophrase/server';

/** `details.reason` of a refused account feature. */
export type AccountFeatureRefusal = 'not_granted' | 'reconnect_required' | 'unavailable';

export function refuseFeature(reason: AccountFeatureRefusal, message: string): never {
  throw new ServerError('capability_unavailable', message, { reason });
}

/** Maps what a feature's provider call threw; anything else is rethrown as it is. */
export function providerFailure(error: unknown): never {
  if (error instanceof ServerError) throw error;
  if (!(error instanceof ProviderError)) throw error;
  switch (error.code) {
    case 'not_supported':
      return refuseFeature('not_granted', 'The account did not grant this');
    case 'auth_expired':
    case 'auth_revoked':
      return refuseFeature('reconnect_required', 'The account needs to be reconnected');
    case 'invalid_request':
    case 'name_taken':
      throw new ServerError('bad_request', 'The provider refused the request', {
        reason: error.code,
      });
    case 'not_found':
    case 'missing_target':
      throw new ServerError('not_found', 'Not found at the provider');
    case 'rate_limited':
      throw new ServerError('rate_limited', 'The provider is busy; try again shortly', {
        ...(error.retryAfterMs === null ? {} : { retryAfterMs: error.retryAfterMs }),
      });
    default:
      throw new ServerError('provider_error', 'The provider could not do this right now', {
        reason: error.code,
      });
  }
}
