// SPDX-License-Identifier: Apache-2.0

import { idSchema } from '@cophrase/ids';
import { z } from 'zod';
import { Scope } from './changes.ts';

/**
 * `GET /v1/session`: who the caller is, which organization is active, and which scopes
 * they can read. Clients use the scopes for snapshots and to decide what to sync.
 */
export const SessionResponse = z.object({
  user: z.object({ id: idSchema('usr'), name: z.string(), email: z.string() }),
  organization: z.object({ id: idSchema('org'), name: z.string(), slug: z.string() }),
  /** `entities`: only these entities are readable in that scope (absent: every entity). */
  scopes: z.array(Scope.extend({ entities: z.array(z.string()).optional() })),
});
export type SessionResponse = z.infer<typeof SessionResponse>;
