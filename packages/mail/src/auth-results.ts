// SPDX-License-Identifier: AGPL-3.0-only

// The one place that decides what a message's `Authentication-Results` vouch for. Used by
// one-click unsubscribe (unsubscribe/policy.ts), remote images per sender (module.ts), the
// screener's "known sender" and VIP (senders/ingest.ts), and calendar invitations (through
// `messages.from_authenticated`). Rules:
//
// 0. Trust is per mailbox: its provider, and for IMAP its server (`trustFor`). It is configured
//    once (`configureReceiverTrust`, from the mail module's options) and read through `trustFor`
//    by every path.
// 1. Only the receiver's own headers are read: the TOP-MOST `Authentication-Results` header when
//    the mailbox's receiving server wrote it (`ReceiverTrust`: its authserv-id; Exchange Online
//    writes none and Outlook.com writes `mx.microsoft.com`, both accepted for Microsoft mailboxes
//    only). Anyone can put such a header into a message; receivers prepend theirs and remove or
//    rename ones already there (RFC 8601 section 5; Microsoft renames them
//    `Authentication-Results-Original`), so the top-most header of a message read from the
//    provider is the receiver's own. That prepending is the whole defence: the authserv-id names
//    the writer, it does not prove it, and accepting an id is exactly as wide as accepting a
//    missing one (`allowMissingId`). Lower headers are never read. Other providers' ids (and
//    IMAP servers nobody vouches for) never accept Microsoft's form.
//    iCloud Mail (`imap.mail.me.com`) writes one header per method instead, each with its own
//    id, in a fixed block: `bimi`, `arc`, `dmarc`, `dkim-verifier` (one per signature) and last
//    `spf.icloud.com` (lowest, written first). It does NOT remove or rename headers a sender
//    put in the message (seen on mail submitted through iCloud itself). So for iCloud the block
//    is read from the top down to its closing `spf.icloud.com` header (`blockEndId`): every
//    header in it must carry one of Apple's ids, and nothing below the first `spf.icloud.com`
//    is read, so a sender's copies sit below Apple's real block and are never reached. Mail
//    submitted through iCloud gets no block at all, so a sender's own copies are read there;
//    iCloud's submission server only accepts a From that is one of the sender's own addresses,
//    so such a block can only vouch for the sender's own address.
// 2. Parsing follows RFC 8601: `;` separates results only outside quoted strings and comments;
//    comments are dropped; a quoted value stays one value and is marked quoted. Identity
//    properties (`header.from`, `header.d`, `header.i`) count only as bare tokens: a quoted or
//    comment-smuggled `header.from` is ignored.
// 3. A From address is authenticated (`fromAuthenticated`) when the receiver's results have
//    - DMARC results for the From domain that all say `pass` (any other DMARC result for it,
//      or DMARC results that disagree, and it is not), or
//    - no DMARC result at all and a `dkim=pass` for the From domain or a parent of it.
// 4. Where it is required: a standing remote-images allow (no fallback); the screener's known
//    senders (allowed, VIP, sent to) and VIP for notifications, stored per message at arrival as
//    `messages.from_authenticated` and failing closed when unknown. A mailbox whose receivers
//    nobody trusts (IMAP servers other than iCloud, unless configured) cannot authenticate
//    anything: there the screener and VIP use the From address, or the screener would hold every
//    message. Block always uses the From address (forged mail from a blocked sender is archived,
//    never deleted). Calendar invitations in such a mailbox verify DKIM themselves
//    (own-dkim.ts).
// 5. One-click unsubscribe additionally verifies the DKIM signature itself (unsubscribe/dkim.ts)
//    and needs `dkim=pass` here for the signing domain.
import type { MailProvider } from '@cophrase/contracts';

/**
 * Whose `Authentication-Results` a mailbox trusts: the authserv-ids its receiving servers put in
 * the header they prepend. `allowMissingId` accepts a top-most header without one.
 */
export interface ReceiverTrust {
  authservIds: readonly string[];
  allowMissingId: boolean;
  /**
   * For a receiver that writes one header per method (iCloud): the id of the header that closes
   * its block. The headers from the top down to the first one with this id are read together,
   * and each must carry one of `authservIds`.
   */
  blockEndId?: string;
}

/** Per provider; hosts override them with `MailModuleOptions.unsubscribe.trust`. */
export const DEFAULT_RECEIVER_TRUST: Record<MailProvider, ReceiverTrust> = {
  gmail: { authservIds: ['mx.google.com'], allowMissingId: false },
  microsoft: { authservIds: ['mx.microsoft.com'], allowMissingId: true },
  imap: { authservIds: [], allowMissingId: false },
};

/** iCloud Mail's receiver: one header per method, closed by its SPF header (rule 1). */
export const ICLOUD_RECEIVER_TRUST: ReceiverTrust = {
  authservIds: [
    'bimi.icloud.com',
    'arc.icloud.com',
    'dmarc.icloud.com',
    'dkim-verifier.icloud.com',
    'spf.icloud.com',
  ],
  allowMissingId: false,
  blockEndId: 'spf.icloud.com',
};

/** IMAP servers whose receiver is trusted, by host (lowercase). */
export const IMAP_HOST_RECEIVER_TRUST: Readonly<Record<string, ReceiverTrust>> = {
  'imap.mail.me.com': ICLOUD_RECEIVER_TRUST,
};

export type ReceiverTrustOverrides = Partial<Record<MailProvider, ReceiverTrust>>;

/** What `trustFor` needs of a mailbox: its provider and, for IMAP, its server. */
export interface TrustedMailbox {
  provider: MailProvider;
  providerConfig?: { imap?: { host?: string | null } | null } | null;
}

/**
 * The one configured source of receiver trust: the mail module sets it from
 * `MailModuleOptions.unsubscribe.trust` when it is created, and every reader (sync and search
 * writes, ingest, sender commands, images, unsubscribe) asks `trustFor`, so they always agree.
 */
let configured: ReceiverTrustOverrides | undefined;

export function configureReceiverTrust(overrides: ReceiverTrustOverrides | undefined): void {
  configured = overrides;
}

/**
 * The receiver trust of one mailbox. A host-configured override for its provider wins; an IMAP
 * mailbox otherwise trusts its server's receiver when that server is a known one (iCloud), and
 * nothing else.
 */
export function trustFor(mailbox: TrustedMailbox): ReceiverTrust {
  const override = configured?.[mailbox.provider];
  if (override) return override;
  if (mailbox.provider === 'imap') {
    const host = mailbox.providerConfig?.imap?.host?.trim().toLowerCase().replace(/\.$/, '');
    const known = host ? IMAP_HOST_RECEIVER_TRUST[host] : undefined;
    if (known) return known;
  }
  return DEFAULT_RECEIVER_TRUST[mailbox.provider];
}

/** Whether a mailbox with this trust can authenticate senders at all. */
export function canAuthenticate(trust: ReceiverTrust): boolean {
  return trust.authservIds.length > 0 || trust.allowMissingId;
}

export interface AuthResult {
  method: string;
  result: string;
  /** Bare-token properties (`header.d=example.com`), lowercased names. */
  props: Record<string, string>;
  /** Properties given as quoted strings; never used as identities. */
  quotedProps: Record<string, string>;
}

export interface ParsedAuthenticationResults {
  /** Null when the header starts with a result (Exchange Online's form). */
  authservId: string | null;
  results: AuthResult[];
}

interface Token {
  text: string;
  quoted: boolean;
}

/**
 * Splits a header value into `;`-separated segments of whitespace-separated tokens, outside
 * quoted strings and (nested) comments; comments are dropped. A token is `name=value` where the
 * value may be a quoted string (then marked quoted).
 */
function segmentsOf(value: string): Token[][] {
  const segments: Token[][] = [[]];
  let current = '';
  let quotedPart = false;
  let depth = 0;
  let inQuote = false;
  const endToken = () => {
    if (current !== '') segments.at(-1)!.push({ text: current, quoted: quotedPart });
    current = '';
    quotedPart = false;
  };
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i]!;
    if (inQuote) {
      if (char === '\\' && i + 1 < value.length) {
        current += value[i + 1];
        i += 1;
      } else if (char === '"') inQuote = false;
      else current += char;
      continue;
    }
    if (depth > 0) {
      if (char === '\\') i += 1;
      else if (char === '(') depth += 1;
      else if (char === ')') depth -= 1;
      continue;
    }
    if (char === '"') {
      inQuote = true;
      quotedPart = true;
    } else if (char === '(') {
      endToken();
      depth = 1;
    } else if (char === ';') {
      endToken();
      segments.push([]);
    } else if (/\s/.test(char)) endToken();
    else current += char;
  }
  endToken();
  return segments.filter((segment) => segment.length > 0);
}

export function parseAuthenticationResults(value: string): ParsedAuthenticationResults {
  const segments = segmentsOf(value);
  let authservId: string | null = null;
  const first = segments[0];
  if (first && !first[0]!.text.includes('=')) {
    // `authserv-id [version]`
    // A quoted authserv-id is malformed: an empty id no mailbox trusts.
    if (first[0]!.quoted) return { authservId: '', results: [] };
    authservId = first[0]!.text.toLowerCase();
    segments.shift();
  }
  const results: AuthResult[] = [];
  for (const tokens of segments) {
    const head = tokens[0]!;
    if (head.quoted) continue;
    const eq = head.text.indexOf('=');
    const method = head.text.slice(0, eq).toLowerCase().split('/')[0];
    const result = head.text.slice(eq + 1).toLowerCase();
    if (eq <= 0 || !method || !result) continue;
    const props: Record<string, string> = {};
    const quotedProps: Record<string, string> = {};
    for (const token of tokens.slice(1)) {
      const at = token.text.indexOf('=');
      if (at <= 0) continue;
      const name = token.text.slice(0, at).toLowerCase();
      (token.quoted ? quotedProps : props)[name] = token.text.slice(at + 1);
    }
    results.push({ method, result, props, quotedProps });
  }
  return { authservId, results };
}

/**
 * The receiver's own `Authentication-Results`, parsed (rule 1): the top-most header when the
 * mailbox's receiver wrote it, or for a block receiver its whole block, merged. Null otherwise.
 */
export function trustedTopResults(
  headers: readonly { name: string; value: string }[] | null | undefined,
  trust: ReceiverTrust,
): ParsedAuthenticationResults | null {
  const all = (headers ?? []).filter(
    (header) => header.name.trim().toLowerCase() === 'authentication-results',
  );
  if (all.length === 0) return null;
  const known = (id: string | null) =>
    id !== null && trust.authservIds.some((trusted) => trusted.toLowerCase() === id);
  if (trust.blockEndId) {
    const end = trust.blockEndId.toLowerCase();
    const results: AuthResult[] = [];
    for (const header of all) {
      const parsed = parseAuthenticationResults(header.value);
      if (!known(parsed.authservId)) return null;
      results.push(...parsed.results);
      if (parsed.authservId === end) return { authservId: end, results };
    }
    // No closing header: not the receiver's block.
    return null;
  }
  const parsed = parseAuthenticationResults(all[0]!.value);
  const trusted = parsed.authservId === null ? trust.allowMissingId : known(parsed.authservId);
  return trusted ? parsed : null;
}

/** The domain a DKIM result is for: bare `header.d`, else the domain of a bare `header.i`. */
export function dkimDomain(result: AuthResult): string | null {
  const d = result.props['header.d'];
  if (d) return d.toLowerCase();
  const i = result.props['header.i'];
  if (i?.includes('@')) return i.slice(i.lastIndexOf('@') + 1).toLowerCase();
  return i ? i.toLowerCase() : null;
}

/** Domains with `dkim=pass` in the trusted top-most header. */
export function dkimPassDomains(results: ParsedAuthenticationResults): Set<string> {
  return new Set(
    results.results
      .filter((result) => result.method === 'dkim' && result.result === 'pass')
      .map(dkimDomain)
      .filter((domain) => domain !== null),
  );
}

function aligned(domain: string, fromDomain: string): boolean {
  return fromDomain === domain || fromDomain.endsWith(`.${domain}`);
}

/** Rule 3: whether the From address of a message with these headers is authenticated. */
export function fromAuthenticated(
  headers: readonly { name: string; value: string }[] | null | undefined,
  fromEmail: string | null | undefined,
  trust: ReceiverTrust,
): boolean {
  const from = (fromEmail ?? '').trim().toLowerCase();
  const fromDomain = from.slice(from.lastIndexOf('@') + 1);
  if (!from.includes('@') || fromDomain === '') return false;
  const top = trustedTopResults(headers, trust);
  if (!top) return false;
  const dmarc = top.results.filter((result) => result.method === 'dmarc');
  if (dmarc.length > 0) {
    // Every DMARC result must be a pass for exactly the From domain.
    return dmarc.every(
      (result) =>
        result.result === 'pass' &&
        (result.props['header.from'] ?? '').toLowerCase() === fromDomain,
    );
  }
  return [...dkimPassDomains(top)].some((domain) => aligned(domain, fromDomain));
}

/**
 * Rule 4 for the screener and VIP: whether a sender decision may apply to a message whose stored
 * `from_authenticated` is `stored` (null: unknown, which fails closed).
 */
export function decisionApplies(stored: boolean | null, trust: ReceiverTrust): boolean {
  return !canAuthenticate(trust) || stored === true;
}
