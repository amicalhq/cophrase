// SPDX-License-Identifier: AGPL-3.0-only

// Maps Gmail labels and messages onto the adapter's normalized shapes.
import type { SystemLabel } from '@cophrase/contracts';
import type {
  ProviderAttachment,
  ProviderCalendarPart,
  ProviderFolder,
  ProviderMessage,
} from '../adapter.ts';
import { captureHeaders } from '../adapter.ts';
import { contentTypeMethod, isCalendarType } from '../invite-capture.ts';
import { parseMime } from '../mime.ts';
import type { GmailLabel, GmailMessage, GmailMessagePart } from './types.ts';

const SYSTEM_LABELS: Record<string, { systemId: SystemLabel; name: string }> = {
  INBOX: { systemId: 'inbox', name: 'Inbox' },
  SENT: { systemId: 'sent', name: 'Sent' },
  DRAFT: { systemId: 'draft', name: 'Drafts' },
  TRASH: { systemId: 'trash', name: 'Trash' },
  SPAM: { systemId: 'spam', name: 'Spam' },
  STARRED: { systemId: 'starred', name: 'Starred' },
  IMPORTANT: { systemId: 'important', name: 'Important' },
  CATEGORY_PERSONAL: { systemId: 'category_personal', name: 'Personal' },
  CATEGORY_SOCIAL: { systemId: 'category_social', name: 'Social' },
  CATEGORY_PROMOTIONS: { systemId: 'category_promotions', name: 'Promotions' },
  CATEGORY_UPDATES: { systemId: 'category_updates', name: 'Updates' },
  CATEGORY_FORUMS: { systemId: 'category_forums', name: 'Forums' },
};

/**
 * Gmail system labels that are not placements: UNREAD is the read flag, CHAT holds Hangouts
 * history. They are left out of folders and placements.
 */
export const NON_PLACEMENT_LABELS = new Set(['UNREAD', 'CHAT']);

/** Gmail labels as folders. User labels nest by `/` in their names. */
export function mapLabels(labels: GmailLabel[]): ProviderFolder[] {
  const userByName = new Map<string, GmailLabel>();
  for (const label of labels) {
    if (label.type !== 'system' && !SYSTEM_LABELS[label.id]) userByName.set(label.name, label);
  }
  const folders: ProviderFolder[] = [];
  for (const label of labels) {
    if (NON_PLACEMENT_LABELS.has(label.id)) continue;
    const system = SYSTEM_LABELS[label.id];
    const color = label.color?.backgroundColor ?? null;
    if (system) {
      folders.push({
        providerId: label.id,
        name: system.name,
        parentProviderId: null,
        type: 'system',
        systemId: system.systemId,
        isFolder: false,
        color,
      });
      continue;
    }
    if (label.type === 'system') {
      folders.push({
        providerId: label.id,
        name: label.name,
        parentProviderId: null,
        type: 'system',
        systemId: null,
        isFolder: false,
        color,
      });
      continue;
    }
    // Longest existing ancestor path wins; a missing ancestor keeps the rest of the path in the name.
    let parent: GmailLabel | null = null;
    let name = label.name;
    for (
      let cut = label.name.lastIndexOf('/');
      cut > 0;
      cut = label.name.lastIndexOf('/', cut - 1)
    ) {
      const candidate = userByName.get(label.name.slice(0, cut));
      if (candidate) {
        parent = candidate;
        name = label.name.slice(cut + 1);
        break;
      }
    }
    folders.push({
      providerId: label.id,
      name,
      parentProviderId: parent?.id ?? null,
      type: 'user',
      systemId: null,
      isFolder: false,
      color,
    });
  }
  return folders;
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/** Gmail snippets are HTML-escaped. */
export function decodeSnippet(snippet: string): string {
  return snippet.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity[0] === '#') {
      const code =
        entity[1] === 'x' || entity[1] === 'X'
          ? parseInt(entity.slice(2), 16)
          : parseInt(entity.slice(1), 10);
      // Only Unicode scalar values: a lone surrogate would make the text invalid UTF-8.
      const scalar = Number.isInteger(code) && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
      return scalar ? String.fromCodePoint(code) : '\ufffd';
    }
    return ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function header(part: GmailMessagePart | undefined, name: string): string | null {
  const lower = name.toLowerCase();
  return part?.headers?.find((h) => h.name.toLowerCase() === lower)?.value ?? null;
}

const ADDRESS_HEADERS = [
  'From',
  'To',
  'Cc',
  'Bcc',
  'Reply-To',
  'Subject',
  'Message-ID',
  'In-Reply-To',
  'References',
];

/** Prefix for attachment refs of parts whose data Gmail returned inline (no attachmentId). */
export const PART_REF_PREFIX = 'part:';

function collectAttachments(part: GmailMessagePart, out: ProviderAttachment[]): void {
  if (part.parts?.length) {
    for (const child of part.parts) collectAttachments(child, out);
    return;
  }
  const mimeType = (part.mimeType ?? 'application/octet-stream').toLowerCase();
  if (mimeType.startsWith('multipart/')) return;
  const disposition = (header(part, 'Content-Disposition') ?? '').trim().toLowerCase();
  const isAttachmentDisposition = disposition.startsWith('attachment');
  const filename = part.filename ?? '';
  const contentId = header(part, 'Content-ID')?.trim().replace(/^<|>$/g, '') || null;
  const isBodyText =
    (mimeType === 'text/plain' || mimeType === 'text/html') &&
    !filename &&
    !isAttachmentDisposition;
  if (isBodyText) return;
  if (!filename && !part.body?.attachmentId && !contentId && !isAttachmentDisposition) return;
  const attachmentId = part.body?.attachmentId;
  out.push({
    providerRef: attachmentId ?? `${PART_REF_PREFIX}${part.partId ?? ''}`,
    filename: filename || 'attachment',
    mimeType,
    size: part.body?.size ?? 0,
    contentId,
    inline: contentId !== null && !isAttachmentDisposition,
  });
}

/** Parts walked looking for an invitation (a message has far fewer). */
const MAX_INVITE_SCAN_PARTS = 200;

/**
 * The message's invitation: the first `text/calendar` (or `application/ics`) leaf whose
 * Content-Type names an iTIP method (RFC 6047). An invitation's alternative part usually has no
 * filename and its data may come inline (no attachmentId), so it is referenced by part id.
 * Undefined when the payload carries no part structure (nothing can be said either way).
 */
export function captureInvite(
  payload: GmailMessagePart | undefined,
): Pick<ProviderMessage, 'calendarMethod' | 'calendarPart'> {
  if (!payload || (payload.parts === undefined && payload.body === undefined)) return {};
  let scanned = 0;
  const stack: GmailMessagePart[] = [payload];
  while (stack.length > 0 && scanned < MAX_INVITE_SCAN_PARTS) {
    const part = stack.shift()!;
    scanned += 1;
    if (part.parts?.length) {
      stack.unshift(...part.parts);
      continue;
    }
    if (!isCalendarType(part.mimeType)) continue;
    const method = contentTypeMethod(header(part, 'Content-Type'));
    if (!method) continue;
    const attachmentId = part.body?.attachmentId;
    const calendarPart: ProviderCalendarPart = {
      kind: 'part',
      attachment: {
        providerRef: attachmentId ?? `${PART_REF_PREFIX}${part.partId ?? ''}`,
        filename: part.filename || 'invite.ics',
        mimeType: 'text/calendar',
        size: part.body?.size ?? 0,
        contentId: null,
        inline: false,
      },
    };
    return { calendarMethod: method, calendarPart };
  }
  return { calendarMethod: null, calendarPart: null };
}

export function placementsFromLabels(labelIds: string[] | undefined) {
  return (labelIds ?? [])
    .filter((id) => !NON_PLACEMENT_LABELS.has(id))
    .map((folderProviderId) => ({ folderProviderId }));
}

export function flagsFromLabels(labelIds: string[] | undefined) {
  const labels = new Set(labelIds ?? []);
  return {
    unread: labels.has('UNREAD'),
    starred: labels.has('STARRED'),
    draft: labels.has('DRAFT'),
  };
}

/** Normalizes a `format=full` (or `metadata`) message. Header decoding goes through postal-mime. */
export async function toProviderMessage(message: GmailMessage): Promise<ProviderMessage> {
  const payload = message.payload;
  const lines: string[] = [];
  for (const name of ADDRESS_HEADERS) {
    const value = header(payload, name);
    if (value !== null) lines.push(`${name}: ${value.replace(/[\r\n]+/g, ' ')}`);
  }
  const parsed = await parseMime(`${lines.join('\r\n')}\r\n\r\n`);
  const attachments: ProviderAttachment[] = [];
  if (payload) collectAttachments(payload, attachments);
  const flags = flagsFromLabels(message.labelIds);
  return {
    providerMessageId: message.id,
    providerThreadId: message.threadId,
    rfcMessageId: parsed.rfcMessageId,
    inReplyTo: parsed.inReplyTo,
    references: parsed.references,
    from: parsed.from,
    to: parsed.to,
    cc: parsed.cc,
    bcc: parsed.bcc,
    replyTo: parsed.replyTo,
    subject: parsed.subject,
    snippet: decodeSnippet(message.snippet ?? ''),
    internalDate: new Date(Number(message.internalDate ?? 0)),
    ...flags,
    placements: placementsFromLabels(message.labelIds),
    attachments,
    sizeEstimate: message.sizeEstimate ?? null,
    providerVersion: message.historyId ?? null,
    ...(payload?.headers ? { capturedHeaders: captureHeaders(payload.headers) } : {}),
    ...captureInvite(payload),
  };
}

/** Finds a part by Gmail partId (`''` is the root, `0.1` the second child of the first child). */
export function findPart(root: GmailMessagePart, partId: string): GmailMessagePart | null {
  if ((root.partId ?? '') === partId) return root;
  for (const child of root.parts ?? []) {
    const found = findPart(child, partId);
    if (found) return found;
  }
  return null;
}
