// SPDX-License-Identifier: Apache-2.0

import { idSchema } from '@cophrase/ids';
import { z } from 'zod';

/**
 * Change-log sequence numbers are server-local bigints, sent as decimal strings. Change
 * cursors and snapshot watermarks are `Seq` values: clients may compare them numerically
 * (as bigints) but must not construct them.
 */
export const Seq = z.string().regex(/^\d+$/);
export type Seq = z.infer<typeof Seq>;

/**
 * The scope types the built-in modules use. `thread`: one thread of a mailbox written a second
 * time under its own scope (id: the thread), so people a module grants that scope read that thread
 * and nothing else.
 */
export const SCOPE_TYPES = {
  organization: 'organization',
  user: 'user',
  mailbox: 'mailbox',
  thread: 'thread',
} as const;

/**
 * A scope type: lowercase snake_case. Open, so a module grants scopes of its own
 * (`ServerModule.scopeAccess`); a client resyncs or ignores a type it does not know.
 */
export const SCOPE_TYPE_FORMAT = /^[a-z][a-z0-9_]{0,39}$/;
export const ScopeType = z.string().regex(SCOPE_TYPE_FORMAT);
export type ScopeType = z.infer<typeof ScopeType>;

export const Scope = z.object({ type: ScopeType, id: z.string().min(1) });
export type Scope = z.infer<typeof Scope>;

/**
 * Who caused a change: a user, a token acting for a user (`token:<id>`), an automation rule,
 * a plugin, or the system (sync, jobs).
 */
export const Actor = z.string().regex(/^(user|token|automation|plugin|system):[A-Za-z0-9_.:-]+$/);
export type Actor = z.infer<typeof Actor>;

export const Change = z.object({
  seq: Seq,
  scopeType: ScopeType,
  scopeId: z.string(),
  /** Entity name in the contracts registry, e.g. `demo_note`, `message`. */
  entity: z.string(),
  entityId: z.string(),
  op: z.enum(['upsert', 'delete']),
  revision: z.number().int().nonnegative(),
  commandId: idSchema('cmd').optional(),
  actor: Actor,
  /**
   * Upserts always carry the entity's full public shape (the same shape a snapshot row
   * returns), so clients never need a per-entity fetch. Omitted for deletes.
   */
  data: z.unknown().optional(),
});
export type Change = z.infer<typeof Change>;

/** `GET /v1/changes?cursor=&limit=`. An expired cursor returns 410 `cursor_expired`. */
export const ChangesQuery = z.object({
  cursor: z.string().optional(),
  /** Optional filter: only changes for these entities (comma-separated in the query string). */
  entity: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(500),
  /**
   * Optional window start, for a client with a bounded cache: an upsert of a thread whose list
   * position (`sortAt`: its last message, or a later wake-up) is older than this arrives as a
   * dataless `delete`, so the client drops a thread that left its window and never stores one it
   * would discard. The cursor advances as without it. (Messages travel inside threads; the feed
   * carries no message changes of its own.)
   */
  since: z.iso.datetime({ offset: true }).optional(),
});
export type ChangesQuery = z.infer<typeof ChangesQuery>;

export const ChangesResponse = z.object({
  changes: z.array(Change),
  cursor: z.string(),
  hasMore: z.boolean(),
});
export type ChangesResponse = z.infer<typeof ChangesResponse>;

/**
 * `GET /v1/snapshot?entity=&scopeType=&scopeId=&cursor=&limit=`: the current rows of one
 * entity in one scope, paged. `watermark` is the feed cursor the snapshot is consistent
 * with, read in the same transaction as the rows. A client bootstrapping several
 * entities starts the feed from the LOWEST watermark it received; replayed upserts are
 * applied only when their revision is newer, so overlap is harmless.
 */
export const SnapshotQuery = z.object({
  entity: z.string(),
  scopeType: ScopeType,
  scopeId: z.string(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(500),
});
export type SnapshotQuery = z.infer<typeof SnapshotQuery>;

export const SnapshotResponse = z.object({
  rows: z.array(z.object({ entityId: z.string(), revision: z.number().int(), data: z.unknown() })),
  cursor: z.string().optional(),
  hasMore: z.boolean(),
  watermark: z.string(),
});
export type SnapshotResponse = z.infer<typeof SnapshotResponse>;

/** Most page requests in one `POST /v1/snapshot/batch`. */
export const SNAPSHOT_BATCH_MAX = 20;

/**
 * `POST /v1/snapshot/batch`: up to 20 snapshot page requests answered in one response, in order,
 * each exactly as `GET /v1/snapshot` would answer it (its own rows, cursor and watermark). One
 * failing request (unknown entity, no access, expired cursor) fails only its own entry.
 */
export const SnapshotBatchRequest = z.strictObject({
  requests: z
    .array(SnapshotQuery.extend({ limit: z.number().int().min(1).max(1000).default(500) }))
    .min(1)
    .max(SNAPSHOT_BATCH_MAX),
});
export type SnapshotBatchRequest = z.infer<typeof SnapshotBatchRequest>;

export const SnapshotBatchEntry = z.union([
  z.object({ ok: z.literal(true), page: SnapshotResponse }),
  z.object({
    ok: z.literal(false),
    error: z.object({ code: z.string(), message: z.string() }),
  }),
]);
export type SnapshotBatchEntry = z.infer<typeof SnapshotBatchEntry>;
export const SnapshotBatchResponse = z.object({ results: z.array(SnapshotBatchEntry) });
export type SnapshotBatchResponse = z.infer<typeof SnapshotBatchResponse>;
