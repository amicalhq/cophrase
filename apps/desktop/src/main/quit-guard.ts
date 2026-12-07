// SPDX-License-Identifier: AGPL-3.0-only

// Quitting stops sending on the built-in server: there queued and scheduled sends go out only
// while the app runs (`scheduledSend.whileAppClosed` is false). Before quitting, main asks the
// current backend for its capabilities and the user's drafts over its own connection; when some
// are queued or sending, or scheduled within 24 hours, the user confirms. A server that sends
// while the app is closed (`whileAppClosed` true) gets no warning about sends. Closing every
// window keeps the app running on macOS (as for notifications), so the warning is about quitting
// only. A server that cannot answer in time never holds a quit up; capabilities that cannot be
// read count as the built-in server's. A backend from `DesktopOptions.backend` may report another
// deployment (a server that keeps running after the app quits), and the guard adapts as below.
//
// Other work that stops with the app (queued calendar changes) joins through the pending-work
// registry (`registerPendingWork`): each source reads its own count over the same connection,
// within the same time limit; a source that fails or is slow counts as nothing pending. A source
// marked `builtInOnly` is work that a server which keeps running after the app quits
// (`deployment` other than `embedded`) finishes on its own, so it is not asked there.
import {
  CapabilitiesResponse,
  Draft,
  ScheduledSendCapability,
  SessionResponse,
  SnapshotResponse,
  type TransportRequest,
  type TransportResponse,
} from '@cophrase/contracts';

/** Scheduled sends due within this window count as waiting. */
export const QUIT_WARNING_WINDOW_MS = 24 * 3_600_000;

export interface PendingSends {
  /** Drafts that would not go out while the app is closed. */
  count: number;
  /** The earliest of their send times (null when only sending ones are left). */
  nextAt: Date | null;
}

/** Of `drafts`, the sends a quit would hold up: queued or sending, or scheduled within 24 h. */
export function pendingSends(drafts: readonly Draft[], now: number): PendingSends {
  let count = 0;
  let next: number | null = null;
  for (const draft of drafts) {
    if (draft.state !== 'queued' && draft.state !== 'sending') continue;
    const at = draft.sendAt ? Date.parse(draft.sendAt) : null;
    if (draft.state === 'queued' && draft.scheduled && at !== null) {
      if (at - now > QUIT_WARNING_WINDOW_MS) continue;
    }
    count += 1;
    if (at !== null) next = next === null ? at : Math.min(next, at);
  }
  return { count, nextAt: next === null ? null : new Date(next) };
}

/** Work of another kind a quit would hold up, as its source words it. */
export interface PendingWork {
  /** The source's id (e.g. `calendar`). */
  source: string;
  count: number;
  /** One line, e.g. "2 calendar changes have not been saved yet". */
  message: string;
  /** What happens if the user quits now. */
  detail: string;
}

export type QuitRequest = (request: TransportRequest) => Promise<TransportResponse>;

/** Reads one kind of pending work from the backend (null or count 0: nothing waits). */
export interface PendingWorkSource {
  id: string;
  /**
   * The work stops with the app only on the built-in server; a server that keeps running after
   * the app quits finishes it with the app closed, so the guard does not count it there.
   */
  builtInOnly?: boolean;
  read(request: QuitRequest, now: number): Promise<PendingWork | null>;
}

/** Sources the quit guard asks besides sends. One source per id; a later one replaces it. */
export class PendingWorkRegistry {
  readonly #sources = new Map<string, PendingWorkSource>();

  /** Adds (or replaces) a source; returns the function that removes it. */
  register(source: PendingWorkSource): () => void {
    this.#sources.set(source.id, source);
    return () => {
      if (this.#sources.get(source.id) === source) this.#sources.delete(source.id);
    };
  }

  get sources(): PendingWorkSource[] {
    return [...this.#sources.values()];
  }
}

/** The registry the app's quit guard uses unless given another. */
export const pendingWorkRegistry = new PendingWorkRegistry();

/** Registers a source of pending work with the app's quit guard (composition, at startup). */
export function registerPendingWork(source: PendingWorkSource): () => void {
  return pendingWorkRegistry.register(source);
}

/** What a quit would hold up: sends, and other registered work. */
export interface QuitPending extends PendingSends {
  /** Other registered work with something pending (count > 0). */
  other: PendingWork[];
}

export interface QuitGuardOptions {
  request: QuitRequest;
  /** Asks the user; resolves true to quit anyway. */
  confirm: (pending: QuitPending) => Promise<boolean>;
  now?: () => number;
  /** How long the server may take to list drafts before the quit goes ahead. Default 2 s. */
  timeoutMs?: number;
  /** Other pending work to ask about. Default: the app's `pendingWorkRegistry`. */
  registry?: PendingWorkRegistry;
}

export interface QuitGuard {
  /** Resolves true when the app may quit (nothing waits, the user agreed, or no answer). */
  mayQuit(): Promise<boolean>;
}

/** What the backend's server keeps doing with the app closed. */
export interface ServerRuns {
  /** The server keeps running after the app quits (`deployment` other than `embedded`). */
  apart: boolean;
  /** Queued and scheduled sends go out with the app closed (`scheduledSend.whileAppClosed`). */
  sendsWhileClosed: boolean;
}

/** The built-in server: it stops with the app. */
const BUILT_IN: ServerRuns = { apart: false, sendsWhileClosed: false };

async function readServerRuns(request: QuitRequest): Promise<ServerRuns> {
  const response = await request({ method: 'GET', path: '/v1/capabilities' });
  if (response.status !== 200) return BUILT_IN;
  const parsed = CapabilitiesResponse.safeParse(response.body);
  if (!parsed.success) return BUILT_IN;
  const scheduled = ScheduledSendCapability.safeParse(parsed.data.capabilities.scheduledSend);
  return {
    apart: parsed.data.deployment !== 'embedded',
    sendsWhileClosed: scheduled.success && scheduled.data.whileAppClosed,
  };
}

async function readDrafts(request: QuitGuardOptions['request']): Promise<Draft[]> {
  const session = await request({ method: 'GET', path: '/v1/session' });
  if (session.status !== 200) throw new Error(`status ${session.status}`);
  const userId = SessionResponse.parse(session.body).user.id;
  const drafts: Draft[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const query = new URLSearchParams({
      entity: 'draft',
      scopeType: 'user',
      scopeId: userId,
      limit: '500',
    });
    if (cursor) query.set('cursor', cursor);
    const response = await request({ method: 'GET', path: `/v1/snapshot?${query}` });
    if (response.status !== 200) throw new Error(`status ${response.status}`);
    const snapshot = SnapshotResponse.parse(response.body);
    for (const row of snapshot.rows) {
      const parsed = Draft.safeParse(row.data);
      if (parsed.success) drafts.push(parsed.data);
    }
    if (!snapshot.hasMore || !snapshot.cursor) break;
    cursor = snapshot.cursor;
  }
  return drafts;
}

export function createQuitGuard(options: QuitGuardOptions): QuitGuard {
  const now = options.now ?? Date.now;
  const registry = options.registry ?? pendingWorkRegistry;
  return {
    async mayQuit() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), options.timeoutMs ?? 2_000);
      });
      try {
        const at = now();
        // Each answer races the same deadline on its own, so a hung source never hides the
        // queued sends; a source (or the drafts read) that fails or misses it counts as nothing.
        // (A source that throws synchronously counts as failed too.)
        const within = <T>(read: () => Promise<T>, fallback: T): Promise<T> =>
          Promise.race([
            Promise.resolve()
              .then(read)
              .catch(() => fallback),
            timeout.then(() => fallback),
          ]);
        // The capabilities are read beside the rest, under the same deadline.
        const sources = registry.sources;
        const [runs, drafts, ...work] = await Promise.all([
          within(() => readServerRuns(options.request), BUILT_IN),
          within(() => readDrafts(options.request), [] as Draft[]),
          ...sources.map((source) =>
            within<PendingWork | null>(() => source.read(options.request, at), null),
          ),
        ]);
        const pending: QuitPending = {
          ...pendingSends(runs.sendsWhileClosed ? [] : drafts, at),
          other: work.filter(
            (item, index): item is PendingWork =>
              item !== null && item.count > 0 && !(runs.apart && sources[index]?.builtInOnly),
          ),
        };
        if (pending.count === 0 && pending.other.length === 0) return true;
        return await options.confirm(pending);
      } catch {
        return true;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

const SENDS_DETAIL =
  'CoPhrase sends them only while it is running. If you quit now, they go out the next time ' +
  'you open it; scheduled messages more than an hour late wait for you to confirm.';

/** The warning's text (one line and its detail): sends, other pending work, or both. */
export function quitWarningText(pending: PendingSends & { other?: readonly PendingWork[] }): {
  message: string;
  detail: string;
} {
  const items: Array<{ message: string; detail: string }> = [];
  if (pending.count > 0) {
    items.push({
      message:
        pending.count === 1
          ? '1 message has not been sent yet'
          : `${pending.count} messages have not been sent yet`,
      detail: SENDS_DETAIL,
    });
  }
  for (const work of pending.other ?? []) {
    items.push({ message: work.message, detail: work.detail });
  }
  if (items.length === 0) return { message: '', detail: '' };
  if (items.length === 1) return items[0]!;
  return {
    message: 'Some of your changes have not finished yet',
    detail: items.map((item) => `${item.message}. ${item.detail}`).join('\n\n'),
  };
}
