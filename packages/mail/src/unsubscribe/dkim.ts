// SPDX-License-Identifier: AGPL-3.0-only

// DKIM header-signature verification (RFC 6376 section 3.7, RFC 8463 for Ed25519) over a
// message's raw header list, for the one-click unsubscribe decision. Only the header hash is
// verified, not the body hash: the question is whether the signing domain signed the
// `List-Unsubscribe` headers we are about to act on, and the signed header block includes the
// signature's own `bh=`, so a valid `b=` proves exactly that whatever happened to the body.
//
// Deliberately narrow: `rsa-sha256` (keys ≥ 1024 bits) and `ed25519-sha256` only; `relaxed`
// header canonicalization only (`simple` needs the exact raw bytes, which providers do not all
// return); expired signatures (`x=`) fail; a key record must be `v=DKIM1` with a non-empty `p=`.
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { resolveTxt } from 'node:dns/promises';

export interface RawHeader {
  name: string;
  /** The header value; folding may already be undone (relaxed canonicalization unfolds anyway). */
  value: string;
}

/** TXT records for a name, each as its joined strings. Injected in tests. */
export type TxtResolver = (name: string) => Promise<string[]>;

export const systemTxtResolver: TxtResolver = async (name) =>
  (await resolveTxt(name)).map((chunks) => chunks.join(''));

export interface VerifiedSignature {
  /** Signing domain (`d=`), lowercased. */
  domain: string;
  /** Signed header names (`h=`), lowercased, repeats kept. */
  signedHeaders: string[];
}

export interface VerifyOptions {
  resolve?: TxtResolver;
  now?: Date;
  /** Only signatures of these domains are checked (and their keys looked up). */
  domains?: ReadonlySet<string>;
}

/** At most this many signatures are verified per message (each costs a DNS lookup). */
export const MAX_VERIFIED_SIGNATURES = 8;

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

/** Relaxed header canonicalization (RFC 6376 3.4.2), without the trailing CRLF. */
export function relaxedHeader(name: string, value: string): string {
  const canonical = value
    .replace(/\r?\n(?=[ \t])/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/[ \t]+$/, '')
    .replace(/^[ \t]+/, '');
  return `${name.trim().toLowerCase()}:${canonical}`;
}

/** The signature header with its `b=` value removed (RFC 6376 3.7, step 2). */
function withoutB(value: string): string {
  return value.replace(/(^|;)([ \t\r\n]*b[ \t\r\n]*=)[^;]*/i, '$1$2');
}

/** The data the signature is over: the selected headers, then the signature header. */
export function signedData(
  headers: readonly RawHeader[],
  signature: RawHeader,
  h: string[],
): string {
  const used = new Set<number>();
  const lines: string[] = [];
  for (const name of h) {
    // Bottom-up: the last instance not used yet (RFC 6376 5.4.2); a missing one adds nothing.
    for (let index = headers.length - 1; index >= 0; index -= 1) {
      if (used.has(index) || headers[index]!.name.trim().toLowerCase() !== name) continue;
      used.add(index);
      lines.push(`${relaxedHeader(headers[index]!.name, headers[index]!.value)}\r\n`);
      break;
    }
  }
  return lines.join('') + relaxedHeader(signature.name, withoutB(signature.value));
}

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

async function publicKey(
  domain: string,
  selector: string,
  algorithm: 'rsa' | 'ed25519',
  resolve: TxtResolver,
) {
  if (!/^[a-z0-9._-]{1,253}$/i.test(selector) || !/^[a-z0-9.-]{1,253}$/i.test(domain)) return null;
  let records: string[];
  try {
    records = await resolve(`${selector}._domainkey.${domain}`);
  } catch {
    return null;
  }
  // Exactly one key record; several are ambiguous.
  const keys = records.map(tagsOf).filter((tags) => tags.has('p'));
  if (keys.length !== 1) return null;
  const tags = keys[0]!;
  if ((tags.get('v') ?? 'DKIM1') !== 'DKIM1') return null;
  // `t=y`: the domain is testing DKIM and verifiers must not trust the result (RFC 6376 3.6.1).
  if ((tags.get('t') ?? '').toLowerCase().split(':').includes('y')) return null;
  if ((tags.get('k') ?? 'rsa').toLowerCase() !== algorithm) return null;
  const p = tags.get('p') ?? '';
  if (p === '') return null; // revoked
  try {
    const der = Buffer.from(p, 'base64');
    if (algorithm === 'ed25519') {
      if (der.length !== 32) return null;
      return createPublicKey({
        key: Buffer.concat([ED25519_SPKI_PREFIX, der]),
        format: 'der',
        type: 'spki',
      });
    }
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
    return key.asymmetricKeyType === 'rsa' && bits >= 1024 ? key : null;
  } catch {
    return null;
  }
}

/** Verifies one DKIM-Signature header; null when it does not verify. */
export async function verifySignature(
  headers: readonly RawHeader[],
  signature: RawHeader,
  options: VerifyOptions = {},
): Promise<VerifiedSignature | null> {
  const tags = tagsOf(signature.value);
  if (tags.get('v') !== '1') return null;
  const algorithm = tags.get('a')?.toLowerCase();
  if (algorithm !== 'rsa-sha256' && algorithm !== 'ed25519-sha256') return null;
  const canon = (tags.get('c') ?? 'simple/simple').toLowerCase().split('/')[0];
  if (canon !== 'relaxed') return null;
  const domain = tags.get('d')?.toLowerCase();
  const selector = tags.get('s');
  const h = (tags.get('h') ?? '')
    .split(':')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  const b = tags.get('b');
  if (!domain || !selector || !b || !h.includes('from')) return null;
  // Only domains the receiver reported a pass for are looked up: no DNS query for a name an
  // attacker chose.
  if (options.domains && !options.domains.has(domain)) return null;
  // `i=` must be the signing domain or a subdomain of it (RFC 6376 3.5).
  const identity = tags.get('i');
  if (identity !== undefined) {
    const at = identity.lastIndexOf('@');
    const identityDomain = (at === -1 ? '' : identity.slice(at + 1)).toLowerCase();
    if (identityDomain !== domain && !identityDomain.endsWith(`.${domain}`)) return null;
  }
  const now = (options.now ?? new Date()).getTime();
  const expires = tags.get('x');
  if (expires && (!/^\d{1,12}$/.test(expires) || Number(expires) * 1000 < now)) return null;
  // A signing time in the future (beyond clock skew) is refused.
  const signed = tags.get('t');
  if (signed && (!/^\d{1,12}$/.test(signed) || Number(signed) * 1000 > now + 5 * 60_000)) {
    return null;
  }
  const key = await publicKey(
    domain,
    selector,
    algorithm === 'rsa-sha256' ? 'rsa' : 'ed25519',
    options.resolve ?? systemTxtResolver,
  );
  if (!key) return null;
  const data = Buffer.from(signedData(headers, signature, h), 'utf8');
  const signatureBytes = Buffer.from(b, 'base64');
  try {
    const ok =
      algorithm === 'rsa-sha256'
        ? cryptoVerify('sha256', data, key, signatureBytes)
        : cryptoVerify(null, createHash('sha256').update(data).digest(), key, signatureBytes);
    return ok ? { domain, signedHeaders: h } : null;
  } catch {
    return null;
  }
}

/** Every DKIM-Signature in `headers` that verifies (at most `MAX_VERIFIED_SIGNATURES` tried). */
export async function verifiedSignatures(
  headers: readonly RawHeader[],
  options: VerifyOptions = {},
): Promise<VerifiedSignature[] | 'too_many'> {
  const signatures = headers.filter(
    (header) => header.name.trim().toLowerCase() === 'dkim-signature',
  );
  if (signatures.length > MAX_VERIFIED_SIGNATURES) return 'too_many';
  const out: VerifiedSignature[] = [];
  for (const signature of signatures) {
    const verified = await verifySignature(headers, signature, options);
    if (verified) out.push(verified);
  }
  return out;
}
