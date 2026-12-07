// SPDX-License-Identifier: AGPL-3.0-only

// IMAP sync cursors and compact UID sets.
//
// A cursor always starts with `uidvalidity:uidnext:highestmodseq` (modseq `0` when the server has
// no CONDSTORE). Servers without QRESYNC cannot report expunges, so their cursors carry a fourth,
// base64url JSON segment with the folder's UID set (to diff after `MESSAGES` drops) and, without
// CONDSTORE, the unseen and flagged UID sets (to detect flag changes). UID sets use IMAP
// sequence-set syntax (`1:40,42,50:90`), which stays small for typical folders.

export interface CursorState {
  /** Folder UIDVALIDITY, as a decimal string. */
  uidValidity: string;
  /** Every UID below this was seen when the cursor was taken. */
  uidNext: number;
  /** HIGHESTMODSEQ as a decimal string; `0` without CONDSTORE. */
  modseq: string;
  /** UIDs below `uidNext` that existed; present without QRESYNC. */
  uids?: number[];
  /** Unseen UIDs; present without CONDSTORE. */
  unseen?: number[];
  /** Flagged UIDs; present without CONDSTORE. */
  flagged?: number[];
}

/** Compresses sorted or unsorted UIDs into an IMAP sequence set (`1:3,7`). Empty for none. */
export function encodeUidSet(uids: Iterable<number>): string {
  const sorted = [...new Set(uids)].sort((a, b) => a - b);
  const ranges: string[] = [];
  let start: number | undefined;
  let prev: number | undefined;
  for (const uid of sorted) {
    if (start !== undefined && prev !== undefined && uid === prev + 1) {
      prev = uid;
      continue;
    }
    if (start !== undefined && prev !== undefined)
      ranges.push(start === prev ? `${start}` : `${start}:${prev}`);
    start = uid;
    prev = uid;
  }
  if (start !== undefined && prev !== undefined)
    ranges.push(start === prev ? `${start}` : `${start}:${prev}`);
  return ranges.join(',');
}

/** Most UIDs a decoded set may expand to; a corrupt cursor must not exhaust memory. */
export const MAX_DECODED_UIDS = 5_000_000;

/** Expands an IMAP sequence set without `*`. Throws on malformed or oversized input. */
export function decodeUidSet(set: string, below = 2 ** 32): number[] {
  if (set === '') return [];
  const out: number[] = [];
  for (const range of set.split(',')) {
    const match = /^(\d+)(?::(\d+))?$/.exec(range);
    if (!match) throw new Error('malformed UID set');
    const a = Number(match[1]);
    const b = match[2] === undefined ? a : Number(match[2]);
    const [lo, hi] = a <= b ? [a, b] : [b, a];
    if (lo < 1 || hi >= below) throw new Error('UID out of range');
    if (out.length + (hi - lo + 1) > MAX_DECODED_UIDS) throw new Error('UID set too large');
    for (let uid = lo; uid <= hi; uid += 1) out.push(uid);
  }
  return out;
}

interface Extension {
  u?: string;
  s?: string;
  f?: string;
}

export function encodeCursor(state: CursorState): string {
  const head = `${state.uidValidity}:${state.uidNext}:${state.modseq}`;
  if (!state.uids && !state.unseen && !state.flagged) return head;
  const ext: Extension = {};
  if (state.uids) ext.u = encodeUidSet(state.uids);
  if (state.unseen) ext.s = encodeUidSet(state.unseen);
  if (state.flagged) ext.f = encodeUidSet(state.flagged);
  return `${head}:${Buffer.from(JSON.stringify(ext)).toString('base64url')}`;
}

/** Parses a cursor; returns null when it is malformed (treated as expired). */
export function decodeCursor(cursor: string): CursorState | null {
  const parts = cursor.split(':');
  if (parts.length < 2 || parts.length > 4) return null;
  const [uidValidity, uidNextRaw, modseq = '0', extRaw] = parts as [
    string,
    string,
    string?,
    string?,
  ];
  if (!/^\d+$/.test(uidValidity) || !/^\d+$/.test(uidNextRaw) || !/^\d+$/.test(modseq)) return null;
  const state: CursorState = { uidValidity, uidNext: Number(uidNextRaw), modseq };
  if (!Number.isSafeInteger(state.uidNext) || state.uidNext > 2 ** 32) return null;
  if (extRaw === undefined) return state;
  try {
    const ext = JSON.parse(Buffer.from(extRaw, 'base64url').toString('utf8')) as Extension;
    if (ext.u !== undefined) state.uids = decodeUidSet(ext.u, state.uidNext);
    if (ext.s !== undefined) state.unseen = decodeUidSet(ext.s, state.uidNext);
    if (ext.f !== undefined) state.flagged = decodeUidSet(ext.f, state.uidNext);
  } catch {
    return null;
  }
  return state;
}
