// SPDX-License-Identifier: AGPL-3.0-only

// Fetch limits for the avatar pipeline: at most 4 fetches at once per server and 1 per remote
// host (a provider mailbox, the public lookup service). One limiter per process is shared by
// the job and the composer-chip route.

export const AVATAR_FETCH_LIMITS = { total: 4, perHost: 1 } as const;

export class AvatarFetchLimiter {
  readonly #total: number;
  readonly #perHost: number;
  #running = 0;
  #peak = 0;
  readonly #hosts = new Map<string, number>();
  readonly #waiting: { host: string; start: () => void }[] = [];

  constructor(
    total: number = AVATAR_FETCH_LIMITS.total,
    perHost: number = AVATAR_FETCH_LIMITS.perHost,
  ) {
    this.#total = Math.max(1, total);
    this.#perHost = Math.max(1, perHost);
  }

  /** Fetches running now (tests and diagnostics). */
  get running(): number {
    return this.#running;
  }

  /** The most fetches that ran at once (tests). */
  get peak(): number {
    return this.#peak;
  }

  /** Runs `work` once a slot for `host` is free. */
  async run<T>(host: string, work: () => Promise<T>): Promise<T> {
    if (this.#free(host)) this.#take(host);
    // A waiter's slot is taken for it before it resumes (`#release`).
    else await new Promise<void>((start) => this.#waiting.push({ host, start }));
    try {
      return await work();
    } finally {
      this.#release(host);
    }
  }

  #free(host: string): boolean {
    return this.#running < this.#total && (this.#hosts.get(host) ?? 0) < this.#perHost;
  }

  #take(host: string): void {
    this.#running += 1;
    this.#peak = Math.max(this.#peak, this.#running);
    this.#hosts.set(host, (this.#hosts.get(host) ?? 0) + 1);
  }

  #release(host: string): void {
    this.#running -= 1;
    const left = (this.#hosts.get(host) ?? 1) - 1;
    if (left === 0) this.#hosts.delete(host);
    else this.#hosts.set(host, left);
    for (let i = 0; i < this.#waiting.length;) {
      const entry = this.#waiting[i]!;
      if (!this.#free(entry.host)) {
        i += 1;
        continue;
      }
      this.#waiting.splice(i, 1);
      this.#take(entry.host);
      entry.start();
    }
  }
}

/** The server's limiter (one per process). */
export const serverAvatarLimiter = new AvatarFetchLimiter();
