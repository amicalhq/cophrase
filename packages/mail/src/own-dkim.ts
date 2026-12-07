// SPDX-License-Identifier: AGPL-3.0-only

// Our own check of a message's From, for mailboxes whose receiving server nobody vouches for
// (IMAP servers other than iCloud; see auth-results.ts). It stands in for the receiver's DMARC
// verdict: the From domain is authenticated when a DKIM signature over the message verifies and
// its signing domain is aligned with the From domain (DMARC relaxed alignment: the same
// organizational domain). SPF cannot be checked after delivery (the connecting IP is gone); an
// aligned DKIM pass alone satisfies DMARC, so nothing is lost but mail that only SPF would pass.
//
// Unlike the one-click unsubscribe check (unsubscribe/dkim.ts, header hash only), this verifies
// the body hash too: a calendar invitation's content is in the body, and a validly signed header
// block must not vouch for a body someone swapped in. Refused, so the From stays
// unauthenticated: a body length limit (`l=`), which lets anyone append content; a signature
// that leaves `Content-Type` or `MIME-Version` (or any instance of them) unsigned
// (the invitation is read from that structure); more or fewer
// than one From header, or a From with more than one address; a From that is not the stored
// one; and anything the header verifier refuses (unsubscribe/dkim.ts).
import { createHash } from 'node:crypto';
import { getDomain } from 'tldts';
import {
  MAX_VERIFIED_SIGNATURES,
  systemTxtResolver,
  verifySignature,
  type RawHeader,
  type TxtResolver,
} from './unsubscribe/dkim.ts';

/** Messages larger than this are not read for the check (it then fails). */
export const OWN_DKIM_MAX_BYTES = 10 * 1024 * 1024;

export interface OwnDkimOptions {
  resolve?: TxtResolver;
  now?: Date;
}

/**
 * The check could not finish: a key lookup failed for a reason other than the name not existing
 * (a timeout, a failing server). The caller retries later instead of recording a failure.
 */
export class DkimTemporaryError extends Error {
  constructor() {
    super('A DKIM key lookup failed temporarily');
    this.name = 'DkimTemporaryError';
  }
}

/** DNS answers that mean "no such key" (permanent), as opposed to a lookup that failed. */
const PERMANENT_DNS = new Set(['ENOTFOUND', 'ENODATA', 'NXDOMAIN']);

function permanentDnsFailure(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : '';
  return PERMANENT_DNS.has(typeof code === 'string' ? code : message);
}

/** Splits a raw message into its header list (folding kept) and its body. */
export function splitMessage(raw: Uint8Array | string): { headers: RawHeader[]; body: string } {
  // latin1 keeps every byte as one character, so the body hash runs over the exact bytes.
  const text = typeof raw === 'string' ? raw : Buffer.from(raw).toString('latin1');
  const match = /\r?\n\r?\n/.exec(text);
  const block = match ? text.slice(0, match.index) : text;
  const body = match ? text.slice(match.index + match[0].length) : '';
  const headers: RawHeader[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && headers.length > 0) {
      headers[headers.length - 1]!.value += `\r\n${line}`;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    headers.push({ name: line.slice(0, colon), value: line.slice(colon + 1) });
  }
  return { headers, body };
}

/** Body canonicalization (RFC 6376 3.4.3 simple, 3.4.4 relaxed). */
export function canonicalBody(body: string, canonicalization: 'simple' | 'relaxed'): string {
  let lines = body.split(/\r?\n/);
  if (canonicalization === 'relaxed') {
    lines = lines.map((line) => line.replace(/[ \t]+/g, ' ').replace(/ $/, ''));
  }
  // Trailing empty lines are dropped (a split leaves one empty string after the final CRLF).
  while (lines.length > 0 && lines.at(-1) === '') lines.pop();
  if (lines.length === 0) return canonicalization === 'simple' ? '\r\n' : '';
  return `${lines.join('\r\n')}\r\n`;
}

function tagsOf(value: string): Map<string, string> {
  const tags = new Map<string, string>();
  for (const part of value.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim().toLowerCase();
    if (!tags.has(name)) tags.set(name, part.slice(eq + 1).replace(/[ \t\r\n]+/g, ''));
  }
  return tags;
}

/** The one address of a From header value, lowercased; null for none or several. */
export function singleFromAddress(value: string): string | null {
  // Comments and quoted display names may hold address-like text: drop them first.
  const stripped = value
    .replace(/\r?\n[ \t]+/g, ' ')
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/\((?:[^()\\]|\\.)*\)/g, ' ');
  if (/[,;]/.test(stripped)) return null;
  const angle = [...stripped.matchAll(/<([^<>]*)>/g)];
  if (angle.length > 1) return null;
  const address = (angle.length === 1 ? angle[0]![1]! : stripped).trim().toLowerCase();
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(address) ? address : null;
}

/** DMARC relaxed alignment: both domains have the same organizational domain. */
export function dkimAligned(signingDomain: string, fromDomain: string): boolean {
  // Private suffixes (github.io, a hosting provider's customer zones) count as public: one
  // customer's domain never aligns with another's.
  const options = { allowPrivateDomains: true };
  const organizational = getDomain(fromDomain, options);
  return organizational !== null && getDomain(signingDomain, options) === organizational;
}

/**
 * Headers that decide how the message (and its invitation part) is read. A signature must cover
 * every instance of each that the message has, and `Content-Type` at all: an unsigned (extra)
 * one would let a reader see a different structure than was signed. `Content-Transfer-Encoding`
 * is left out: iCloud does not sign it, and a top-level encoding cannot turn signed bytes into
 * a chosen invitation (multipart bodies must be 7bit, 8bit or binary).
 */
const STRUCTURE_HEADERS = ['from', 'content-type', 'mime-version'];

function coversStructure(headers: readonly RawHeader[], signedNames: readonly string[]): boolean {
  return STRUCTURE_HEADERS.every((name) => {
    const present = headers.filter((header) => header.name.trim().toLowerCase() === name).length;
    const signed = signedNames.filter((signedName) => signedName === name).length;
    return present <= signed && (name !== 'content-type' || signed > 0);
  });
}

/**
 * Whether the message's From (`fromEmail`, the stored address) is authenticated by an aligned,
 * fully verified DKIM signature. Fails closed: false on anything unexpected. Throws
 * `DkimTemporaryError` when no signature verified and a key lookup failed temporarily.
 */
export async function ownDkimAuthenticatesFrom(
  raw: Uint8Array | string,
  fromEmail: string | null | undefined,
  options: OwnDkimOptions = {},
): Promise<boolean> {
  const expected = (fromEmail ?? '').trim().toLowerCase();
  const fromDomain = expected.slice(expected.lastIndexOf('@') + 1);
  if (!expected.includes('@') || fromDomain === '') return false;
  const { headers, body } = splitMessage(raw);
  const froms = headers.filter((header) => header.name.trim().toLowerCase() === 'from');
  if (froms.length !== 1 || singleFromAddress(froms[0]!.value) !== expected) return false;
  const signatures = headers.filter(
    (header) => header.name.trim().toLowerCase() === 'dkim-signature',
  );
  if (signatures.length > MAX_VERIFIED_SIGNATURES) return false;
  const base = options.resolve ?? systemTxtResolver;
  let temporary = false;
  const resolve: TxtResolver = async (name) => {
    try {
      return await base(name);
    } catch (error) {
      if (!permanentDnsFailure(error)) temporary = true;
      throw error;
    }
  };
  const bodyHashes = new Map<string, string>();
  for (const signature of signatures) {
    const tags = tagsOf(signature.value);
    const domain = tags.get('d')?.toLowerCase();
    // Aligned signatures only: no DNS query for a domain unrelated to the From.
    if (!domain || !dkimAligned(domain, fromDomain)) continue;
    if (tags.has('l')) continue;
    const signedNames = (tags.get('h') ?? '').split(':').map((name) => name.trim().toLowerCase());
    if (!coversStructure(headers, signedNames)) continue;
    const bodyCanon = (tags.get('c') ?? 'simple/simple').toLowerCase().split('/')[1] ?? 'simple';
    if (bodyCanon !== 'simple' && bodyCanon !== 'relaxed') continue;
    const bh = tags.get('bh');
    if (!bh) continue;
    let hash = bodyHashes.get(bodyCanon);
    if (hash === undefined) {
      hash = createHash('sha256')
        .update(Buffer.from(canonicalBody(body, bodyCanon), 'latin1'))
        .digest('base64');
      bodyHashes.set(bodyCanon, hash);
    }
    if (hash !== bh) continue;
    const verified = await verifySignature(headers, signature, {
      domains: new Set([domain]),
      resolve,
      ...(options.now ? { now: options.now } : {}),
    });
    if (verified) return true;
  }
  if (temporary) throw new DkimTemporaryError();
  return false;
}
