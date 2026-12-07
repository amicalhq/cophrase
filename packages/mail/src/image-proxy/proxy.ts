// SPDX-License-Identifier: AGPL-3.0-only

// The image proxy service under the policy in policy.ts: mints proxied URLs for a user while a
// body is served, and answers `GET /v1/image-proxy` (token, user, rate and concurrency limits,
// cache, then the SSRF-safe fetch). Outcomes carry a short code only: never the URL or an address.
import {
  ImageProxyRemoteUrl,
  ImageProxyToken,
  SIGNED_BLOB_PARAM,
  imageProxyPath,
  signedImageProxyPath,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { BlobCache } from '../blob-cache.ts';
import {
  safeRequest,
  type Dialer,
  type Resolver,
  type SafeRequestErrorCode,
} from '../net/safe-request.ts';
import { RateLimiter } from '../unsubscribe/command.ts';
import { IMAGE_PROXY_POLICY, checkImageUrl, sniffImage, type ImageContentType } from './policy.ts';
import {
  imageProxyExpiry,
  imageProxyKey,
  mintImageProxyToken,
  verifyImageProxyToken,
  type TokenCheck,
} from './token.ts';

export interface ImageProxyOptions {
  /** The image proxy key (32 bytes, base64). */
  key: string;
  /** The server's public URL; proxied images load from `<publicUrl>/v1/image-proxy?u=…&t=…`. */
  publicUrl: string;
  /**
   * The proxy's own image cache (a `FilesystemBlobCache` in its own directory, with its own cap:
   * entries are deleted when they expire, so it must not be shared). None: no cache.
   */
  blobCache?: BlobCache;
  /** Injected for tests; defaults to the system resolver (all A and AAAA addresses). */
  resolve?: Resolver;
  /** Injected for tests (a socket to a local server); defaults to TLS or TCP on the address. */
  dial?: Dialer;
  timeoutMs?: number;
  maxBytes?: number;
  perUserPerMinute?: number;
  maxConcurrentPerUser?: number;
  maxWaitingPerUser?: number;
  /** Fetches at once across every user. */
  maxConcurrent?: number;
  /** How long a request may wait for a fetch slot before it is refused (`busy`). */
  maxQueueWaitMs?: number;
  cacheTtlMs?: number;
  /** Clock in milliseconds (tests). */
  now?: () => number;
}

export type ImageProxyRefusal =
  | 'bad_request'
  | 'missing_token'
  | 'malformed_token'
  | 'invalid_token'
  | 'expired_token'
  | 'unknown_user'
  | 'rate_limited'
  | 'busy'
  | 'not_image'
  | 'http_error'
  | SafeRequestErrorCode;

export type ImageProxyOutcome =
  | {
      ok: true;
      contentType: ImageContentType;
      body: Uint8Array;
      /** How long the client may keep it: the cache entry's or the token's remaining life. */
      maxAgeSeconds: number;
    }
  | { ok: false; status: 400 | 403 | 429 | 502; code: ImageProxyRefusal };

type Fetched =
  | { ok: true; contentType: ImageContentType; body: Uint8Array }
  | { ok: false; code: ImageProxyRefusal };

interface CacheEntry {
  key: string;
  contentType: ImageContentType;
  expiresAt: number;
}

/**
 * Fetch slots: `limit` at once, then up to `maxWaiting` queued. A waiter gives up (`null`) at its
 * deadline or when its signal aborts (the client went away), and leaves the queue.
 */
class Slots {
  private running = 0;
  private readonly queue: (() => void)[] = [];
  private readonly limit: number;
  private readonly maxWaiting: number;

  constructor(limit: number, maxWaiting: number) {
    this.limit = limit;
    this.maxWaiting = maxWaiting;
  }

  get idle(): boolean {
    return this.running === 0 && this.queue.length === 0;
  }

  acquire(waitMs: number, signal?: AbortSignal): Promise<(() => void) | null> {
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) next();
      else this.running -= 1;
    };
    if (signal?.aborted) return Promise.resolve(null);
    if (this.running < this.limit) {
      this.running += 1;
      return Promise.resolve(release);
    }
    if (this.queue.length >= this.maxWaiting) return Promise.resolve(null);
    return new Promise((resolve) => {
      const leave = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', leave);
        const at = this.queue.indexOf(take);
        if (at !== -1) this.queue.splice(at, 1);
        resolve(null);
      };
      const take = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', leave);
        resolve(release);
      };
      const timer = setTimeout(leave, waitMs);
      signal?.addEventListener('abort', leave, { once: true });
      this.queue.push(take);
    });
  }
}

export class ImageProxy {
  private readonly options: ImageProxyOptions;
  private readonly key: Buffer;
  private readonly base: string;
  private readonly now: () => number;
  private readonly limiter: RateLimiter;
  private readonly perUser = new Map<string, Slots>();
  private readonly global: Slots;
  private readonly userLimit: number;
  private readonly userWaiting: number;
  private readonly queueWaitMs: number;
  private readonly cacheTtlMs: number;
  /** Blob key → cache entries holding it (identical images share one blob). */
  private readonly holders = new Map<string, number>();
  private lastSweep = 0;
  /** URL → cached image, least recently used first. */
  private readonly cache = new Map<string, CacheEntry>();
  /** URL → the fetch in progress, shared by concurrent requests for it. */
  private readonly inFlight = new Map<string, Promise<Fetched>>();

  constructor(options: ImageProxyOptions) {
    this.options = options;
    this.key = imageProxyKey(options.key);
    this.base = options.publicUrl.replace(/\/+$/, '');
    this.now = options.now ?? Date.now;
    this.limiter = new RateLimiter(
      options.perUserPerMinute ?? IMAGE_PROXY_POLICY.perUserPerMinute,
      60_000,
      this.now,
    );
    this.userLimit = Math.max(
      1,
      options.maxConcurrentPerUser ?? IMAGE_PROXY_POLICY.maxConcurrentPerUser,
    );
    this.userWaiting = Math.max(
      0,
      options.maxWaitingPerUser ?? IMAGE_PROXY_POLICY.maxWaitingPerUser,
    );
    this.global = new Slots(
      Math.max(1, options.maxConcurrent ?? IMAGE_PROXY_POLICY.maxConcurrent),
      IMAGE_PROXY_POLICY.maxWaiting,
    );
    this.queueWaitMs =
      options.maxQueueWaitMs ?? options.timeoutMs ?? IMAGE_PROXY_POLICY.maxQueueWaitMs;
    this.cacheTtlMs = options.cacheTtlMs ?? IMAGE_PROXY_POLICY.cacheTtlMs;
  }

  /**
   * A minter for one user's body rendering: proxied URLs for remote images (null for a URL the
   * proxy would never fetch, so the image is dropped). `expiresAt` changes once an hour; callers
   * caching the rendering key it by user and expiry.
   */
  minter(userId: Id<'usr'>): { expiresAt: number; proxy: (url: string) => string | null } {
    const expiresAt = imageProxyExpiry(Math.floor(this.now() / 1000));
    return {
      expiresAt,
      proxy: (url) => {
        if (!ImageProxyRemoteUrl.safeParse(url).success || !checkImageUrl(url).ok) return null;
        const token = mintImageProxyToken(this.key, { userId, expiresAt, url });
        return `${this.base}${imageProxyPath(url, token)}`;
      },
    };
  }

  /**
   * A minter for a body served to a client session: proxied URLs signed for that session
   * (`?u=&workspace=&st=`, no user token), so they stop working when the session ends.
   */
  signedMinter(signer: { expiresAt: number; sign: (path: string) => string }): {
    expiresAt: number;
    proxy: (url: string) => string | null;
  } {
    return {
      expiresAt: signer.expiresAt,
      proxy: (url) => {
        if (!ImageProxyRemoteUrl.safeParse(url).success || !checkImageUrl(url).ok) return null;
        return `${this.base}${signer.sign(signedImageProxyPath(url))}`;
      },
    };
  }

  /**
   * Answers one proxy request; `userExists` checks the token's user is still on the server.
   * `signal` aborts when the client goes away: a request still waiting for a slot leaves.
   */
  async serve(
    query: unknown,
    userExists: (userId: Id<'usr'>) => Promise<boolean>,
    signal?: AbortSignal,
    /**
     * Checks a signed URL (`st`, minted for a client session) for this remote URL; without it
     * such URLs are refused.
     */
    verifySigned?: (url: string) => Promise<TokenCheck>,
  ): Promise<ImageProxyOutcome> {
    const fields = (query ?? {}) as Record<string, unknown>;
    const url = ImageProxyRemoteUrl.safeParse(fields.u);
    if (!url.success) return { ok: false, status: 400, code: 'bad_request' };
    const nowMs = this.now();
    let checked: TokenCheck;
    if (fields[SIGNED_BLOB_PARAM] !== undefined) {
      // A signed URL is judged by its own token alone (it never carries `t`).
      if (fields.t !== undefined || !verifySigned) {
        return { ok: false, status: 403, code: 'invalid_token' };
      }
      checked = await verifySigned(url.data);
    } else {
      if (fields.t === undefined || fields.t === '') {
        return { ok: false, status: 403, code: 'missing_token' };
      }
      const token = ImageProxyToken.safeParse(fields.t);
      if (!token.success) return { ok: false, status: 403, code: 'malformed_token' };
      checked = verifyImageProxyToken(this.key, token.data, url.data, Math.floor(nowMs / 1000));
    }
    if (!checked.ok) {
      const code = TOKEN_REFUSALS[checked.reason];
      return { ok: false, status: 403, code };
    }
    if (!(await userExists(checked.userId))) {
      return { ok: false, status: 403, code: 'unknown_user' };
    }
    if (!this.limiter.take(checked.userId)) {
      return { ok: false, status: 429, code: 'rate_limited' };
    }
    const tokenLeft = checked.expiresAt * 1000 - nowMs;
    this.sweep(nowMs);
    const cached = await this.cached(url.data, nowMs);
    if (cached) {
      return {
        ok: true,
        contentType: cached.entry.contentType,
        body: cached.body,
        maxAgeSeconds: maxAge(Math.min(tokenLeft, cached.entry.expiresAt - nowMs)),
      };
    }
    const fetched = await this.fetchFor(checked.userId, url.data, signal);
    if (fetched === 'busy') return { ok: false, status: 429, code: 'busy' };
    if (!fetched.ok) return { ok: false, status: 502, code: fetched.code };
    return {
      ok: true,
      contentType: fetched.contentType,
      body: fetched.body,
      maxAgeSeconds: maxAge(Math.min(tokenLeft, this.cacheTtlMs)),
    };
  }

  /**
   * A fetch for `user`: joins one already running for the URL, else takes a per-user and a
   * global slot (waiting at most `queueWaitMs`, or until the client leaves).
   */
  private async fetchFor(
    user: string,
    url: string,
    signal: AbortSignal | undefined,
  ): Promise<Fetched | 'busy'> {
    const running = this.inFlight.get(url);
    if (running) return running;
    let slots = this.perUser.get(user);
    if (!slots) {
      slots = new Slots(this.userLimit, this.userWaiting);
      this.perUser.set(user, slots);
    }
    const deadline = this.now() + this.queueWaitMs;
    const own = await slots.acquire(this.queueWaitMs, signal);
    try {
      if (!own) return 'busy';
      const shared = await this.global.acquire(Math.max(0, deadline - this.now()), signal);
      if (!shared) return 'busy';
      try {
        return await this.fetchShared(url);
      } finally {
        shared();
      }
    } finally {
      own?.();
      if (slots.idle) this.perUser.delete(user);
    }
  }

  private async cached(
    url: string,
    nowMs: number,
  ): Promise<{ entry: CacheEntry; body: Uint8Array } | null> {
    const entry = this.cache.get(url);
    if (!entry) return null;
    if (entry.expiresAt <= nowMs || !this.options.blobCache) {
      this.forget(url, entry);
      return null;
    }
    const body = await this.options.blobCache.get(entry.key).catch(() => null);
    if (!body || sniffImage(body) !== entry.contentType) {
      this.forget(url, entry);
      return null;
    }
    // Most recently used last; a newer entry stored meanwhile is kept as it is.
    if (this.cache.get(url) === entry) {
      this.cache.delete(url);
      this.cache.set(url, entry);
    } else if (!this.cache.has(url)) this.remember(url, entry);
    return { entry, body };
  }

  /** At most once a minute, drops expired entries (and their blobs) nobody asked for again. */
  private sweep(nowMs: number): void {
    if (nowMs - this.lastSweep < 60_000) return;
    this.lastSweep = nowMs;
    for (const [url, entry] of [...this.cache]) {
      if (entry.expiresAt <= nowMs) this.forget(url, entry);
    }
  }

  /** Stores an index entry, replacing (and releasing) any previous one for the URL. */
  private remember(url: string, entry: CacheEntry): void {
    const previous = this.cache.get(url);
    if (previous) this.forget(url, previous);
    this.cache.set(url, entry);
    this.holders.set(entry.key, (this.holders.get(entry.key) ?? 0) + 1);
    for (const [oldest, old] of this.cache) {
      if (this.cache.size <= IMAGE_PROXY_POLICY.maxCacheEntries) break;
      this.forget(oldest, old);
    }
  }

  /** Drops an index entry; its blob goes with it once no entry holds it. */
  private forget(url: string, entry: CacheEntry): void {
    if (this.cache.get(url) !== entry) return;
    this.cache.delete(url);
    const left = (this.holders.get(entry.key) ?? 1) - 1;
    if (left > 0) {
      this.holders.set(entry.key, left);
      return;
    }
    this.holders.delete(entry.key);
    void this.options.blobCache?.delete(entry.key).catch(() => {});
  }

  private fetchShared(url: string): Promise<Fetched> {
    let pending = this.inFlight.get(url);
    if (!pending) {
      pending = this.fetchAndCache(url).finally(() => this.inFlight.delete(url));
      this.inFlight.set(url, pending);
    }
    return pending;
  }

  private async fetchAndCache(url: string): Promise<Fetched> {
    const fetched = await fetchImage(url, this.options);
    const cache = this.options.blobCache;
    if (fetched.ok && cache) {
      const key = await cache.put(fetched.body).catch(() => null);
      if (key) {
        this.remember(url, {
          key,
          contentType: fetched.contentType,
          expiresAt: this.now() + this.cacheTtlMs,
        });
      }
    }
    return fetched;
  }
}

const TOKEN_REFUSALS = {
  malformed: 'malformed_token',
  invalid: 'invalid_token',
  expired: 'expired_token',
} as const;

function maxAge(ms: number): number {
  return Math.max(0, Math.floor(ms / 1000));
}

/** One GET under the policy: steps 2 to 4. Never throws. */
export async function fetchImage(
  url: string,
  options: Pick<ImageProxyOptions, 'resolve' | 'dial' | 'timeoutMs' | 'maxBytes'> = {},
): Promise<Fetched> {
  const response = await safeRequest(url, {
    method: 'GET',
    // Nothing of the client's request: a fixed agent and accept, no cookie, no referrer.
    headers: { accept: IMAGE_PROXY_POLICY.accept, 'user-agent': IMAGE_PROXY_POLICY.userAgent },
    followStatuses: IMAGE_PROXY_POLICY.followStatuses,
    maxRedirects: IMAGE_PROXY_POLICY.maxRedirects,
    maxBodyBytes: options.maxBytes ?? IMAGE_PROXY_POLICY.maxBytes,
    bodyMode: 'read',
    timeoutMs: options.timeoutMs ?? IMAGE_PROXY_POLICY.timeoutMs,
    checkUrl: checkImageUrl,
    ...(options.resolve ? { resolve: options.resolve } : {}),
    ...(options.dial ? { dial: options.dial } : {}),
  });
  if (!response.ok) return { ok: false, code: response.code };
  if (response.status !== 200) return { ok: false, code: 'http_error' };
  const contentType = sniffImage(response.body);
  if (!contentType) return { ok: false, code: 'not_image' };
  return { ok: true, contentType, body: response.body };
}
