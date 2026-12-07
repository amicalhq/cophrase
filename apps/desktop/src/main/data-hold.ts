// SPDX-License-Identifier: AGPL-3.0-only

// A data hold: a marker file in the data folder (`data-hold.json`) saying that an unfinished
// operation on the folder must complete before the built-in server may run on it. It is a
// convention of the data folder: any tool that rewrites the folder (a restore, a copy from
// elsewhere) places the marker first, so the app does not start on half-written data, and removes
// it when done. By default (no `DesktopOptions.backend`) the app does not start the built-in
// server while a hold is set (main/start.ts); a backend provider checks the hold itself
// (`DesktopHost.dataHold`).
import { readFileSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

export const DATA_HOLD_FILE = 'data-hold.json';

/** The longest reason kept from a marker (what the user is shown). */
const MAX_REASON = 1000;

/** A hold as read from its marker. */
export interface DataHold {
  /** Why the folder is held, in words for the user. */
  reason: string;
  /** When the hold was set (ISO date), or null when the marker does not say. */
  since: string | null;
}

export interface DataHoldStore {
  /** The marker's path. */
  readonly path: string;
  /** Sets (or replaces) the hold; the marker is written whole or not at all. */
  set(reason: string): Promise<void>;
  /** Removes the hold (nothing happens without one). */
  clear(): Promise<void>;
  /** The hold, or null without a marker. A marker that can't be read still counts as held. */
  current(): DataHold | null;
}

const UNREADABLE: DataHold = {
  reason: 'The details of the operation could not be read.',
  since: null,
};

/** Reads the marker at `path`: null when there is none, held when it exists but is unreadable. */
export function readDataHold(path: string): DataHold | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return UNREADABLE;
  }
  try {
    const parsed = JSON.parse(text) as { reason?: unknown; since?: unknown } | null;
    if (typeof parsed?.reason !== 'string' || parsed.reason.trim().length === 0) return UNREADABLE;
    const since =
      typeof parsed.since === 'string' && !Number.isNaN(Date.parse(parsed.since))
        ? parsed.since
        : null;
    return { reason: parsed.reason.trim().slice(0, MAX_REASON), since };
  } catch {
    return UNREADABLE;
  }
}

export function createDataHold(
  userData: string,
  now: () => Date = () => new Date(),
): DataHoldStore {
  const path = join(userData, DATA_HOLD_FILE);
  return {
    path,
    async set(reason) {
      const text = reason.trim();
      if (text.length === 0) throw new Error('A data hold needs a reason');
      const body = `${JSON.stringify({ reason: text.slice(0, MAX_REASON), since: now().toISOString() })}\n`;
      // Written beside the marker, then renamed over it: a reader sees the old or the new one.
      const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
      try {
        await writeFile(temporary, body, { mode: 0o600 });
        await rename(temporary, path);
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => {});
        throw error;
      }
    },
    async clear() {
      await rm(path, { force: true });
    },
    current: () => readDataHold(path),
  };
}

/** What the app tells the user when a hold keeps it from starting. */
export function dataHoldNotice(hold: DataHold, path: string): { message: string; detail: string } {
  const since = hold.since ? ` (since ${new Date(hold.since).toLocaleString()})` : '';
  return {
    message: 'CoPhrase can’t open its data yet',
    detail: [
      `An unfinished operation on this data folder must complete before CoPhrase can run on it${since}.`,
      hold.reason,
      `Hold marker: ${path}`,
    ].join('\n\n'),
  };
}
