// SPDX-License-Identifier: AGPL-3.0-only

// The one MIME builder for outgoing mail: Gmail raw messages (drafts and sends), SMTP DATA and
// IMAP `APPEND` (Drafts, Sent copies). Built on Nodemailer's MailComposer. Every header value is
// validated before it reaches the composer: no CR, LF or other control characters, addresses
// parsed into exactly one plain `local@domain` mailbox each, at most `MAX_RECIPIENTS` recipients,
// Message-IDs shaped `<left@right>`. A refusal names the field, never the value.
//
// Two forms of the same message: `keepBcc` (with the Bcc header: Gmail raw, which strips it on
// delivery; the Sent copy; Drafts) and `dropBcc` (without it: SMTP DATA, whose envelope carries
// the Bcc recipients instead, see `envelopeOf`).
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { domainToASCII } from 'node:url';
import MailComposer from 'nodemailer/lib/mail-composer';
import { encodeWord } from 'nodemailer/lib/mime-funcs';
import { CALENDAR_METHODS, type Address } from '@cophrase/contracts';
import {
  ProviderError,
  SendRefusedError,
  type OutgoingAttachment,
  type OutgoingMessage,
} from './adapter.ts';

/** Recipients (To, Cc and Bcc together) one message may carry. */
export const MAX_RECIPIENTS = 500;
/** Longest header value accepted (subject, display names), in characters. */
const MAX_HEADER_VALUE = 2_000;
/**
 * Longest unbroken (whitespace-free) run in a header value. Folding happens only at whitespace,
 * so a longer run could make a header line exceed RFC 5322's 998 octets.
 */
const MAX_UNBROKEN = 900;
/** A subject token longer than this goes out as RFC 2047 encoded words, which fold. */
const LONG_TOKEN = 76;
/** Longest address (RFC 5321 path limit). */
const MAX_ADDRESS = 254;
/** Message-IDs kept in `References` (first and last 20, as the draft builder trims them). */
const MAX_REFERENCES = 40;

/** A header value refused before building: `field` names it (`subject`, `to[2].name`, ...). */
export class HeaderValidationError extends ProviderError {
  readonly field: string;

  constructor(field: string, problem: string) {
    super('invalid_request', `Outgoing header ${field}: ${problem}`);
    this.name = 'HeaderValidationError';
    this.field = field;
  }
}

/** The parts of an outgoing message the builder reads (`OutgoingMessage` minus its raw forms). */
export type MimeParts = Omit<OutgoingMessage, 'raw' | 'kind' | 'parent'> &
  Partial<Pick<OutgoingMessage, 'kind' | 'parent'>> & {
    /** The Date header; defaults to the time of each build. */
    date?: Date;
  };

// C0 controls (CR and LF included), DEL and the Unicode line and paragraph separators.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/;
// The same minus horizontal tab, which may appear inside a folded-free header value.
// eslint-disable-next-line no-control-regex
const CONTROL_EXCEPT_TAB = /[\u0000-\u0008\u000a-\u001f\u007f\u2028\u2029]/;

/** Plain addr-spec: a dot-atom or quoted-free local part, `@`, a domain of LDH labels. */
const LOCAL_PART = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const DOMAIN_LABEL = /^(?!-)[A-Za-z0-9-]{1,63}(?<!-)$/;
/** Our own Message-IDs and Content-IDs: `<left@right>`, both sides atext and dots only. */
const ATEXT_DOTS = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+";
const MESSAGE_ID = new RegExp(`^<${ATEXT_DOTS}@${ATEXT_DOTS}>$`);
/**
 * Message-IDs taken from other mail (In-Reply-To, References): printable ASCII without space or
 * angle brackets, since other mailers are not always strict.
 */
const FOREIGN_MESSAGE_ID = /^<[\x21-\x3b\x3d\x3f-\x7e]+@[\x21-\x3b\x3d\x3f-\x7e]+>$/;

function checkText(field: string, value: string, { allowTab = true } = {}): void {
  if ((allowTab ? CONTROL_EXCEPT_TAB : CONTROL).test(value)) {
    throw new HeaderValidationError(field, 'contains a line break or control character');
  }
  if (value.length > MAX_HEADER_VALUE) throw new HeaderValidationError(field, 'too long');
  if (new RegExp(`\\S{${MAX_UNBROKEN + 1}}`).test(value)) {
    throw new HeaderValidationError(field, `has an unbroken run over ${MAX_UNBROKEN} characters`);
  }
}

/** The ASCII (punycode) form of a domain, or null when it is not a valid host name. */
function asciiDomain(domain: string): string | null {
  const ascii = domainToASCII(domain);
  if (!ascii || ascii.length > 253) return null;
  const labels = ascii.split('.');
  if (labels.length < 2 || !labels.every((label) => DOMAIN_LABEL.test(label))) return null;
  return ascii.toLowerCase();
}

/** Whether `email` is one plain addr-spec (no display name, group, comment or route). */
export function isPlainAddress(email: string): boolean {
  if (email.length > MAX_ADDRESS || CONTROL.test(email)) return false;
  const at = email.lastIndexOf('@');
  if (at <= 0 || at === email.length - 1) return false;
  const local = email.slice(0, at);
  if (local.length > 64 || !LOCAL_PART.test(local)) return false;
  return asciiDomain(email.slice(at + 1)) !== null;
}

/**
 * Validates an address. Recipients that fail are a permanent `invalid_recipient` refusal (the
 * draft goes back for editing); a bad From or Reply-To is a header error.
 */
function checkAddress(field: string, address: Address, recipient: boolean): void {
  if (address.name !== undefined) checkText(`${field}.name`, address.name);
  if (!isPlainAddress(address.email)) {
    if (recipient) throw new SendRefusedError('invalid_recipient', `Invalid address in ${field}`);
    throw new HeaderValidationError(field, 'not a valid address');
  }
}

function checkMessageId(field: string, value: string, { foreign = false } = {}): void {
  if (value.length > 900 || !(foreign ? FOREIGN_MESSAGE_ID : MESSAGE_ID).test(value)) {
    throw new HeaderValidationError(field, 'not a valid Message-ID');
  }
}

/** Content-ID: the Message-ID shape without angle brackets. */
function checkContentId(field: string, value: string): void {
  if (!MESSAGE_ID.test(`<${value}>`) || value.length > 250) {
    throw new HeaderValidationError(field, 'not a valid Content-ID');
  }
}

const MIME_TYPE =
  /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/;

/**
 * Checks every header value of a message (a draft may still have no recipients). Throws
 * `SendRefusedError('invalid_recipient')` for a bad recipient or more than `MAX_RECIPIENTS`,
 * `HeaderValidationError` for anything else. The body (HTML and text) is not a header and is not
 * checked here.
 */
export function validateHeaders(message: MimeParts): void {
  checkAddress('from', message.from, false);
  message.replyTo.forEach((address, i) => checkAddress(`replyTo[${i}]`, address, false));
  const lists = { to: message.to, cc: message.cc, bcc: message.bcc };
  let count = 0;
  for (const [field, list] of Object.entries(lists)) {
    list.forEach((address, i) => checkAddress(`${field}[${i}]`, address, true));
    count += list.length;
  }
  if (count > MAX_RECIPIENTS) {
    throw new SendRefusedError('invalid_recipient', `More than ${MAX_RECIPIENTS} recipients`);
  }
  checkText('subject', message.subject);
  checkMessageId('messageId', message.rfcMessageId);
  if (message.inReplyTo !== null) {
    checkMessageId('inReplyTo', message.inReplyTo, { foreign: true });
  }
  if (message.references.length > MAX_REFERENCES) {
    throw new HeaderValidationError('references', 'too many Message-IDs');
  }
  message.references.forEach((id, i) => checkMessageId(`references[${i}]`, id, { foreign: true }));
  message.attachments.forEach((attachment, i) => {
    const field = `attachments[${i}]`;
    checkText(`${field}.filename`, attachment.filename, { allowTab: false });
    if (attachment.filename.trim() === '') {
      throw new HeaderValidationError(`${field}.filename`, 'empty');
    }
    if (!MIME_TYPE.test(attachment.mimeType)) {
      throw new HeaderValidationError(`${field}.mimeType`, 'not a MIME type');
    }
    if (attachment.contentId !== null) checkContentId(`${field}.contentId`, attachment.contentId);
    if (attachment.inline && attachment.contentId === null) {
      throw new HeaderValidationError(`${field}.contentId`, 'an inline part needs a Content-ID');
    }
  });
  if (message.icalEvent) checkIcalEvent(message.icalEvent);
}

/** U+FEFF, built so no raw byte-order mark sits in this source. */
const BOM = String.fromCharCode(0xfeff);

/** Largest iMIP part accepted, in UTF-16 code units (about the invitation reader's limit). */
export const MAX_ICAL_EVENT_LENGTH = 256 * 1024;

/**
 * An iMIP part (RFC 6047): a known iTIP method, a `VCALENDAR` whose own `METHOD` property is the
 * same method (section 2.4: the Content-Type `method` parameter must match it), no NUL, within
 * size. The content is a body part (transfer-encoded by the composer), not a header.
 */
function checkIcalEvent(event: NonNullable<MimeParts['icalEvent']>): void {
  if (!CALENDAR_METHODS.includes(event.method)) {
    throw new HeaderValidationError('icalEvent.method', 'not an iTIP method');
  }
  if (event.content.length > MAX_ICAL_EVENT_LENGTH) {
    throw new HeaderValidationError('icalEvent.content', 'too long');
  }
  if (event.content.includes('\u0000')) {
    throw new HeaderValidationError('icalEvent.content', 'contains a NUL character');
  }
  // Unfold (RFC 5545 3.1), then read the calendar-level METHOD (before the first component).
  // (A leading byte-order mark is tolerated.)
  const content = event.content.startsWith(BOM) ? event.content.slice(1) : event.content;
  const lines = content.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  if (lines[0]?.trim().toUpperCase() !== 'BEGIN:VCALENDAR') {
    throw new HeaderValidationError('icalEvent.content', 'not a VCALENDAR');
  }
  let method: string | null = null;
  for (const line of lines.slice(1)) {
    const upper = line.toUpperCase();
    if (upper.startsWith('BEGIN:')) break;
    const match = /^METHOD(?:;[^:]*)?:(.*)$/i.exec(line);
    if (match) method = match[1]!.trim().toUpperCase();
  }
  if (method !== event.method) {
    throw new HeaderValidationError('icalEvent.content', 'METHOD does not match the part');
  }
}

/** `validateHeaders` plus what a send needs: at least one recipient. */
export function validateOutgoing(message: MimeParts): void {
  validateHeaders(message);
  if (message.to.length + message.cc.length + message.bcc.length === 0) {
    throw new SendRefusedError('invalid_recipient', 'No recipients');
  }
}

/** 48-bit time, version 7, 74 random bits, RFC 4122 variant. */
function uuidv7(now = Date.now()): string {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(now, 0, 6);
  bytes[6] = 0x70 | (bytes[6]! & 0x0f);
  bytes[8] = 0x80 | (bytes[8]! & 0x3f);
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * A new Message-ID `<uuidv7@from-domain>`, generated once when a draft is created and kept across
 * provider pushes. The domain is the From address's, in its ASCII form.
 */
export function createMessageId(fromEmail: string, now = Date.now()): string {
  const domain = asciiDomain(fromEmail.slice(fromEmail.lastIndexOf('@') + 1));
  if (!domain) throw new HeaderValidationError('from', 'not a valid address');
  return `<${uuidv7(now)}@${domain}>`;
}

function formatted(address: Address): { name: string; address: string } {
  return { name: address.name ?? '', address: address.email };
}

/** The SMTP envelope: From and every recipient, Bcc included (the `dropBcc` form omits its header). */
export function envelopeOf(message: Pick<MimeParts, 'from' | 'to' | 'cc' | 'bcc'>): {
  from: string;
  to: string[];
} {
  const seen = new Set<string>();
  const to: string[] = [];
  for (const address of [...message.to, ...message.cc, ...message.bcc]) {
    const key = address.email.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    to.push(address.email);
  }
  return { from: message.from.email, to };
}

/**
 * The Content-Type a part goes out with. `multipart/*` would be read as structure and
 * `message/*` may not be base64-encoded (RFC 2046), so both are sent as opaque bytes; the
 * filename keeps the type recognisable.
 */
export function partContentType(mimeType: string): string {
  return /^(multipart|message)\//i.test(mimeType) ? 'application/octet-stream' : mimeType;
}

function attachmentOf(attachment: OutgoingAttachment) {
  return {
    filename: attachment.filename,
    contentType: partContentType(attachment.mimeType),
    content: Readable.from(attachment.open()),
    contentDisposition: attachment.inline ? 'inline' : 'attachment',
    ...(attachment.contentId !== null ? { cid: attachment.contentId } : {}),
  };
}

/**
 * The message as a byte stream. Validates its headers first (throws before any byte; a draft
 * without recipients builds); attachments are read
 * through their `open()` once per build. File and URL access stay off, so no part can pull in
 * a local file or a remote resource.
 */
export async function* buildMime(
  message: MimeParts,
  { keepBcc }: { keepBcc: boolean },
): AsyncIterable<Uint8Array> {
  validateHeaders(message);
  const composer = new MailComposer({
    from: formatted(message.from),
    ...(message.replyTo.length > 0 ? { replyTo: message.replyTo.map(formatted) } : {}),
    ...(message.to.length > 0 ? { to: message.to.map(formatted) } : {}),
    ...(message.cc.length > 0 ? { cc: message.cc.map(formatted) } : {}),
    ...(message.bcc.length > 0 ? { bcc: message.bcc.map(formatted) } : {}),
    // An ASCII subject with a long token would be written as is and could not fold: encoded
    // words can (Nodemailer leaves an all-ASCII, already-encoded value alone).
    subject: new RegExp(`\\S{${LONG_TOKEN + 1}}`).test(message.subject)
      ? encodeWord(message.subject, 'Q', 52)
      : message.subject,
    messageId: message.rfcMessageId,
    date: message.date ?? new Date(),
    ...(message.inReplyTo !== null ? { inReplyTo: message.inReplyTo } : {}),
    ...(message.references.length > 0 ? { references: message.references } : {}),
    text: message.text,
    html: message.html,
    // iMIP: the last `multipart/alternative` part (`text/calendar; charset=utf-8; method=…`),
    // plus the same calendar as an `invite.ics` attachment, as calendar clients expect.
    ...(message.icalEvent
      ? { icalEvent: { method: message.icalEvent.method, content: message.icalEvent.content } }
      : {}),
    attachments: message.attachments.map(attachmentOf),
    disableFileAccess: true,
    disableUrlAccess: true,
    newline: '\r\n',
  });
  const root = composer.compile();
  root.keepBcc = keepBcc;
  for await (const chunk of root.createReadStream()) {
    yield typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Uint8Array);
  }
}

/** Collects a byte stream (a built message, an attachment) into one buffer. */
export async function collect(stream: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/** Both raw forms of a message, for `OutgoingMessage.raw`. */
export function rawForms(message: MimeParts): NonNullable<OutgoingMessage['raw']> {
  // One Date for every build (the SMTP copy, the Sent append): built seconds apart they differed
  // only in Date, which is part of a message's identity, so a self-send showed extra copies.
  const pinned = { ...message, date: message.date ?? new Date() };
  return {
    keepBcc: () => buildMime(pinned, { keepBcc: true }),
    dropBcc: () => buildMime(pinned, { keepBcc: false }),
  };
}

/**
 * An `OutgoingMessage` from its parts: headers validated (a draft may lack recipients; sends check
 * them), with both raw forms (`raw: null` for adapters that send structured requests, such as
 * Graph, with `structured: true`).
 */
export function buildOutgoingMessage(
  parts: Omit<OutgoingMessage, 'raw'>,
  { structured = false }: { structured?: boolean } = {},
): OutgoingMessage {
  validateHeaders(parts);
  return { ...parts, raw: structured ? null : rawForms(parts) };
}
