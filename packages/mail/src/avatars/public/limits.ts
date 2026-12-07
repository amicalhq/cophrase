// SPDX-License-Identifier: AGPL-3.0-only

// Fetch limits of the public avatar service: at most `maxConcurrent` requests at once (default
// 4) across the server process, one at a time per remote host (a few for hosts that serve
// everyone's pictures, like Gravatar), so no sender's web host gets more than one request from
// us at once. Each host has a short queue; a request beyond it is refused at once as `busy`
// (the caller answers `pending` and retries later) instead of waiting without bound.
import type { AvatarFetcher } from '../fetch.ts';

export const FETCH_LIMITS = {
  maxConcurrent: 4,
  /** Requests waiting per host before new ones are refused as `busy`. */
  maxWaitingPerHost: 8,
  /** Hosts allowed more than one request at once. */
  hostConcurrency: { 'gravatar.com': 4 } as Readonly<Record<string, number>>,
} as const;

class Semaphore {
  #free: number;
  readonly #waiting: (() => void)[] = [];

  constructor(size: number) {
    this.#free = size;
  }

  get waiting(): number {
    return this.#waiting.length;
  }

  get busy(): boolean {
    return this.#free === 0;
  }

  async acquire(): Promise<() => void> {
    if (this.#free > 0) {
      this.#free -= 1;
    } else {
      await new Promise<void>((resolve) => this.#waiting.push(resolve));
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.#waiting.shift();
      if (next) next();
      else this.#free += 1;
    };
  }
}

export interface FetchLimitOptions {
  maxConcurrent?: number;
  maxWaitingPerHost?: number;
  hostConcurrency?: Readonly<Record<string, number>>;
}

/** A fetcher that applies the limits around `fetcher`. */
export function limitFetcher(
  fetcher: AvatarFetcher,
  options: FetchLimitOptions = {},
): AvatarFetcher {
  const global = new Semaphore(options.maxConcurrent ?? FETCH_LIMITS.maxConcurrent);
  const maxWaiting = options.maxWaitingPerHost ?? FETCH_LIMITS.maxWaitingPerHost;
  const concurrency = options.hostConcurrency ?? FETCH_LIMITS.hostConcurrency;
  const hosts = new Map<string, { lock: Semaphore; users: number }>();
  return async (url, limits) => {
    let host = '';
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      // The fetcher refuses it; no host to hold.
    }
    let entry = hosts.get(host);
    if (!entry) {
      entry = { lock: new Semaphore(concurrency[host] ?? 1), users: 0 };
      hosts.set(host, entry);
    }
    if (entry.lock.busy && entry.lock.waiting >= maxWaiting) return { ok: false, code: 'busy' };
    entry.users += 1;
    const releaseHost = await entry.lock.acquire();
    const releaseGlobal = await global.acquire();
    try {
      return await fetcher(url, limits);
    } finally {
      releaseGlobal();
      releaseHost();
      entry.users -= 1;
      if (entry.users === 0) hosts.delete(host);
    }
  };
}
