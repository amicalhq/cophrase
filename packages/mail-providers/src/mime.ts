// SPDX-License-Identifier: AGPL-3.0-only

// RFC 5322 / MIME parsing shared by adapters that receive raw messages (Gmail `format=raw`,
// IMAP BODY[]), and a small builder used by test fakes.
import PostalMime from 'postal-mime';
import type { Address } from '@cophrase/contracts';
import type { ProviderAttachment, ProviderBody } from './adapter.ts';

export interface ParsedMime {
  rfcMessageId: string | null;
  inReplyTo: string | null;
  references: string[];
  from: Address | null;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  replyTo: Address[];
  subject: string;
  date: Date | null;
  body: ProviderBody;
  attachments: Array<Omit<ProviderAttachment, 'providerRef'> & { data: Uint8Array }>;
}

type PostalAddress = { name?: string; address?: string; group?: PostalAddress[] };

function addresses(list: PostalAddress[] | PostalAddress | undefined): Address[] {
  if (!list) return [];
  const flat: Address[] = [];
  for (const entry of Array.isArray(list) ? list : [list]) {
    if (entry.group) flat.push(...addresses(entry.group));
    else if (entry.address)
      flat.push({ email: entry.address, ...(entry.name ? { name: entry.name } : {}) });
  }
  return flat;
}

function angleIds(value: string | undefined): string[] {
  return value ? (value.match(/<[^<>]+>/g) ?? []) : [];
}

function bytes(content: ArrayBuffer | Uint8Array | string): Uint8Array {
  if (typeof content === 'string') return new TextEncoder().encode(content);
  return content instanceof Uint8Array ? content : new Uint8Array(content);
}

export async function parseMime(raw: Uint8Array | string): Promise<ParsedMime> {
  const email = await PostalMime.parse(raw);
  const inline: NonNullable<ProviderBody['inlineParts']> = [];
  const attachments: ParsedMime['attachments'] = [];
  for (const part of email.attachments) {
    const data = bytes(part.content);
    const contentId = part.contentId ? part.contentId.replace(/^<|>$/g, '') : null;
    const isInline = part.disposition === 'inline' && contentId !== null;
    if (isInline) inline.push({ contentId, mimeType: part.mimeType, data });
    attachments.push({
      filename: part.filename ?? 'attachment',
      mimeType: part.mimeType,
      size: data.byteLength,
      contentId,
      inline: isInline,
      data,
    });
  }
  const references = angleIds(email.references);
  return {
    rfcMessageId: email.messageId ?? null,
    inReplyTo: angleIds(email.inReplyTo)[0] ?? null,
    references,
    from: addresses(email.from)[0] ?? null,
    to: addresses(email.to),
    cc: addresses(email.cc),
    bcc: addresses(email.bcc),
    replyTo: addresses(email.replyTo),
    subject: email.subject ?? '',
    date: email.date ? new Date(email.date) : null,
    body: {
      html: email.html ?? null,
      text: email.text ?? null,
      ...(inline.length > 0 ? { inlineParts: inline } : {}),
    },
    attachments,
  };
}

/** Deterministic thread key for providers without server threads (IMAP). */
export function rootThreadKey(
  parsed: Pick<ParsedMime, 'references' | 'inReplyTo' | 'rfcMessageId'>,
): string | null {
  return parsed.references[0] ?? parsed.inReplyTo ?? parsed.rfcMessageId;
}

export interface TestMessageInput {
  from: Address;
  to: Address[];
  cc?: Address[];
  subject: string;
  date: Date;
  text?: string;
  html?: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
  attachments?: Array<{
    filename: string;
    mimeType: string;
    content: Uint8Array;
    contentId?: string;
  }>;
}

function formatAddress(address: Address): string {
  return address.name ? `"${address.name.replaceAll('"', '')}" <${address.email}>` : address.email;
}

function base64Lines(data: Uint8Array): string {
  return (
    Buffer.from(data)
      .toString('base64')
      .match(/.{1,76}/g) ?? []
  ).join('\r\n');
}

/** Builds a raw RFC 5322 message for fakes and Greenmail. Not a general-purpose composer. */
export function buildRawMessage(input: TestMessageInput): string {
  const boundary = (tag: string) => `----=_cophrase_${tag}_${input.date.getTime().toString(36)}`;
  const headers = [
    `From: ${formatAddress(input.from)}`,
    `To: ${input.to.map(formatAddress).join(', ')}`,
    ...(input.cc?.length ? [`Cc: ${input.cc.map(formatAddress).join(', ')}`] : []),
    `Subject: ${input.subject}`,
    `Date: ${input.date.toUTCString()}`,
    `Message-ID: ${input.messageId ?? `<${input.date.getTime().toString(36)}.${Math.random().toString(36).slice(2)}@cophrase.test>`}`,
    ...(input.inReplyTo ? [`In-Reply-To: ${input.inReplyTo}`] : []),
    ...(input.references?.length ? [`References: ${input.references.join(' ')}`] : []),
    'MIME-Version: 1.0',
  ];
  const textPart = `Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64Lines(new TextEncoder().encode(input.text ?? ''))}`;
  const htmlPart = input.html
    ? `Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64Lines(new TextEncoder().encode(input.html))}`
    : null;
  const alt = boundary('alt');
  const bodyPart = htmlPart
    ? `Content-Type: multipart/alternative; boundary="${alt}"\r\n\r\n--${alt}\r\n${textPart}\r\n--${alt}\r\n${htmlPart}\r\n--${alt}--`
    : textPart;
  if (!input.attachments?.length) return `${headers.join('\r\n')}\r\n${bodyPart}\r\n`;
  const mixed = boundary('mixed');
  const parts = input.attachments.map((attachment) =>
    [
      `Content-Type: ${attachment.mimeType}; name="${attachment.filename}"`,
      `Content-Disposition: ${attachment.contentId ? 'inline' : 'attachment'}; filename="${attachment.filename}"`,
      ...(attachment.contentId ? [`Content-ID: <${attachment.contentId}>`] : []),
      'Content-Transfer-Encoding: base64',
      '',
      base64Lines(attachment.content),
    ].join('\r\n'),
  );
  return [
    ...headers,
    `Content-Type: multipart/mixed; boundary="${mixed}"`,
    '',
    `--${mixed}`,
    bodyPart,
    ...parts.map((part) => `--${mixed}\r\n${part}`),
    `--${mixed}--`,
    '',
  ].join('\r\n');
}
