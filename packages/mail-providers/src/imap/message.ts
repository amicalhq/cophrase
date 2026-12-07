// SPDX-License-Identifier: AGPL-3.0-only

// Turns ImapFlow FETCH results into normalized provider messages: identity (Message-ID or a
// content hash), threading headers, attachments from BODYSTRUCTURE, and a decoded snippet.
import { createHash } from 'node:crypto';
import type { Address } from '@cophrase/contracts';
import type {
  FetchMessageObject,
  FetchQueryObject,
  MessageAddressObject,
  MessageStructureObject,
} from 'imapflow';
import type { ProviderAttachment, ProviderMessage } from '../adapter.ts';
import {
  CAPTURED_HEADERS,
  captureHeaders,
  parseHeaderBlock,
  type CapturedHeader,
} from '../adapter.ts';
import { isCalendarType, itipMethod } from '../invite-capture.ts';

/** Bytes of the body (BODY[TEXT]) hashed into the content hash. */
export const HASH_BODY_BYTES = 1024;
/** Encoded bytes of the first text part fetched for the snippet. */
export const SNIPPET_FETCH_BYTES = 2048;
const SNIPPET_LENGTH = 200;

/** The metadata FETCH used for listing, sync and lookups. */
export const METADATA_QUERY: FetchQueryObject = {
  uid: true,
  flags: true,
  envelope: true,
  internalDate: true,
  bodyStructure: true,
  size: true,
  headers: ['message-id', 'in-reply-to', 'references', ...CAPTURED_HEADERS],
  bodyParts: [{ key: 'TEXT', start: 0, maxLength: HASH_BODY_BYTES }],
};

/** Opaque attachment reference: folder, UIDVALIDITY, UID and BODYSTRUCTURE part. */
export interface AttachmentRef {
  f: string;
  v: string;
  u: number;
  p: string;
}

export function encodeAttachmentRef(ref: AttachmentRef): string {
  return JSON.stringify(ref);
}

export function decodeAttachmentRef(value: string): AttachmentRef | null {
  try {
    const ref = JSON.parse(value) as Partial<AttachmentRef>;
    if (
      typeof ref.f === 'string' &&
      typeof ref.v === 'string' &&
      typeof ref.u === 'number' &&
      typeof ref.p === 'string'
    )
      return ref as AttachmentRef;
  } catch {
    // fall through
  }
  return null;
}

export interface HeaderFields {
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
}

function angleIds(value: string): string[] {
  return value.match(/<[^<>\s]+>/g) ?? [];
}

/** Parses the raw `HEADER.FIELDS` block ImapFlow returns. */
export function parseHeaderFields(raw: Buffer | undefined): HeaderFields {
  const fields = new Map<string, string>();
  if (raw) {
    const unfolded = raw.toString('utf8').replace(/\r?\n[ \t]+/g, ' ');
    for (const line of unfolded.split(/\r?\n/)) {
      const colon = line.indexOf(':');
      if (colon <= 0) continue;
      const name = line.slice(0, colon).trim().toLowerCase();
      if (!fields.has(name)) fields.set(name, line.slice(colon + 1).trim());
    }
  }
  const rawId = fields.get('message-id') ?? '';
  const messageId = angleIds(rawId)[0] ?? (rawId ? `<${rawId.replace(/^<|>$/g, '')}>` : null);
  return {
    messageId,
    inReplyTo: angleIds(fields.get('in-reply-to') ?? '')[0] ?? null,
    references: angleIds(fields.get('references') ?? ''),
  };
}

function toAddress(entry: MessageAddressObject): Address | null {
  if (!entry.address) return null;
  return { email: entry.address, ...(entry.name ? { name: entry.name } : {}) };
}

export function toAddresses(list: MessageAddressObject[] | undefined): Address[] {
  return (list ?? []).map(toAddress).filter((a): a is Address => a !== null);
}

function toDate(value: Date | string | undefined): Date | null {
  if (value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * SHA-256 over the Date header, sender, subject and the first 1 KB of the body. Used as the
 * identity of messages without a Message-ID and to tell apart reused Message-IDs.
 */
export function contentHash(message: FetchMessageObject): string {
  const envelope = message.envelope ?? {};
  const date = toDate(envelope.date) ?? toDate(message.internalDate);
  const from = (envelope.from?.[0]?.address ?? '').toLowerCase();
  const body = message.bodyParts?.get('text') ?? message.bodyParts?.get('TEXT') ?? Buffer.alloc(0);
  return createHash('sha256')
    .update(`${date?.toISOString() ?? ''}\n${from}\n${envelope.subject ?? ''}\n`)
    .update(body.subarray(0, HASH_BODY_BYTES))
    .digest('hex');
}

/** Identity for a message without a Message-ID header. */
export function hashMessageId(hash: string): string {
  return `sha256:${hash}`;
}

/** Identity for a second message reusing an existing Message-ID with different content. */
export function duplicateMessageId(messageId: string, hash: string): string {
  return `${messageId}#${hash.slice(0, 8)}`;
}

/**
 * Identity for a copy in the Drafts folder. A draft keeps its Message-ID across saves, so its
 * copies there (the replaced version until it is removed, an old version hidden with `\Deleted`)
 * are one draft, and never collide with its sent copy, which carries the same Message-ID.
 */
export function draftMessageId(messageId: string): string {
  return `${messageId}#draft`;
}

export function isDraftCopyId(providerMessageId: string): boolean {
  return providerMessageId.endsWith('>#draft');
}

/** The Message-ID a provider message ID searches for (`<id>#hash8` → `<id>`), or null. */
export function searchableMessageId(providerMessageId: string): string | null {
  if (providerMessageId.startsWith('sha256:')) return null;
  const hashAt = providerMessageId.lastIndexOf('>#');
  return hashAt === -1 ? providerMessageId : providerMessageId.slice(0, hashAt + 1);
}

function lower(value: string | undefined): string {
  return (value ?? '').toLowerCase();
}

/**
 * A part's decoded size estimated from BODYSTRUCTURE (the encoded size): base64 line breaks are
 * assumed every 76 characters (RFC 2045's limit) and padding is unknown, so this is close, not
 * exact. A `size=` disposition parameter (declaredSize) gives the exact value.
 */
function decodedSize(node: MessageStructureObject): number {
  const size = node.size ?? 0;
  if (lower(node.encoding) !== 'base64') return size;
  const characters = size - 2 * Math.ceil(size / 78);
  return Math.max(0, Math.floor((characters * 3) / 4));
}

/**
 * The exact size a sender declared in `Content-Disposition: ...; size=` (RFC 2183), when it is
 * plausible for the encoded part (never more than the encoded bytes).
 */
function declaredSize(node: MessageStructureObject): number | null {
  const value = node.dispositionParameters?.size;
  if (typeof value !== 'string' || !/^\d{1,10}$/.test(value)) return null;
  const size = Number(value);
  const encoded = node.size ?? 0;
  // Base64 holds 3 bytes per 4 characters (fewer with line breaks): about 0.72–0.75 of the
  // encoded size. Other encodings never shrink a part below a third. Anything else is a lie.
  const plausible =
    lower(node.encoding) === 'base64'
      ? size <= Math.ceil((encoded * 3) / 4) && size >= Math.floor(encoded * 0.68)
      : size <= encoded && size >= Math.floor(encoded / 3);
  return plausible ? size : null;
}

/** Base64 attachment parts of a BODYSTRUCTURE (part number and encoded size), for exact sizes. */
export function base64Parts(
  root: MessageStructureObject | undefined,
): Array<{ part: string; size: number }> {
  const out: Array<{ part: string; size: number }> = [];
  const walk = (node: MessageStructureObject) => {
    if (lower(node.type).startsWith('multipart/')) {
      for (const child of node.childNodes ?? []) walk(child);
      return;
    }
    if (lower(node.encoding) !== 'base64' || declaredSize(node) !== null) return;
    if ((node.size ?? 0) > 0) out.push({ part: node.part ?? '1', size: node.size ?? 0 });
  };
  if (root) walk(root);
  return out;
}

/**
 * The exact decoded size of a base64 part from its encoded size, its first bytes (which show the
 * line length and line ending) and its last bytes (padding, and whether the last line ends with a
 * line break). Null when the bytes do not look like wrapped base64.
 */
/** Head bytes without a line break that prove a part is one unwrapped line (> 998). */
export const MIN_UNWRAPPED_PROOF = 1000;
/** Head bytes to read for `exactBase64Size`. */
export const EXACT_SIZE_HEAD_BYTES = 1024;

export function exactBase64Size(encodedSize: number, head: Buffer, tail: Buffer): number | null {
  const text = head.toString('latin1');
  const crlf = text.indexOf('\r\n');
  const lf = text.indexOf('\n');
  const eol = crlf !== -1 && crlf <= lf ? 2 : lf !== -1 ? 1 : 0;
  const lineLength = eol === 2 ? crlf : lf;
  const end = tail.toString('latin1');
  const endsWithBreak = eol > 0 && /\r?\n$/.test(end);
  let characters: number | null = null;
  // No line break in the head: unwrapped only when the head covers the part, or is long enough
  // that any line limit (RFC 5322: 998) would have shown, and no break shows near the end.
  if (eol === 0 && head.length < encodedSize) {
    if (head.length < MIN_UNWRAPPED_PROOF) return null;
    if (/[\r\n]/.test(end.trimEnd())) return null;
  }
  if (eol === 0) {
    characters = encodedSize - (end.length - end.trimEnd().length);
  } else if (lineLength > 0) {
    // encodedSize = c + eol × lines, lines = ceil(c / L) (or one fewer without a final break).
    const estimate = Math.floor((encodedSize * lineLength) / (lineLength + eol));
    for (let c = Math.max(0, estimate - 4); c <= estimate + 4; c += 1) {
      const lines = Math.ceil(c / lineLength) - (endsWithBreak ? 0 : 1);
      if (c + eol * Math.max(0, lines) === encodedSize) {
        characters = c;
        break;
      }
    }
  }
  if (characters === null || characters % 4 !== 0) return null;
  const padding = (/(=*)\s*$/.exec(end)?.[1]?.length ?? 0) % 3;
  return (characters / 4) * 3 - padding;
}

/** Attachments described by BODYSTRUCTURE, matching how `parseMime` classifies parts. */
export function structureAttachments(
  root: MessageStructureObject | undefined,
  ref: Omit<AttachmentRef, 'p'>,
): ProviderAttachment[] {
  const out: ProviderAttachment[] = [];
  const walk = (node: MessageStructureObject) => {
    const type = lower(node.type);
    if (type.startsWith('multipart/')) {
      for (const child of node.childNodes ?? []) walk(child);
      return;
    }
    const disposition = lower(node.disposition);
    const filename = node.dispositionParameters?.filename ?? node.parameters?.name;
    const bodyText =
      (type === 'text/plain' || type === 'text/html') && disposition !== 'attachment' && !filename;
    if (bodyText) return;
    const contentId = node.id ? node.id.replace(/^<|>$/g, '') : null;
    const inline = disposition === 'inline' && contentId !== null;
    out.push({
      providerRef: encodeAttachmentRef({ ...ref, p: node.part ?? '1' }),
      filename: filename ?? (type === 'message/rfc822' ? 'message.eml' : 'attachment'),
      mimeType: type || 'application/octet-stream',
      size: declaredSize(node) ?? decodedSize(node),
      contentId,
      inline,
    });
  };
  if (root) walk(root);
  return out;
}

/** Parts walked looking for an invitation (a message has far fewer). */
const MAX_INVITE_SCAN_PARTS = 200;

/**
 * The message's invitation from BODYSTRUCTURE: the first `text/calendar` (or `application/ics`)
 * leaf whose Content-Type names an iTIP method (RFC 6047), referenced like an attachment.
 * Undefined without a BODYSTRUCTURE (nothing can be said either way).
 */
export function structureInvite(
  root: MessageStructureObject | undefined,
  ref: Omit<AttachmentRef, 'p'>,
): Pick<ProviderMessage, 'calendarMethod' | 'calendarPart'> {
  if (!root) return {};
  let scanned = 0;
  const stack: MessageStructureObject[] = [root];
  while (stack.length > 0 && scanned < MAX_INVITE_SCAN_PARTS) {
    const node = stack.shift()!;
    scanned += 1;
    const type = lower(node.type);
    if (type.startsWith('multipart/')) {
      stack.unshift(...(node.childNodes ?? []));
      continue;
    }
    if (!isCalendarType(type)) continue;
    const parameters = (node.parameters ?? {}) as Record<string, string | undefined>;
    const methodKey = Object.keys(parameters).find((key) => key.toLowerCase() === 'method');
    const method = itipMethod(methodKey ? parameters[methodKey] : undefined);
    if (!method) continue;
    return {
      calendarMethod: method,
      calendarPart: {
        kind: 'part',
        attachment: {
          providerRef: encodeAttachmentRef({ ...ref, p: node.part ?? '1' }),
          filename: node.dispositionParameters?.filename ?? node.parameters?.name ?? 'invite.ics',
          mimeType: 'text/calendar',
          size: declaredSize(node) ?? decodedSize(node),
          contentId: null,
          inline: false,
        },
      },
    };
  }
  return { calendarMethod: null, calendarPart: null };
}

export interface TextPart {
  part: string;
  encoding: string;
  charset: string;
  html: boolean;
}

/** The first text/plain body part (else text/html) for the snippet. */
export function snippetPart(root: MessageStructureObject | undefined): TextPart | null {
  let html: TextPart | null = null;
  /** A plain part too small to say anything (e.g. an empty alternative): the last resort. */
  let tiny: TextPart | null = null;
  const find = (node: MessageStructureObject): TextPart | null => {
    const type = lower(node.type);
    if (type.startsWith('multipart/')) {
      for (const child of node.childNodes ?? []) {
        const found = find(child);
        if (found) return found;
      }
      return null;
    }
    if (lower(node.disposition) === 'attachment') return null;
    const part: TextPart = {
      part: node.part ?? '1',
      encoding: lower(node.encoding),
      charset: lower(node.parameters?.charset) || 'utf-8',
      html: type === 'text/html',
    };
    if (type === 'text/plain' && (node.size ?? Infinity) <= 4) {
      tiny ??= part;
      return null;
    }
    if (type === 'text/plain') return part;
    if (type === 'text/html' && !html) html = part;
    return null;
  };
  return (root ? find(root) : null) ?? html ?? tiny;
}

function decodeQuotedPrintable(input: string): Buffer {
  const bytes: number[] = [];
  const text = input.replace(/=\r?\n/g, '');
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    if (char === '=') {
      const hex = text.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        bytes.push(parseInt(hex, 16));
        i += 2;
        continue;
      }
      if (i + 3 > text.length) break; // truncated escape at the end of the fetched range
    }
    bytes.push(char.charCodeAt(0) & 0xff);
  }
  return Buffer.from(bytes);
}

function decodeCharset(data: Buffer, charset: string): string {
  try {
    return new TextDecoder(charset).decode(data);
  } catch {
    return new TextDecoder('utf-8').decode(data);
  }
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/** A numeric character reference's text, or U+FFFD for values that are not scalar values. */
function codePointText(code: number): string {
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return '\ufffd';
  if (code >= 0xd800 && code <= 0xdfff) return '\ufffd';
  return String.fromCodePoint(code);
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[^>]*>[\s\S]*?(<\/\1>|$)/gi, ' ')
    .replace(/<[^>]*>?/g, ' ')
    .replace(/&(#\d{1,8}|#x[0-9a-f]{1,8}|[a-z]+);/gi, (entity, name: string) => {
      if (name.startsWith('#x') || name.startsWith('#X'))
        return codePointText(parseInt(name.slice(2), 16));
      if (name.startsWith('#')) return codePointText(parseInt(name.slice(1), 10));
      return ENTITIES[name.toLowerCase()] ?? entity;
    });
}

/** Decodes a (possibly truncated) encoded text part into a short snippet. */
export function decodeSnippet(raw: Buffer, part: TextPart): string {
  let data: Buffer;
  if (part.encoding === 'base64') {
    // Keep `=` padding: dropping it would cut the last group of a short body.
    const clean = raw.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, '');
    data = Buffer.from(clean.slice(0, clean.length - (clean.length % 4)), 'base64');
  } else if (part.encoding === 'quoted-printable') {
    data = decodeQuotedPrintable(raw.toString('latin1'));
  } else {
    data = raw;
  }
  let text = decodeCharset(data, part.charset).replace(/�+$/, '');
  if (part.html) text = htmlToText(text);
  return text.replace(/\s+/g, ' ').trim().slice(0, SNIPPET_LENGTH);
}

export interface NormalizedFields {
  headers: HeaderFields;
  /** List and authentication headers (`CAPTURED_HEADERS`), top-most first. */
  captured: CapturedHeader[];
  from: Address | null;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  replyTo: Address[];
  subject: string;
  internalDate: Date;
  unread: boolean;
  starred: boolean;
  draft: boolean;
}

export function normalizeFields(message: FetchMessageObject): NormalizedFields {
  const envelope = message.envelope ?? {};
  const flags = message.flags ?? new Set<string>();
  const headers = parseHeaderFields(message.headers);
  return {
    headers: {
      messageId: headers.messageId ?? envelope.messageId ?? null,
      inReplyTo: headers.inReplyTo ?? angleIds(envelope.inReplyTo ?? '')[0] ?? null,
      references: headers.references,
    },
    captured: message.headers ? captureHeaders(parseHeaderBlock(message.headers)) : [],
    from: toAddresses(envelope.from)[0] ?? null,
    to: toAddresses(envelope.to),
    cc: toAddresses(envelope.cc),
    bcc: toAddresses(envelope.bcc),
    replyTo: toAddresses(envelope.replyTo),
    subject: envelope.subject ?? '',
    internalDate: toDate(message.internalDate) ?? toDate(envelope.date) ?? new Date(0),
    unread: !flags.has('\\Seen'),
    starred: flags.has('\\Flagged'),
    draft: flags.has('\\Draft'),
  };
}
