// SPDX-License-Identifier: AGPL-3.0-only

// Gmail drafts, sending and identities.
//
// - Drafts are raw MIME (the `keepBcc` form) through the upload endpoint: `uploadType=multipart`
//   up to 5 MB, `resumable` above (a lost chunk is resumed from the offset the session reports,
//   a lost final response is read back from the session, so nothing is uploaded or created
//   twice). Every `drafts.update` gives the draft a new message ID: the draft ID is the stable
//   reference, the message ID its version.
// - Sending is `drafts.update` with the final MIME (skipped when `upToDate`), then
//   `drafts.send {id}`; without a draft (a `gmail.send`-only grant) `messages.send` with the raw
//   message. A send goes through its own client: no retry inside the call (a lost response may
//   mean Gmail sent it; `findSent` decides) and its own gate allowance. Afterwards the adapter
//   reads the Message-ID Gmail stored, which is what the receipt records.
// - `findSent`: `drafts.get` 200 → not sent (drafts.send deletes the draft as it sends); 404 →
//   look in Sent for the Message-ID (`rfc822msgid:`, then the Message-ID and
//   `X-Google-Original-Message-ID` of the newest Sent messages, for a rewritten one); not found →
//   `unknown`, never "sent" and never a send.
// - Permanent refusals are `SendRefusedError`: the daily sending limit (`sending_limit`, not a
//   rate limit), size (`too_large`), invalid recipients, a grant without a send scope.
// Error messages carry endpoint names and statuses only; upload session URIs are never logged.
import {
  ProviderError,
  SendRefusedError,
  type OutgoingMessage,
  type ProviderDraftRef,
  type ProviderDraftState,
  type ProviderIdentity,
  type ProviderRefusal,
  type SendReceipt,
} from '../adapter.ts';
import { DraftConflictError } from '../draft-conflict.ts';
import { collect, validateOutgoing } from '../mime-build.ts';
import { GMAIL_MAX_RAW_BYTES, GMAIL_MULTIPART_UPLOAD_LIMIT } from '../scopes.ts';
import type { GmailHttp, HttpMethod, SendOptions } from './http.ts';
import type {
  GmailDraft,
  GmailErrorBody,
  GmailListDraftsResponse,
  GmailListMessagesResponse,
  GmailMessage,
  GmailSendAs,
} from './types.ts';

/** Bytes per resumable chunk (2 MiB): a multiple of 256 KiB, as the upload protocol requires. */
export const DEFAULT_RESUMABLE_CHUNK_BYTES = 8 * 256 * 1024;
/** Lost chunks (network failures, 5xx) one upload resumes from before giving up. */
const MAX_LOST_CHUNKS = 5;
/** Newest Sent messages `findSent` checks for a rewritten Message-ID. */
export const FIND_SENT_SCAN = 25;
/** Upload requests may take longer than ordinary calls. */
const UPLOAD_TIMEOUT_MS = 5 * 60_000;
const SCOPE_REASONS = new Set(['insufficientPermissions', 'ACCESS_TOKEN_SCOPE_INSUFFICIENT']);
const RATE_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded']);

export interface GmailComposeClients {
  /** Reads (drafts.get, drafts.list, messages, sendAs): retries inside the call. */
  read: GmailHttp;
  /** Repeatable writes (drafts.update, drafts.delete, upload session start): retries. */
  write: GmailHttp;
  /** Writes that must not repeat (drafts.create, upload chunks): no retry, write gate. */
  once: GmailHttp;
  /** Sends (drafts.send, messages.send): no retry, the gate's send allowance. */
  send: GmailHttp;
}

export interface GmailComposeOptions {
  /** `.../upload/gmail/v1/users/me/`, derived from the API base URL. */
  uploadBaseUrl: string;
  resumableChunkBytes?: number;
  sleep: (ms: number) => Promise<void>;
}

/** The upload endpoint for an API base URL (`/gmail/v1/` → `/upload/gmail/v1/`). */
export function gmailUploadBaseUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  url.pathname = url.pathname.replace(/\/gmail\/v1\//, '/upload/gmail/v1/');
  return url.toString();
}

/** Only identifier-shaped text and matched phrases leave a Gmail error body. */
function errorText(body: unknown): string {
  const error = (body as GmailErrorBody | null)?.error;
  return [error?.message, ...(error?.errors ?? []).map((e) => e.message)]
    .filter((m): m is string => typeof m === 'string')
    .join('\n');
}

/**
 * Maps what Gmail says when it refuses a draft upload or a send onto a permanent refusal, or
 * undefined for the client's default mapping. The message text is matched here and never kept.
 */
function refusalFor(operation: 'draft' | 'send'): NonNullable<SendOptions['mapError']> {
  return (status: number, body: unknown, refusal: ProviderRefusal) => {
    const text = errorText(body);
    const reason = refusal.reason ?? '';
    if (status === 413 || /too large|exceeds the (maximum|limit)|maximum size/i.test(text)) {
      return new SendRefusedError('too_large', `Gmail ${operation}: message too large`);
    }
    if (operation === 'draft') return undefined;
    // The daily sending limit: 403 `dailyLimitExceeded`, or a rate-limit refusal that names mail
    // sending ("... (Mail sending)"). Waiting seconds does not help; the user is told.
    if (
      (status === 403 && reason === 'dailyLimitExceeded') ||
      ((status === 429 || status === 403) && RATE_REASONS.has(reason) && /mail sending/i.test(text))
    ) {
      return new SendRefusedError('sending_limit', `Gmail send: ${status} sending limit`);
    }
    if (status === 403 && SCOPE_REASONS.has(reason)) {
      return new SendRefusedError('send_not_allowed', `Gmail send: 403 ${reason}`);
    }
    if (status === 400 && /recipient|invalid (to|cc|bcc) header|invalid.*address/i.test(text)) {
      return new SendRefusedError('invalid_recipient', 'Gmail send: invalid recipient');
    }
    return undefined;
  };
}

function gmailRef(
  ref: ProviderDraftRef | undefined,
): Extract<ProviderDraftRef, { provider: 'gmail' }> | undefined {
  if (ref === undefined) return undefined;
  if (ref.provider !== 'gmail') {
    throw new ProviderError('invalid_request', 'Not a Gmail draft reference');
  }
  return ref;
}

function draftResult(draft: GmailDraft): { ref: ProviderDraftRef; version: string } {
  const messageId = draft.message?.id;
  if (!draft.id || !messageId) throw new ProviderError('provider', 'Gmail draft without IDs');
  return { ref: { provider: 'gmail', draftId: draft.id, messageId }, version: messageId };
}

function header(message: GmailMessage | null, name: string): string | null {
  const lower = name.toLowerCase();
  return message?.payload?.headers?.find((h) => h.name.toLowerCase() === lower)?.value ?? null;
}

/** `<a@b>` compared without case on either side of the brackets' content. */
function sameMessageId(a: string | null, b: string): boolean {
  return a !== null && a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** `bytes=0-1234` → 1235 (the next offset); no header → 0. */
function nextOffset(range: string | null): number {
  const end = range ? /bytes=\d+-(\d+)/.exec(range)?.[1] : undefined;
  return end === undefined ? 0 : Number(end) + 1;
}

function multipartRelated(
  metadata: unknown,
  raw: Uint8Array,
): { body: Buffer; contentType: string } {
  const json = Buffer.from(JSON.stringify(metadata));
  // A view of the message for the boundary check, not a copy.
  const view = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  let boundary = '';
  do {
    boundary = `cophrase_upload_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  } while (view.includes(boundary));
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`),
    json,
    Buffer.from(`\r\n--${boundary}\r\nContent-Type: message/rfc822\r\n\r\n`),
    raw,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { body, contentType: `multipart/related; boundary=${boundary}` };
}

export function createGmailCompose(clients: GmailComposeClients, options: GmailComposeOptions) {
  const chunkBytes = Math.max(
    256 * 1024,
    Math.floor((options.resumableChunkBytes ?? DEFAULT_RESUMABLE_CHUNK_BYTES) / (256 * 1024)) *
      256 *
      1024,
  );
  const uploadOrigin = new URL(options.uploadBaseUrl).origin;
  const uploadUrl = (path: string, uploadType: 'multipart' | 'resumable') => {
    const url = new URL(path, options.uploadBaseUrl);
    url.searchParams.set('uploadType', uploadType);
    return url.toString();
  };

  /** A session URI from `Location`: same host as the upload endpoint, or an https Google API host. */
  const sessionUrl = (location: string | null): string => {
    let url: URL;
    try {
      url = new URL(location ?? '');
    } catch {
      throw new ProviderError('provider', 'Gmail upload: no session URI');
    }
    const google = url.protocol === 'https:' && /(^|\.)googleapis\.com$/i.test(url.hostname);
    if (url.origin !== uploadOrigin && !google) {
      throw new ProviderError('provider', 'Gmail upload: session URI on an unexpected host');
    }
    return url.toString();
  };

  /**
   * One upload through the upload endpoint, multipart or resumable by size. `start` makes the
   * first (or only) request; chunk and status requests go through `once`, with lost chunks
   * resumed from the offset the session reports (a lost final response reads the result back).
   */
  async function upload<T>(
    method: HttpMethod,
    path: string,
    name: string,
    metadata: unknown,
    raw: Uint8Array,
    start: GmailHttp,
    mapError: NonNullable<SendOptions['mapError']>,
  ): Promise<T> {
    if (raw.byteLength > GMAIL_MAX_RAW_BYTES) {
      throw new SendRefusedError('too_large', `Gmail ${name}: message too large`);
    }
    if (raw.byteLength <= GMAIL_MULTIPART_UPLOAD_LIMIT) {
      const { body, contentType } = multipartRelated(metadata, raw);
      const response = await start.request(method, uploadUrl(path, 'multipart'), name, {
        body,
        contentType,
        timeoutMs: UPLOAD_TIMEOUT_MS,
        mapError,
      });
      return (await response!.json()) as T;
    }
    const initiated = await clients.write.request(method, uploadUrl(path, 'resumable'), name, {
      body: JSON.stringify(metadata),
      contentType: 'application/json; charset=UTF-8',
      headers: {
        'x-upload-content-type': 'message/rfc822',
        'x-upload-content-length': String(raw.byteLength),
      },
      mapError,
    });
    await initiated!.body?.cancel();
    const session = sessionUrl(initiated!.headers.get('location'));
    const total = raw.byteLength;
    const done = async (response: Response): Promise<T> => (await response.json()) as T;
    let offset = 0;
    let lost = 0;
    for (;;) {
      const end = Math.min(offset + chunkBytes, total);
      let response: Response;
      try {
        response = (await clients.once.request('PUT', session, `${name} upload`, {
          body: raw.subarray(offset, end),
          contentType: 'message/rfc822',
          headers: { 'content-range': `bytes ${offset}-${end - 1}/${total}` },
          accept: (status) => status === 308,
          timeoutMs: UPLOAD_TIMEOUT_MS,
          mapError,
        }))!;
      } catch (error) {
        // Lost on the way (network, 5xx, a throttle): resumable. Anything else is final.
        const retryable =
          error instanceof ProviderError &&
          !(error instanceof SendRefusedError) &&
          (error.code === 'network' ||
            error.code === 'rate_limited' ||
            (error.code === 'provider' && (error.refusal?.status ?? 0) >= 500));
        if (!retryable || (lost += 1) > MAX_LOST_CHUNKS) throw error;
        await options.sleep(error.retryAfterMs ?? 500 * 2 ** (lost - 1));
        // Where does the session stand? It may hold the chunk (only the response was lost) or
        // even be complete (the final chunk's response was lost: the result is returned).
        response = (await clients.write.request('PUT', session, `${name} upload status`, {
          headers: { 'content-range': `bytes */${total}` },
          accept: (status) => status === 308,
          mapError,
        }))!;
      }
      if (response.status !== 308) return done(response);
      await response.body?.cancel();
      offset = nextOffset(response.headers.get('range'));
      if (offset >= total) {
        throw new ProviderError('provider', `Gmail ${name}: upload incomplete`);
      }
    }
  }

  async function raw(message: OutgoingMessage): Promise<Buffer> {
    if (!message.raw) {
      throw new ProviderError('invalid_request', 'Gmail needs the raw message (keepBcc form)');
    }
    return collect(message.raw.keepBcc());
  }

  const threadOf = (message: OutgoingMessage) =>
    message.kind !== 'new' && message.parent ? { threadId: message.parent.providerThreadId } : {};

  async function saveDraft(
    message: OutgoingMessage,
    previous?: ProviderDraftRef,
  ): Promise<{ ref: ProviderDraftRef; version: string }> {
    return save(message, previous, 'draft');
  }

  /** A save as part of `operation`: the pre-send update maps refusals as the send would. */
  async function save(
    message: OutgoingMessage,
    previous: ProviderDraftRef | undefined,
    operation: 'draft' | 'send',
  ): Promise<{ ref: ProviderDraftRef; version: string }> {
    const ref = gmailRef(previous);
    const bytes = await raw(message);
    const mapError = refusalFor(operation);
    if (!ref) {
      // drafts.create is not repeated inside the call: a lost response leaves a draft the caller
      // finds again through `listDrafts` (by Message-ID) instead of a second one.
      const draft = await upload<GmailDraft>(
        'POST',
        'drafts',
        'drafts.create',
        { message: threadOf(message) },
        bytes,
        clients.once,
        mapError,
      );
      return draftResult(draft);
    }
    // drafts.update replaces the draft's message (a new message ID) and is safe to repeat. A
    // draft deleted elsewhere is a 404 (`not_found`), never recreated here.
    const draft = await upload<GmailDraft>(
      'PUT',
      `drafts/${encodeURIComponent(ref.draftId)}`,
      'drafts.update',
      { id: ref.draftId, message: threadOf(message) },
      bytes,
      clients.write,
      mapError,
    );
    return draftResult(draft);
  }

  async function getDraft(previous: ProviderDraftRef): Promise<ProviderDraftState | null> {
    const ref = gmailRef(previous)!;
    const draft = await clients.read.get<GmailDraft>(
      `drafts/${encodeURIComponent(ref.draftId)}`,
      { format: 'minimal' },
      { allowNotFound: true },
    );
    return draft ? draftResult(draft) : null;
  }

  async function deleteDraft(previous: ProviderDraftRef): Promise<void> {
    const ref = gmailRef(previous)!;
    const response = await clients.write.request(
      'DELETE',
      clients.write.url(`drafts/${encodeURIComponent(ref.draftId)}`),
      'drafts.delete',
      { allowNotFound: true },
    );
    await response?.body?.cancel();
  }

  async function listDrafts(pageToken?: string) {
    const response = await clients.read.getOrThrow<GmailListDraftsResponse>('drafts', {
      maxResults: 100,
      pageToken,
    });
    const drafts: Array<{ ref: ProviderDraftRef; messageId: string }> = [];
    for (const draft of response.drafts ?? []) {
      if (!draft.id || !draft.message?.id) continue;
      drafts.push({
        ref: { provider: 'gmail', draftId: draft.id, messageId: draft.message.id },
        messageId: draft.message.id,
      });
    }
    return { drafts, nextPageToken: response.nextPageToken ?? null };
  }

  /** The sent message's stored Message-ID and time; null fields when the read fails. */
  async function receiptOf(sent: { id: string; threadId: string }): Promise<SendReceipt> {
    let stored: GmailMessage | null = null;
    try {
      stored = await clients.read.get<GmailMessage>(
        `messages/${encodeURIComponent(sent.id)}`,
        { format: 'metadata', metadataHeaders: ['Message-ID'] },
        { allowNotFound: true },
      );
    } catch {
      // The send happened; only the read-back failed. The receipt says so with nulls.
    }
    return {
      providerMessageId: sent.id,
      providerThreadId: stored?.threadId ?? sent.threadId,
      rfcMessageId: header(stored, 'Message-ID'),
      sentAt: stored?.internalDate ? new Date(Number(stored.internalDate)) : new Date(),
    };
  }

  async function send(
    message: OutgoingMessage,
    sendOptions: { draft?: ProviderDraftRef; upToDate?: boolean } = {},
  ): Promise<SendReceipt> {
    validateOutgoing(message);
    const mapError = refusalFor('send');
    let ref = gmailRef(sendOptions.draft);
    let sent: GmailMessage | null;
    if (ref) {
      if (!sendOptions.upToDate) {
        ref = gmailRef((await save(message, ref, 'send')).ref)!;
      } else {
        // "Up to date" means the draft holds the version the caller saved; edited elsewhere
        // since (another message ID) or deleted, `drafts.send` would send someone else's text or
        // nothing of ours. Gmail sends have no precondition, so look first, through the send
        // client (its own gate allowance: a send never waits behind reads). Nothing is sent.
        const response = await clients.send.request(
          'GET',
          clients.send.url(`drafts/${encodeURIComponent(ref.draftId)}`, { format: 'minimal' }),
          'drafts.get',
          { allowNotFound: true },
        );
        const current = response ? ((await response.json()) as GmailDraft) : null;
        if (!current || current.message?.id !== ref.messageId) {
          throw new DraftConflictError('The provider draft changed since it was saved');
        }
      }
      const response = await clients.send.request(
        'POST',
        clients.send.url('drafts/send'),
        'drafts.send',
        { body: JSON.stringify({ id: ref.draftId }), contentType: 'application/json', mapError },
      );
      sent = (await response!.json()) as GmailMessage;
    } else {
      // A grant without drafts (`gmail.send` only) sends the raw message itself.
      sent = await upload<GmailMessage>(
        'POST',
        'messages/send',
        'messages.send',
        threadOf(message),
        await raw(message),
        clients.send,
        mapError,
      );
    }
    if (!sent?.id || !sent.threadId) throw new ProviderError('provider', 'Gmail send: no message');
    return receiptOf({ id: sent.id, threadId: sent.threadId });
  }

  /** Sent messages carrying `rfcMessageId`, as stored or as Gmail's original before a rewrite. */
  async function findInSent(rfcMessageId: string): Promise<SendReceipt | null> {
    const metadata = async (id: string) =>
      clients.read.get<GmailMessage>(
        `messages/${encodeURIComponent(id)}`,
        {
          format: 'metadata',
          metadataHeaders: ['Message-ID', 'X-Google-Original-Message-ID'],
        },
        { allowNotFound: true },
      );
    const matches = (message: GmailMessage | null): message is GmailMessage =>
      message !== null &&
      (message.labelIds ?? []).includes('SENT') &&
      (sameMessageId(header(message, 'Message-ID'), rfcMessageId) ||
        sameMessageId(header(message, 'X-Google-Original-Message-ID'), rfcMessageId));
    const receipt = (message: GmailMessage): SendReceipt => ({
      providerMessageId: message.id,
      providerThreadId: message.threadId,
      rfcMessageId: header(message, 'Message-ID'),
      sentAt: message.internalDate ? new Date(Number(message.internalDate)) : new Date(),
    });
    const bare = rfcMessageId.replace(/^<|>$/g, '');
    const byId = await clients.read.getOrThrow<GmailListMessagesResponse>('messages', {
      q: `rfc822msgid:${bare}`,
      labelIds: ['SENT'],
      maxResults: 10,
    });
    for (const ref of byId.messages ?? []) {
      const message = await metadata(ref.id);
      if (matches(message)) return receipt(message);
    }
    // Gmail may have replaced the Message-ID (keeping ours as X-Google-Original-Message-ID), and
    // its search index lags: check the newest Sent messages directly.
    const recent = await clients.read.getOrThrow<GmailListMessagesResponse>('messages', {
      labelIds: ['SENT'],
      maxResults: FIND_SENT_SCAN,
    });
    for (const ref of recent.messages ?? []) {
      const message = await metadata(ref.id);
      if (matches(message)) return receipt(message);
    }
    return null;
  }

  async function findSent(query: {
    rfcMessageId: string;
    draft?: ProviderDraftRef;
  }): Promise<'not_sent' | SendReceipt | 'unknown'> {
    const ref = gmailRef(query.draft);
    if (ref) {
      // drafts.send deletes the draft as it sends: while the draft exists, nothing was sent.
      const draft = await clients.read.get<GmailDraft>(
        `drafts/${encodeURIComponent(ref.draftId)}`,
        { format: 'minimal' },
        { allowNotFound: true },
      );
      if (draft) return 'not_sent';
    }
    return (await findInSent(query.rfcMessageId)) ?? 'unknown';
  }

  async function listIdentities(): Promise<ProviderIdentity[]> {
    const response = await clients.read.getOrThrow<{ sendAs?: GmailSendAs[] }>('settings/sendAs');
    return (response.sendAs ?? [])
      .filter((entry) => entry.isPrimary === true || entry.verificationStatus === 'accepted')
      .map((entry) => ({
        address: entry.sendAsEmail,
        displayName: entry.displayName ? entry.displayName : null,
        replyTo: entry.replyToAddress ? entry.replyToAddress : null,
        isPrimary: entry.isPrimary === true,
        isDefault: entry.isDefault === true,
        verified: true,
        ...(entry.signature ? { signatureHtml: entry.signature } : {}),
      }));
  }

  return { saveDraft, getDraft, deleteDraft, listDrafts, send, findSent, listIdentities };
}
