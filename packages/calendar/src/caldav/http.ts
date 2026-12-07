// SPDX-License-Identifier: AGPL-3.0-only

// HTTP for CalDAV: Basic authentication with the account's (app-specific) password, redirects
// followed by hand so the credentials go only to HTTPS hosts (iCloud answers its well-known host
// with a redirect to the account's partition host, which `fetch` would follow without the
// Authorization header), and provider failures mapped to `ProviderError` codes.
//
// A refused login is `CalDavLoginRefused`, never `auth_revoked`: the mailbox's password still
// works for IMAP (the CalDAV login can be a different name), so a calendar refusal must not
// mark the mailbox for re-linking.
import { ProviderError } from '@cophrase/mail-providers';
import { isBlockedAddress } from '@cophrase/mail-providers/imap';
import { lookup as dnsLookup } from 'node:dns';
import { isIP, type LookupFunction } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';

/** The CalDAV server refused the login (wrong name or password, or the password was revoked). */
export class CalDavLoginRefused extends Error {
  constructor() {
    super('The CalDAV server refused the login');
    this.name = 'CalDavLoginRefused';
  }
}

export interface CalDavHttpOptions {
  username: string;
  getPassword: () => Promise<string>;
  /** Injected for tests (the fake server); defaults to `fetch`. */
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
  /** Plain HTTP allowed (tests on loopback). Credentials still never leave for another host. */
  allowHttp?: boolean;
  /** Each request's own limit. */
  timeoutMs?: number;
}

export interface DavReply {
  status: number;
  url: string;
  headers: Headers;
  body: string;
}

const MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 30_000;
/** Bodies beyond this are refused (a single event or a page of them stays far below). */
const MAX_BODY_BYTES = 32 * 1024 * 1024;

function retryAfterMs(headers: Headers): number | null {
  const value = headers.get('retry-after');
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

/** The body as text, counted as it arrives: a server cannot get past the cap by its headers. */
async function readBody(response: Response): Promise<string> {
  const tooLarge = () => new ProviderError('provider', 'CalDAV response too large');
  const length = Number(response.headers.get('content-length') ?? '0');
  if (length > MAX_BODY_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export class CalDavHttp {
  readonly #options: CalDavHttpOptions;
  readonly #fetch: typeof globalThis.fetch;

  constructor(options: CalDavHttpOptions) {
    this.#options = options;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  #allowed(url: URL): boolean {
    return (
      url.protocol === 'https:' || (this.#options.allowHttp === true && url.protocol === 'http:')
    );
  }

  /**
   * One request, redirects followed (method and body kept, as WebDAV clients do). Throws
   * `CalDavLoginRefused` on 401, `rate_limited` on 429/503 with Retry-After, `network` when
   * unreachable; any other status is returned for the caller to judge.
   */
  async request(
    method: string,
    target: string | URL,
    init: { headers?: Record<string, string>; body?: string } = {},
  ): Promise<DavReply> {
    let url = new URL(target);
    const origin = url.origin;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (!this.#allowed(url)) {
        throw new ProviderError('invalid_request', 'CalDAV servers are reached over HTTPS only');
      }
      const password = await this.#options.getPassword();
      const auth = Buffer.from(`${this.#options.username}:${password}`, 'utf8').toString('base64');
      const timeout = AbortSignal.timeout(this.#options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      const signal = this.#options.signal
        ? AbortSignal.any([this.#options.signal, timeout])
        : timeout;
      let response: Response;
      try {
        response = await this.#fetch(url, {
          method,
          redirect: 'manual',
          signal,
          headers: {
            // Credentials go to the first host and to HTTPS redirect targets only.
            ...(url.origin === origin || url.protocol === 'https:'
              ? { authorization: `Basic ${auth}` }
              : {}),
            ...(init.body !== undefined
              ? {
                  'content-type':
                    init.headers?.['content-type'] ?? 'application/xml; charset=utf-8',
                }
              : {}),
            ...init.headers,
          },
          ...(init.body !== undefined ? { body: init.body } : {}),
        });
      } catch (error) {
        if (this.#options.signal?.aborted) throw error;
        if (error instanceof ProviderError) throw error;
        throw new ProviderError('network', 'CalDAV server unreachable');
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => undefined);
        if (!location) throw new ProviderError('provider', 'CalDAV redirect without a location');
        url = new URL(location, url);
        continue;
      }
      if (response.status === 401) {
        await response.body?.cancel().catch(() => undefined);
        throw new CalDavLoginRefused();
      }
      if (
        response.status === 429 ||
        (response.status === 503 && response.headers.has('retry-after'))
      ) {
        await response.body?.cancel().catch(() => undefined);
        const wait = retryAfterMs(response.headers);
        throw new ProviderError('rate_limited', 'CalDAV server throttled the request', wait, {
          status: response.status,
          ...(wait !== null ? { retryAfterMs: wait, retryAfterFrom: 'header' as const } : {}),
        });
      }
      const body = await readBody(response);
      if (response.status >= 500) {
        throw new ProviderError('provider', `CalDAV server error ${response.status}`, null, {
          status: response.status,
        });
      }
      return { status: response.status, url: url.toString(), headers: response.headers, body };
    }
    throw new ProviderError('provider', 'Too many CalDAV redirects');
  }
}

/** A refusal for a status the caller did not expect. */
export function unexpected(reply: DavReply, what: string): ProviderError {
  const code =
    reply.status === 404 || reply.status === 410
      ? 'not_found'
      : reply.status === 403 || reply.status === 400 || reply.status === 409 || reply.status === 415
        ? 'invalid_request'
        : 'provider';
  return new ProviderError(code, `CalDAV ${what} failed with ${reply.status}`, null, {
    status: reply.status,
  });
}

/**
 * A `fetch` for servers that link user-supplied CalDAV hosts: every connection's address is
 * checked against the ranges the server must not reach (loopback, private, link-local,
 * metadata) at connect time, so a name that later resolves elsewhere is checked again.
 */
export function publicOnlyFetch(): typeof globalThis.fetch {
  const lookup: LookupFunction = (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true, verbatim: true }, (error, addresses) => {
      if (error) return callback(error, '', 0);
      const list = (addresses as unknown as Array<{ address: string; family: number }>) ?? [];
      const allowed = list.filter((entry) => !isBlockedAddress(entry.address));
      if (list.length === 0 || allowed.length < list.length) {
        const refusal = Object.assign(new Error('CalDAV host not allowed'), { code: 'EACCES' });
        return callback(refusal, '', 0);
      }
      if (options.all) return callback(null, allowed);
      callback(null, allowed[0]!.address, allowed[0]!.family);
    });
  };
  const agent = new Agent({ connect: { lookup } });
  return (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (
      isIP(url.hostname.replace(/^\[|\]$/g, '')) &&
      isBlockedAddress(url.hostname.replace(/^\[|\]$/g, ''))
    ) {
      return Promise.reject(new ProviderError('invalid_request', 'CalDAV host not allowed'));
    }
    return undiciFetch(url, {
      ...(init as object),
      dispatcher: agent,
    }) as unknown as Promise<Response>;
  };
}
