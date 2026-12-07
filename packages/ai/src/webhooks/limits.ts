// SPDX-License-Identifier: AGPL-3.0-only

// Per-user rate limits on what makes this server reach out on request: the endpoint test
// (`WEBHOOK_TEST_LIMIT` per minute) and saving a URL (`WEBHOOK_URL_LIMIT` per minute; each save
// resolves the host). In memory per server process: a sliding one-minute window per user. Over
// the limit the request is refused `rate_limited` before any lookup or connection.
import type { ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { ServerError } from '@cophrase/server';
import type { AiDeps } from '../contribution.ts';

export const WEBHOOK_TEST_LIMIT = 10;
export const WEBHOOK_URL_LIMIT = 30;
const WINDOW_MS = 60_000;

type Bucket = 'test' | 'url';

const windows = new WeakMap<AiDeps, Map<string, number[]>>();

/** Counts one request of `bucket` for the user, or refuses it `rate_limited`. */
export function takeWebhookToken(
  deps: AiDeps,
  bucket: Bucket,
  owner: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
): void {
  let users = windows.get(deps);
  if (!users) {
    users = new Map();
    windows.set(deps, users);
  }
  const key = `${bucket}:${owner.organizationId}:${owner.userId}`;
  const now = deps.now();
  const recent = (users.get(key) ?? []).filter((at) => at > now - WINDOW_MS);
  const limit = bucket === 'test' ? WEBHOOK_TEST_LIMIT : WEBHOOK_URL_LIMIT;
  if (recent.length >= limit) {
    users.set(key, recent);
    throw new ServerError('rate_limited', 'Too many webhook requests; try again in a minute', {
      code: 'rate_limited',
    });
  }
  recent.push(now);
  users.set(key, recent);
}

/** Forgets the counts of one composition (tests). */
export function resetWebhookLimits(deps: AiDeps): void {
  windows.delete(deps);
}
