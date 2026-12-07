// SPDX-License-Identifier: AGPL-3.0-only

// Opaque sort-key cursors for thread lists and search: `(sort_at, id)` of the last row served
// (`sort_at = greatest(last_message_at, woke_at)`). Keys are unique (the id breaks ties), so a
// page never splits a key.
import { ServerError } from '@cophrase/server';

export interface SortKey {
  /** `sort_at` in milliseconds since the epoch. */
  at: number;
  id: string;
}

const ID = /^thr_[0-9a-z]{26}$/;

export function encodeCursor(key: SortKey): string {
  return Buffer.from(JSON.stringify([key.at, key.id]), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string | undefined): SortKey | undefined {
  if (cursor === undefined || cursor === '') return undefined;
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      Number.isSafeInteger(value[0]) &&
      typeof value[1] === 'string' &&
      ID.test(value[1])
    ) {
      return { at: value[0] as number, id: value[1] };
    }
  } catch {
    // Falls through to the error below.
  }
  throw new ServerError('bad_request', 'Invalid list cursor');
}

/** A search page cursor: the sort key plus provider-fallback threads still to be served. */
export interface SearchCursor {
  key: SortKey;
  /** Threads found by the provider fallback that sort after `key` (served on later pages). */
  deferred: string[];
}

/** Most deferred fallback threads a cursor carries. */
export const MAX_DEFERRED = 200;

export function encodeSearchCursor(cursor: SearchCursor): string {
  return Buffer.from(
    JSON.stringify([cursor.key.at, cursor.key.id, cursor.deferred.slice(0, MAX_DEFERRED)]),
    'utf8',
  ).toString('base64url');
}

export function decodeSearchCursor(cursor: string | undefined): SearchCursor | undefined {
  if (cursor === undefined || cursor === '') return undefined;
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      Array.isArray(value) &&
      value.length === 3 &&
      Number.isSafeInteger(value[0]) &&
      typeof value[1] === 'string' &&
      ID.test(value[1]) &&
      Array.isArray(value[2]) &&
      value[2].length <= MAX_DEFERRED &&
      value[2].every((id) => typeof id === 'string' && ID.test(id))
    ) {
      return { key: { at: value[0] as number, id: value[1] }, deferred: value[2] as string[] };
    }
  } catch {
    // Falls through to the error below.
  }
  throw new ServerError('bad_request', 'Invalid search cursor');
}
