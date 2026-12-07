// SPDX-License-Identifier: AGPL-3.0-only

// The unsubscribe policy, in one module so it can be reviewed as a whole. Everything that decides
// whether CoPhrase makes a network request on the user's behalf, and where to, lives here; the
// HTTP client (client.ts) and the command (command.ts) only apply these rules.
//
// 1. When: only `mail.unsubscribe`, which the client sends on the user's click. Sync, rules and
//    AI never call it (nothing else imports the client).
// 2. Which method (`unsubscribeMethod`):
//    - one-click (RFC 8058) needs, in the message's raw headers re-read from the provider on
//      the click (never the copy stored at ingest): an `https` URI in `List-Unsubscribe`, the
//      exact `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, DKIM `pass` for some domain in
//      the TOP-MOST `Authentication-Results`, which must be the one the mailbox's own receiving
//      server added (its authserv-id), and a DKIM signature of that domain that CoPhrase itself
//      verifies (dkim.ts: key from DNS, header hash checked) and whose `h=` covers both
//      headers, each either present once or oversigned (`h=` names it more often than it
//      occurs, so a copy added above the signed one would have broken the signature).
//      Lower `Authentication-Results` are never read: anyone can write one into a message, and
//      the receiving server only vouches for the header it prepended (receivers also remove
//      headers claiming their authserv-id, RFC 8601 section 5). Unverified DKIM-Signature
//      headers are never trusted for anything.
//    - otherwise an `https` URI opens in the system browser after the client confirms its host;
//    - `mailto:` only is unavailable until sending exists.
// 3. Where (`checkTargetUrl`, `checkResolvedAddresses`, `isForbiddenAddress`): `https` on port
//    443 with a DNS hostname (no IP literals, no credentials). The hostname is resolved once per
//    hop and EVERY address must be public: loopback, private, link-local, CGNAT, ULA, multicast,
//    documentation, benchmarking, cloud metadata, IPv4-mapped/compatible, NAT64 and 6to4/Teredo
//    addresses are refused. The connection is pinned to a checked address (no second lookup, so
//    a DNS answer that changes between check and connect cannot redirect it).
// 4. How: a POST of `List-Unsubscribe=One-Click`, no cookies, no referrer, no credentials;
//    only 307/308 redirects (they keep the POST), at most 3, each re-checked from step 3;
//    301/302/303 are refused (they turn the POST into a GET on another URL); 10 s for the whole
//    exchange; at most 64 KB of the response body is read, then the body is discarded.
// 5. How often: 10 requests per user per minute.
// 6. What is kept: the target host and outcome (`mail.unsubscribes`), never the URL, which may
//    carry a subscriber token. Logs carry neither.
import { isIP } from 'node:net';
import { captureHeaders } from '@cophrase/mail-providers';
import type { MessageUnsubscribe } from '../schema.ts';
import { dkimPassDomains, trustedTopResults, type ReceiverTrust } from '../auth-results.ts';
import { verifiedSignatures, type RawHeader, type TxtResolver } from './dkim.ts';
import { listHeadersFrom } from './headers.ts';

export const UNSUBSCRIBE_POLICY = {
  /** The whole exchange, redirects included. */
  timeoutMs: 10_000,
  maxRedirects: 3,
  /** Redirects that keep the method and body (RFC 9110 15.4.8, 15.4.9). */
  followStatuses: [307, 308] as readonly number[],
  /** Response body bytes read before the rest is discarded. */
  maxBodyBytes: 64 * 1024,
  port: 443,
  perUserPerMinute: 10,
  maxUrlLength: 2048,
  /** The one-click request body (RFC 8058 section 3.1). */
  body: 'List-Unsubscribe=One-Click',
} as const;

// ---------------------------------------------------------------------------------------------
// Target URLs

/** A DNS name whose last label is alphabetic or an IDN (`xn--`) top-level domain. */
const DOMAIN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/i;
/** Names that resolve locally whatever DNS says. */
const LOCAL_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.lan'];

export type UrlRefusal = 'invalid_url' | 'not_https' | 'credentials' | 'ip_literal' | 'port';

/**
 * Whether a `List-Unsubscribe` URI may be stored and shown: `https`, a DNS hostname, no
 * credentials, not too long. (The one-click POST additionally needs port 443.)
 */
export function storableHttps(raw: string): URL | null {
  const checked = checkUrl(raw, { requirePort: false });
  return checked.ok ? checked.url : null;
}

/** Whether a URL may be the target of a one-click POST (each redirect hop is checked too). */
export function checkTargetUrl(
  raw: string,
): { ok: true; url: URL } | { ok: false; reason: UrlRefusal } {
  return checkUrl(raw, { requirePort: true });
}

function checkUrl(
  raw: string,
  options: { requirePort: boolean },
): { ok: true; url: URL } | { ok: false; reason: UrlRefusal } {
  if (raw.length > UNSUBSCRIBE_POLICY.maxUrlLength) return { ok: false, reason: 'invalid_url' };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }
  if (url.protocol !== 'https:') return { ok: false, reason: 'not_https' };
  if (url.username !== '' || url.password !== '') return { ok: false, reason: 'credentials' };
  const hostRefusal = checkHostname(url.hostname);
  if (hostRefusal) return { ok: false, reason: hostRefusal };
  if (options.requirePort && url.port !== '' && Number(url.port) !== UNSUBSCRIBE_POLICY.port) {
    return { ok: false, reason: 'port' };
  }
  return { ok: true, url };
}

/**
 * Why a URL hostname is refused, or null for a plain public DNS name: no IP literals, no
 * `localhost` and no names that resolve locally whatever DNS says.
 */
export function checkHostname(hostname: string): 'ip_literal' | 'invalid_url' | null {
  const host = hostname.toLowerCase();
  if (host.startsWith('[') || isIP(host) !== 0) return 'ip_literal';
  if (host === 'localhost' || LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return 'ip_literal';
  }
  // WHATWG URL parsing turns `0x7f.1` or `2130706433` into an IPv4 literal, caught above;
  // anything that is not a plain DNS name is refused.
  if (!DOMAIN.test(host)) return 'invalid_url';
  return null;
}

// ---------------------------------------------------------------------------------------------
// Resolved addresses

/** IPv4 ranges that are not the public internet (RFC 6890 and friends). */
const IPV4_BLOCKED: readonly [string, number][] = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // CGNAT, includes 100.100.100.200 (a cloud metadata address)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, includes 169.254.169.254 (cloud metadata)
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, includes 255.255.255.255
];

/**
 * IPv6 ranges that are not plain public unicast. Every range that embeds an IPv4 address
 * (mapped, compatible, NAT64, 6to4, Teredo) is refused outright rather than judged by the IPv4
 * address inside: the request is never made over a translation the server cannot see through.
 */
const IPV6_BLOCKED: readonly [string, number][] = [
  ['::', 96], // unspecified, loopback (::1) and IPv4-compatible (deprecated)
  ['::ffff:0:0', 96], // IPv4-mapped
  ['::ffff:0:0:0', 96], // IPv4-translated (RFC 2765)
  ['64:ff9b::', 96], // NAT64
  ['64:ff9b:1::', 48], // local-use NAT64
  ['100::', 64], // discard
  ['2001::', 32], // Teredo
  ['2001:2::', 48], // benchmarking
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4
  ['3fff::', 20], // documentation
  ['fc00::', 7], // unique local, includes fd00:ec2::254 (cloud metadata)
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
];

/** 2000::/3: the only IPv6 space allocated for global unicast. */
const GLOBAL_UNICAST: readonly [string, number] = ['2000::', 3];

function ipv4Value(address: string): number | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const byte = Number(part);
    if (byte > 255) return null;
    value = value * 256 + byte;
  }
  return value;
}

/** The 128-bit value of an IPv6 address (dotted IPv4 tails allowed), or null. */
function ipv6Value(address: string): bigint | null {
  if (address.includes('%')) return null; // zone ids name an interface: never public
  let text = address.toLowerCase();
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = ipv4Value(tail);
    if (v4 === null) return null;
    text = `${text.slice(0, lastColon + 1)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...rest];
  let value = 0n;
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    value = (value << 16n) | BigInt(parseInt(group, 16));
  }
  return value;
}

function inRange4(value: number, [network, prefix]: readonly [string, number]): boolean {
  const base = ipv4Value(network)!;
  const size = 2 ** (32 - prefix);
  return value >= base && value < base + size;
}

function inRange6(value: bigint, [network, prefix]: readonly [string, number]): boolean {
  const shift = BigInt(128 - prefix);
  return value >> shift === ipv6Value(network)! >> shift;
}

/** Whether a resolved address must never be connected to. Anything unparsable counts. */
export function isForbiddenAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const value = ipv4Value(address);
    return value === null || IPV4_BLOCKED.some((range) => inRange4(value, range));
  }
  if (family === 6) {
    const value = ipv6Value(address);
    // Only global unicast (2000::/3) can be public; within it the deny-list applies.
    if (value === null || !inRange6(value, GLOBAL_UNICAST)) return true;
    return IPV6_BLOCKED.some((range) => inRange6(value, range));
  }
  return true;
}

export interface ResolvedAddress {
  address: string;
  family: number;
}

/**
 * The address to pin the connection to, after checking every resolved address. One bad
 * address refuses the host: a name that also points inward is not trusted for the others.
 */
export function checkResolvedAddresses(
  addresses: readonly ResolvedAddress[],
): { ok: true; pinned: ResolvedAddress } | { ok: false; reason: 'no_address' | 'blocked_address' } {
  if (addresses.length === 0) return { ok: false, reason: 'no_address' };
  if (addresses.some((entry) => isForbiddenAddress(entry.address))) {
    return { ok: false, reason: 'blocked_address' };
  }
  return { ok: true, pinned: addresses[0]! };
}

// ---------------------------------------------------------------------------------------------
// Redirects

export type RedirectDecision =
  | { kind: 'final' }
  | { kind: 'follow'; location: string }
  | { kind: 'refuse'; reason: 'redirect_method' | 'redirect_limit' | 'redirect_invalid' };

/** What to do with a response status: done, follow (307/308 only, re-checked), or refuse. */
export function redirectDecision(
  status: number,
  location: string | null,
  current: URL,
  hops: number,
): RedirectDecision {
  if (status < 300 || status > 399) return { kind: 'final' };
  if (!UNSUBSCRIBE_POLICY.followStatuses.includes(status)) {
    return { kind: 'refuse', reason: 'redirect_method' };
  }
  if (hops >= UNSUBSCRIBE_POLICY.maxRedirects) return { kind: 'refuse', reason: 'redirect_limit' };
  if (!location) return { kind: 'refuse', reason: 'redirect_invalid' };
  try {
    return { kind: 'follow', location: new URL(location, current).toString() };
  } catch {
    return { kind: 'refuse', reason: 'redirect_invalid' };
  }
}

// ---------------------------------------------------------------------------------------------
// Sender authentication: the shared rules in ../auth-results.ts.

export {
  DEFAULT_RECEIVER_TRUST,
  parseAuthenticationResults,
  type AuthResult,
  type ParsedAuthenticationResults,
  type ReceiverTrust,
} from '../auth-results.ts';

export type OneClickVerdict =
  | { kind: 'verified'; https: string }
  | {
      kind: 'refused';
      reason:
        | 'no_headers'
        | 'no_one_click'
        | 'untrusted_receiver'
        | 'no_dkim_pass'
        | 'headers_not_signed'
        | 'repeated_headers'
        | 'too_many_signatures';
    };

const named = (headers: readonly RawHeader[], name: string) =>
  headers.filter((header) => header.name.trim().toLowerCase() === name);

/**
 * Whether a one-click request is allowed (see the header comment, step 2), judged on the full
 * raw header list the provider returned for this click.
 */
export async function oneClickVerdict(
  headers: readonly RawHeader[] | null,
  trust: ReceiverTrust,
  options: { resolveTxt?: TxtResolver; now?: Date } = {},
): Promise<OneClickVerdict> {
  if (!headers || headers.length === 0) return { kind: 'refused', reason: 'no_headers' };
  const listed = listHeadersFrom(captureHeaders(headers)).unsubscribe;
  if (!listed?.oneClick || !listed.https) return { kind: 'refused', reason: 'no_one_click' };
  // Only the top-most header, from the mailbox's receiver (../auth-results.ts, rule 1).
  const top = trustedTopResults(headers, trust);
  if (!top) return { kind: 'refused', reason: 'untrusted_receiver' };
  const passing = dkimPassDomains(top);
  if (passing.size === 0) return { kind: 'refused', reason: 'no_dkim_pass' };
  const verified = await verifiedSignatures(headers, {
    domains: passing,
    ...(options.resolveTxt ? { resolve: options.resolveTxt } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  if (verified === 'too_many') return { kind: 'refused', reason: 'too_many_signatures' };
  const counts = {
    'list-unsubscribe': named(headers, 'list-unsubscribe').length,
    'list-unsubscribe-post': named(headers, 'list-unsubscribe-post').length,
  };
  let repeated = false;
  for (const signature of verified) {
    if (!passing.has(signature.domain)) continue;
    const covers = (name: keyof typeof counts) => {
      const signed = signature.signedHeaders.filter((entry) => entry === name).length;
      if (signed === 0) return false;
      if (counts[name] === 1 || signed > counts[name]) return true;
      repeated = true;
      return false;
    };
    const both = [covers('list-unsubscribe'), covers('list-unsubscribe-post')];
    if (both.every(Boolean)) return { kind: 'verified', https: listed.https };
  }
  return { kind: 'refused', reason: repeated ? 'repeated_headers' : 'headers_not_signed' };
}

export type UnsubscribeMethod =
  | { kind: 'one_click'; url: URL }
  | { kind: 'browser'; url: URL }
  | { kind: 'unavailable'; reason: 'mailto_only' | 'none' };

/**
 * The method for a message once the one-click verdict is final: one-click when verified and
 * the target passes `checkTargetUrl`, else the browser for any stored `https` URI, else none.
 */
export function unsubscribeMethod(
  unsubscribe: MessageUnsubscribe | null,
  verdict: OneClickVerdict,
): UnsubscribeMethod {
  if (!unsubscribe) return { kind: 'unavailable', reason: 'none' };
  if (unsubscribe.https) {
    const stored = storableHttps(unsubscribe.https);
    if (stored) {
      // One-click posts to the URI from the verified headers, not the stored copy.
      const target = verdict.kind === 'verified' ? checkTargetUrl(verdict.https) : null;
      if (target?.ok) return { kind: 'one_click', url: target.url };
      return { kind: 'browser', url: stored };
    }
  }
  return unsubscribe.mailto
    ? { kind: 'unavailable', reason: 'mailto_only' }
    : { kind: 'unavailable', reason: 'none' };
}
