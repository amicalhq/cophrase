// SPDX-License-Identifier: AGPL-3.0-only

// The HTML a draft sends: the user's body, the signature and the quoted original, each cleaned
// by the outgoing profile (`@cophrase/sanitize`, injected as `MailModuleOptions.outgoing`) and
// cleaned once more as a whole, with text/plain derived from the result. The client's HTML is
// never trusted and its text/plain is never used. Every provider push and every send goes
// through `assembleOutgoing` (src/quote/body.ts loads its input).
//
// Local references: `cid:` stays only for parts the message will carry. A draft's own images
// (owned blobs) are referenced by blob id in whatever URL the composer showed them under
// (`cophrase://…/blb_…`, `https://<api>/v1/…/blb_…`); those become `cid:` of the matching inline
// attachment. Images of the quoted original (`cid:` in its HTML, or the reader's blob URLs
// after "Edit quoted text") become `cid:` parts re-attached from the original. Everything else
// local is dropped.
import type { QuoteMode, StoredAttachment } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';

/** One reference the outgoing profile asks about (`@cophrase/sanitize` `LocalRef`). */
export interface OutgoingLocalRef {
  kind: 'cid' | 'cophrase' | 'blob' | 'attachment' | 'origin';
  value: string;
  usage: 'image' | 'link';
}

export type OutgoingSanitizeResult =
  | { ok: true; html: string; text: string; contentIds: string[]; dropped: number }
  | { ok: false; reason: string };

/** The shape of `@cophrase/sanitize`'s `createOutgoingSanitizer()` the module uses. */
export interface OutgoingHtmlSanitizer {
  sanitize(
    html: string,
    options: {
      resolveLocal: (ref: OutgoingLocalRef) => string | null;
      localOrigins?: readonly string[];
      localPaths?: readonly RegExp[];
    },
  ): OutgoingSanitizeResult;
}

/**
 * Server paths that serve blobs and uploads behind the session: local on any host, so an API
 * reached under a name missing from `localOrigins` still never leaks one (fails closed).
 */
export const LOCAL_BLOB_PATHS: readonly RegExp[] = [
  /^\/v1\/(mail\/)?(blobs|uploads)\//,
  // Proxied images carry the reader's token: never in sent mail.
  /^\/v1\/image-proxy\/?$/,
];

/** An inline part of the quoted original (an `attachments` row with a Content-ID). */
export interface OriginalInlinePart {
  attachmentId: Id<'att'>;
  contentId: string;
  filename: string;
  mimeType: string;
  size: number;
}

/** A part of the quoted original the sent message carries again. */
export interface QuotedPart extends OriginalInlinePart {
  messageId: Id<'msg'>;
  /** The Content-ID in the sent message (the original's, unless it clashed or was unusable). */
  sentContentId: string;
}

export interface QuoteInput {
  kind: 'reply' | 'forward';
  mode: QuoteMode;
  /** "On …, … wrote:" or the forwarded-message header block (see attribution.ts). */
  attribution: { text: string; html: string };
  messageId: Id<'msg'>;
  original: { html: string | null; text: string | null };
  inlineParts: readonly OriginalInlinePart[];
}

export interface AssembleInput {
  body: { html: string; text: string };
  /** The draft's attachments (owned blobs). */
  attachments: readonly StoredAttachment[];
  signature?: { html: string; attachments: readonly StoredAttachment[] } | null;
  quote?: QuoteInput | null;
  /**
   * Origins whose URLs are local (`MailModuleOptions.localOrigins` and the API origin of
   * `blobUrl`). `LOCAL_BLOB_PATHS` are local on every host besides.
   */
  localOrigins: readonly string[];
}

export interface OutgoingBody {
  html: string;
  text: string;
  /** Owned inline attachments the HTML references by `cid:` (draft's or signature's). */
  inline: StoredAttachment[];
  /** Inline parts of the quoted original to attach again (read with `quotedPartBytes`). */
  quotedParts: QuotedPart[];
  /** Local references that were removed. */
  dropped: number;
}

export class OutgoingHtmlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OutgoingHtmlError';
  }
}

const CONTENT_ID = /^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~.@]{1,250}$/;
const BLOB_ID = /\bblb_[0-9a-z]{26}\b/;
const MESSAGE_CID = /\/mail\/blobs\/messages\/(msg_[0-9a-z]{26})\/cid\/([^/?#]+)/;
const MESSAGE_ATTACHMENT = /\/mail\/blobs\/attachments\/(att_[0-9a-z]{26})(?:[/?#]|$)/;

const QUOTE_STYLE = 'margin:0 0 0 0.8ex;border-left:1px solid #cccccc;padding-left:1ex';

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ESCAPES[c]!);
}

/**
 * Text as HTML: escaped, CR/LF and the Unicode line and paragraph separators as `<br>`, tabs
 * kept, every other control character removed.
 */
export function plainTextHtml(text: string): string {
  return escapeHtml(
    text
      .replace(/\r\n?/g, '\n')
      .replace(/[\u{2028}\u{2029}]/gu, '\n')
      // eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ''),
  ).replace(/\n/g, '<br>');
}

/** Builds the outgoing HTML and text for a draft. Throws `OutgoingHtmlError` when it cannot. */
export function assembleOutgoing(
  sanitizer: OutgoingHtmlSanitizer,
  input: AssembleInput,
): OutgoingBody {
  const owned = [...input.attachments, ...(input.signature?.attachments ?? [])];
  const ownedByCid = new Map<string, StoredAttachment>();
  const ownedByBlob = new Map<string, StoredAttachment>();
  for (const a of owned) {
    if (a.contentId && CONTENT_ID.test(a.contentId) && !ownedByCid.has(a.contentId)) {
      ownedByCid.set(a.contentId, a);
      if (!ownedByBlob.has(a.blobId)) ownedByBlob.set(a.blobId, a);
    }
  }
  const quote = input.quote && input.quote.mode !== 'omitted' ? input.quote : null;
  const partsByCid = new Map<string, OriginalInlinePart>();
  const partsById = new Map<string, OriginalInlinePart>();
  for (const part of quote?.inlineParts ?? []) {
    if (!partsByCid.has(part.contentId)) partsByCid.set(part.contentId, part);
    partsById.set(part.attachmentId, part);
  }

  // Quoted parts get a Content-ID that no owned attachment uses.
  const quoted = new Map<string, QuotedPart>();
  const taken = new Set(ownedByCid.keys());
  const quotedCid = (part: OriginalInlinePart): string => {
    const known = quoted.get(part.attachmentId);
    if (known) return known.sentContentId;
    let cid = part.contentId;
    if (!CONTENT_ID.test(cid) || taken.has(cid)) cid = `quoted-${quoted.size + 1}@inline`;
    while (taken.has(cid)) cid = `quoted-${quoted.size + 1}-${taken.size}@inline`;
    taken.add(cid);
    quoted.set(part.attachmentId, { ...part, messageId: quote!.messageId, sentContentId: cid });
    return cid;
  };

  /** A reader blob URL of the quoted original's inline part ("Edit quoted text"). */
  const quotedFromUrl = (url: string): string | null => {
    if (!quote) return null;
    const byCid = MESSAGE_CID.exec(url);
    if (byCid && byCid[1] === quote.messageId) {
      const part = partsByCid.get(decodeSegment(byCid[2]!));
      return part ? quotedCid(part) : null;
    }
    const byId = MESSAGE_ATTACHMENT.exec(url);
    if (byId) {
      const part = partsById.get(byId[1]!);
      return part ? quotedCid(part) : null;
    }
    return null;
  };

  /** The user's own HTML (body, signature). */
  const ownResolver = (ref: OutgoingLocalRef): string | null => {
    if (ref.kind === 'cid') return ownedByCid.has(ref.value) ? ref.value : null;
    if (ref.kind === 'attachment') return null;
    const fromQuote = quotedFromUrl(ref.value);
    if (fromQuote) return fromQuote;
    const blob = BLOB_ID.exec(ref.value);
    return blob ? (ownedByBlob.get(blob[0])?.contentId ?? null) : null;
  };

  /** The quoted original's HTML: its `cid:` parts. */
  const quoteResolver = (ref: OutgoingLocalRef): string | null => {
    if (ref.kind !== 'cid') return null;
    // A forward carries the original's attachments as owned copies with the same Content-ID.
    if (quote?.kind === 'forward' && ownedByCid.has(ref.value)) return ref.value;
    const part = partsByCid.get(ref.value);
    return part ? quotedCid(part) : null;
  };

  let dropped = 0;
  const clean = (html: string, resolveLocal: (ref: OutgoingLocalRef) => string | null) => {
    const result = sanitizer.sanitize(html, {
      resolveLocal,
      localOrigins: input.localOrigins,
      localPaths: LOCAL_BLOB_PATHS,
    });
    if (result.ok) dropped += result.dropped;
    return result.ok ? result.html : null;
  };

  const sections: string[] = [];
  sections.push(clean(input.body.html, ownResolver) ?? plainTextHtml(input.body.text));
  if (input.signature) {
    const signature = clean(input.signature.html, ownResolver);
    if (signature) sections.push(`<div class="cophrase-signature">${signature}</div>`);
  }
  if (quote) {
    const original =
      (quote.original.html !== null ? clean(quote.original.html, quoteResolver) : null) ??
      plainTextHtml(quote.original.text ?? '');
    if (quote.kind === 'reply') {
      sections.push(
        `<div class="cophrase-quote gmail_quote"><div class="cophrase-quote-attribution">` +
          `${quote.attribution.html}</div>` +
          `<blockquote class="gmail_quote" style="${QUOTE_STYLE}">${original}</blockquote></div>`,
      );
    } else {
      sections.push(
        `<div class="cophrase-forward gmail_quote">${quote.attribution.html}<br><br>${original}</div>`,
      );
    }
  }

  // Everything again, as one document: only the Content-IDs chosen above survive.
  const allowed = new Set<string>([
    ...ownedByCid.keys(),
    ...[...quoted.values()].map((p) => p.sentContentId),
  ]);
  const final = sanitizer.sanitize(sections.join('<br>'), {
    resolveLocal: (ref) => (ref.kind === 'cid' && allowed.has(ref.value) ? ref.value : null),
    localOrigins: input.localOrigins,
    localPaths: LOCAL_BLOB_PATHS,
  });
  if (!final.ok) throw new OutgoingHtmlError(`Outgoing HTML refused: ${final.reason}`);
  const used = new Set(final.contentIds);
  return {
    html: final.html,
    text: final.text,
    inline: [...ownedByCid.values()].filter((a) => used.has(a.contentId!)),
    quotedParts: [...quoted.values()].filter((p) => used.has(p.sentContentId)),
    dropped: dropped + final.dropped,
  };
}
