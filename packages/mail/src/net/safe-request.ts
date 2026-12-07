// SPDX-License-Identifier: AGPL-3.0-only

// The one HTTP client for requests CoPhrase makes to addresses taken from mail (one-click
// unsubscribe, avatars, the image proxy). Where it may connect is decided by
// src/unsubscribe/policy.ts (`checkTargetUrl`, `checkResolvedAddresses`), or by a caller's own
// URL check built on it (src/image-proxy/policy.ts); this module only applies it:
// - every hop is checked (URL, then every resolved address), resolved once, and the connection
//   is pinned to the checked addresses (tried in order) through an undici Agent whose connector
//   never resolves the name again (the default dialer also checks the socket's peer is that
//   address);
// - names are resolved with c-ares (`dns.promises.Resolver`: A and AAAA, a timeout, cancelled on
//   abort) rather than `dns.lookup`, which holds a libuv thread until the OS gives up; at most
//   `MAX_CONCURRENT_LOOKUPS` lookups run at once;
// - only the caller's `followStatuses` redirects are followed, each re-checked, at most
//   `maxRedirects`; any other 3xx is refused;
// - one deadline for the whole exchange; at most `maxBodyBytes` of a body are read (`discard`
//   drops the rest, `read` refuses a longer body, `prefix` keeps the first `maxBodyBytes`);
// - no cookies, no referrer, no credentials. Errors carry a short code only: neither the URL nor
//   resolved addresses are logged or returned.
import { Resolver as DnsResolver } from 'node:dns/promises';
import { connect as tcpConnect, isIP, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { Agent, request, type buildConnector } from 'undici';
import {
  checkResolvedAddresses,
  checkTargetUrl,
  type ResolvedAddress,
  type UrlRefusal,
} from '../unsubscribe/policy.ts';

/** Resolves a hostname to all its addresses (A and AAAA); `signal` aborts the lookup. */
export type Resolver = (hostname: string, signal?: AbortSignal) => Promise<ResolvedAddress[]>;

export interface DialTarget {
  /** The checked address to connect to. */
  address: string;
  family: number;
  /** `https:` dials TLS; `http:` (only where the caller's URL check allows it) plain TCP. */
  protocol: 'https:' | 'http:';
  port: number;
  /** The URL hostname: TLS SNI and certificate check. */
  servername: string;
  signal: AbortSignal;
}

/** Opens the connection to a checked address; resolves once it is ready for HTTP. */
export type Dialer = (target: DialTarget) => Promise<Socket>;

/** Lookups in flight at once, across every caller of this module. */
export const MAX_CONCURRENT_LOOKUPS = 16;
let lookups = 0;
const lookupQueue: (() => void)[] = [];

/** Waits for a lookup slot; rejects when `signal` aborts first. */
function lookupSlot(signal: AbortSignal | undefined): Promise<() => void> {
  const release = () => {
    const next = lookupQueue.shift();
    if (next) next();
    else lookups -= 1;
  };
  if (lookups < MAX_CONCURRENT_LOOKUPS) {
    lookups += 1;
    return Promise.resolve(release);
  }
  return new Promise((resolve, reject) => {
    const take = () => {
      signal?.removeEventListener('abort', abort);
      resolve(release);
    };
    const abort = () => {
      const at = lookupQueue.indexOf(take);
      if (at !== -1) lookupQueue.splice(at, 1);
      reject(new Error('aborted'));
    };
    if (signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }
    signal?.addEventListener('abort', abort, { once: true });
    lookupQueue.push(take);
  });
}

/** No record of that family (or no such name): an empty answer, not a failure. */
const EMPTY_ANSWER = new Set(['ENODATA', 'ENOTFOUND', 'NXDOMAIN']);

async function family(
  query: Promise<string[]>,
  version: 4 | 6,
): Promise<ResolvedAddress[] | Error> {
  try {
    return (await query).map((address) => ({ address, family: version }));
  } catch (error) {
    const code = (error as { code?: string }).code ?? '';
    return EMPTY_ANSWER.has(code) ? [] : (error as Error);
  }
}

export interface DnsResolverOptions {
  /** DNS servers (`ip` or `ip:port`); default the system's. */
  servers?: string[];
  /** Per-query timeout. Default 2 s. */
  timeoutMs?: number;
  /** Tries per query. Default 2. */
  tries?: number;
}

/**
 * A and AAAA through c-ares, cancelled when `signal` aborts. Names answered only by the hosts
 * file do not resolve (no request goes to them).
 */
export function createDnsResolver(options: DnsResolverOptions = {}): Resolver {
  return (hostname, signal) => resolveWith(options, hostname, signal);
}

async function resolveWith(
  options: DnsResolverOptions,
  hostname: string,
  signal: AbortSignal | undefined,
): Promise<ResolvedAddress[]> {
  const release = await lookupSlot(signal);
  if (signal?.aborted) {
    release();
    throw new Error('aborted');
  }
  const resolver = new DnsResolver({
    timeout: options.timeoutMs ?? 2000,
    tries: options.tries ?? 2,
  });
  if (options.servers) resolver.setServers(options.servers);
  const cancel = () => resolver.cancel();
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const [v4, v6] = await Promise.all([
      family(resolver.resolve4(hostname), 4),
      family(resolver.resolve6(hostname), 6),
    ]);
    if (v4 instanceof Error && v6 instanceof Error) throw v4;
    return [...(v4 instanceof Error ? [] : v4), ...(v6 instanceof Error ? [] : v6)];
  } finally {
    signal?.removeEventListener('abort', cancel);
    release();
  }
}

/** The default resolver: system DNS servers, 2 s per query, two tries. */
export const systemResolver: Resolver = createDnsResolver();

export type SafeRequestErrorCode =
  | 'invalid_url'
  | 'not_https'
  | 'credentials'
  | 'ip_literal'
  | 'port'
  | 'no_address'
  | 'blocked_address'
  | 'redirect_method'
  | 'redirect_limit'
  | 'redirect_invalid'
  | 'too_large'
  | 'timeout'
  | 'network';

export interface SafeRequestOptions {
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  /** Redirect statuses followed (re-checked per hop); any other 3xx is `redirect_method`. */
  followStatuses: readonly number[];
  maxRedirects: number;
  maxBodyBytes: number;
  /**
   * `discard`: read at most `maxBodyBytes`, drop it. `read`: return it, refuse longer. `prefix`:
   * return at most the first `maxBodyBytes` and drop the rest (an HTML page scanned for links).
   */
  bodyMode: 'discard' | 'read' | 'prefix';
  timeoutMs: number;
  /** Injected for tests; defaults to the system resolver. */
  resolve?: Resolver;
  /** Injected for tests (a socket to a local server); defaults to TLS on the pinned address. */
  dial?: Dialer;
  /**
   * The URL check for every hop. Default `checkTargetUrl` (`https` on 443 to a DNS hostname).
   * A caller's own check must return only `http:` or `https:` URLs.
   */
  checkUrl?: (raw: string) => { ok: true; url: URL } | { ok: false; reason: UrlRefusal };
}

export type SafeResponse =
  /** `url`: the URL that answered (after redirects), for resolving relative references. */
  | { ok: true; status: number; contentType: string; body: Uint8Array; url?: string }
  | { ok: false; code: SafeRequestErrorCode };

class Refused extends Error {
  readonly code: SafeRequestErrorCode;

  constructor(code: SafeRequestErrorCode) {
    super(code);
    this.code = code;
  }
}

function normalizeAddress(address: string | undefined): string {
  return (address ?? '').toLowerCase().replace(/^::ffff:(?=\d+\.)/, '');
}

const tlsDial: Dialer = (target) =>
  new Promise<Socket>((resolve, reject) => {
    const socket = tlsConnect({
      host: target.address,
      port: target.port,
      // The certificate is checked against the URL's hostname, not the address.
      servername: target.servername,
      ALPNProtocols: ['http/1.1'],
    });
    const abort = () => {
      socket.destroy();
      reject(new Error('aborted'));
    };
    target.signal.addEventListener('abort', abort, { once: true });
    socket.once('secureConnect', () => {
      target.signal.removeEventListener('abort', abort);
      // Belt and braces: the peer is the address that was checked.
      if (normalizeAddress(socket.remoteAddress) !== normalizeAddress(target.address)) {
        socket.destroy();
        reject(new Refused('blocked_address'));
        return;
      }
      resolve(socket);
    });
    socket.once('error', (error: Error) => {
      target.signal.removeEventListener('abort', abort);
      reject(error);
    });
  });

const tcpDial: Dialer = (target) =>
  new Promise<Socket>((resolve, reject) => {
    const socket = tcpConnect({ host: target.address, port: target.port });
    const abort = () => {
      socket.destroy();
      reject(new Error('aborted'));
    };
    target.signal.addEventListener('abort', abort, { once: true });
    socket.once('connect', () => {
      target.signal.removeEventListener('abort', abort);
      if (normalizeAddress(socket.remoteAddress) !== normalizeAddress(target.address)) {
        socket.destroy();
        reject(new Refused('blocked_address'));
        return;
      }
      resolve(socket);
    });
    socket.once('error', (error: Error) => {
      target.signal.removeEventListener('abort', abort);
      reject(error);
    });
  });

/** TLS for `https:`, plain TCP for `http:`. */
const defaultDial: Dialer = (target) =>
  target.protocol === 'https:' ? tlsDial(target) : tcpDial(target);

/**
 * An Agent bound to the checked addresses: it refuses any other host and dials only those, in
 * order, moving to the next when one fails to connect.
 */
function pinnedAgent(
  url: URL,
  pinned: readonly ResolvedAddress[],
  dial: Dialer,
  signal: AbortSignal,
): Agent {
  const hostname = url.hostname.toLowerCase();
  const protocol = url.protocol === 'http:' ? 'http:' : 'https:';
  const port = url.port === '' ? (protocol === 'https:' ? 443 : 80) : Number(url.port);
  const connector: buildConnector.connector = (options, callback) => {
    if (options.hostname.toLowerCase() !== hostname) {
      callback(new Refused('blocked_address'), null);
      return;
    }
    void (async () => {
      let last: unknown = new Error('dial');
      for (const address of pinned) {
        if (signal.aborted) break;
        try {
          const socket = await dial({
            address: address.address,
            family: address.family,
            protocol,
            port,
            servername: hostname,
            signal,
          });
          callback(null, socket);
          return;
        } catch (error) {
          last = error;
          // A peer that is not the checked address is not retried elsewhere.
          if (error instanceof Refused) break;
        }
      }
      callback(last instanceof Error ? last : new Error('dial'), null);
    })();
  };
  return new Agent({ connect: connector, pipelining: 0, connections: 1 });
}

/** Reads at most `limit` bytes; `overflow` when the body is longer (leaving the loop closes it). */
async function readCapped(
  body: AsyncIterable<Uint8Array>,
  limit: number,
): Promise<Uint8Array | 'overflow'> {
  const chunks: Uint8Array[] = [];
  let read = 0;
  for await (const chunk of body) {
    read += chunk.byteLength;
    if (read > limit) return 'overflow';
    chunks.push(chunk);
  }
  const out = new Uint8Array(read);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/** The first `limit` bytes of a body; the rest is not read (the connection is dropped). */
async function readPrefix(
  body: AsyncIterable<Uint8Array> & { destroy?: () => unknown },
  limit: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const out = new Uint8Array(limit);
  let read = 0;
  for await (const chunk of body) {
    const take = Math.min(chunk.byteLength, limit - read);
    out.set(chunk.subarray(0, take), read);
    read += take;
    if (read >= limit) break;
  }
  if (signal.aborted) throw new Error('aborted');
  return out.slice(0, read);
}

/**
 * Reads and drops at most `limit` bytes so the stream closes without an error. A body still
 * arriving at the deadline is a timeout, not a success.
 */
async function discard(
  body: { dump(options?: { limit?: number }): Promise<void> },
  limit: number,
  signal: AbortSignal,
): Promise<void> {
  await body.dump({ limit }).catch(() => {});
  if (signal.aborted) throw new Error('aborted');
}

function withSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('aborted'));
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error('aborted'));
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(error instanceof Error ? error : new Error('resolve'));
      },
    );
  });
}

/** Makes the request under the policy. Never throws: every failure is a code. */
export async function safeRequest(
  target: string,
  options: SafeRequestOptions,
): Promise<SafeResponse> {
  const resolve = options.resolve ?? systemResolver;
  const dial = options.dial ?? defaultDial;
  const check = options.checkUrl ?? checkTargetUrl;
  const signal = AbortSignal.timeout(options.timeoutMs);
  let current = target;
  try {
    for (let hops = 0; ; hops += 1) {
      const checked = check(current);
      if (!checked.ok) throw new Refused(checked.reason);
      const url = checked.url;
      const hostname = url.hostname.toLowerCase();
      // Resolved once per hop; the connection below never resolves again.
      const addresses = (await withSignal(resolve(hostname, signal), signal)).filter((entry) =>
        isIP(entry.address),
      );
      const pinned = checkResolvedAddresses(addresses);
      if (!pinned.ok) throw new Refused(pinned.reason);
      // Every address passed the check; the first is tried first.
      const agent = pinnedAgent(url, addresses, dial, signal);
      try {
        const response = await request(url, {
          method: options.method,
          dispatcher: agent,
          signal,
          headers: options.headers,
          ...(options.body !== undefined ? { body: options.body } : {}),
        });
        const status = response.statusCode;
        if (status >= 300 && status <= 399) {
          await discard(response.body, options.maxBodyBytes, signal);
          if (!options.followStatuses.includes(status)) throw new Refused('redirect_method');
          if (hops >= options.maxRedirects) throw new Refused('redirect_limit');
          const location = response.headers.location;
          const next = Array.isArray(location) ? location[0] : location;
          if (!next) throw new Refused('redirect_invalid');
          try {
            current = new URL(next, url).toString();
          } catch {
            throw new Refused('redirect_invalid');
          }
          continue;
        }
        const header = response.headers['content-type'];
        const contentType = (Array.isArray(header) ? header[0] : header) ?? '';
        if (options.bodyMode === 'discard' || status < 200 || status >= 300) {
          await discard(response.body, options.maxBodyBytes, signal);
          return { ok: true, status, contentType, body: new Uint8Array(0), url: url.toString() };
        }
        if (options.bodyMode === 'prefix') {
          const body = await readPrefix(response.body, options.maxBodyBytes, signal);
          return { ok: true, status, contentType, body, url: url.toString() };
        }
        const declared = Number(response.headers['content-length']);
        if (Number.isFinite(declared) && declared > options.maxBodyBytes) {
          await discard(response.body, 0, signal);
          throw new Refused('too_large');
        }
        const body = await readCapped(response.body, options.maxBodyBytes);
        if (body === 'overflow') throw new Refused('too_large');
        return { ok: true, status, contentType, body, url: url.toString() };
      } finally {
        await agent.destroy().catch(() => {});
      }
    }
  } catch (error) {
    if (error instanceof Refused) return { ok: false, code: error.code };
    if (signal.aborted) return { ok: false, code: 'timeout' };
    const cause = (error as { cause?: unknown }).cause;
    if (cause instanceof Refused) return { ok: false, code: cause.code };
    return { ok: false, code: 'network' };
  }
}
