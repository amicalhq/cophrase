// SPDX-License-Identifier: AGPL-3.0-only

// Graph drafts, sending and identities (JSON requests; Graph builds the MIME itself).
//
// - Drafts: replies and forwards start with `createReply`/`createReplyAll`/`createForward` on
//   the parent (this keeps the conversation), new mail with `POST /messages` (carrying our
//   Message-ID); then `PATCH` sets subject, body and recipients. A reply or forward whose parent
//   is not in this mailbox (sent from another account) has no parent to call `createReply` on,
//   and Graph's JSON cannot set In-Reply-To or References (`internetMessageHeaders` takes only
//   `x-` headers): it is created from MIME instead (`POST /messages`, base64 `text/plain`), which
//   keeps both headers and our Message-ID, then patched like a reply. Attachments are
//   reconciled with the draft's: ones that no longer match are deleted (including what
//   `createForward` copied), missing ones added, under 3 MB as
//   `fileAttachment` (JSON requests stay under 4 MB), up to 150 MB through an upload session.
//   The draft's `internetMessageId` and final `changeKey` are read back afterwards.
// - Upload sessions: the upload URL is pre-authenticated, so chunks go without an Authorization
//   header, only over https to an allowlisted Microsoft host, in order, each under 4 MB. The URL
//   is never logged and lives only for the session.
// - Sending: `POST /messages/{id}/send` through a client with no retry inside the call (a lost
//   response may mean Graph sent it; `findSent` decides). The immutable ID survives the move to
//   Sent Items, so it is the receipt's message ID.
// - `findSent`: `isDraft = false` → sent (same ID); `true` → not sent; 404 → Sent Items by
//   `internetMessageId` with bounded retries (the Sent copy can lag), else `unknown`, never
//   "sent".
// - Identities: the primary address only.
import { createHash } from 'node:crypto';
import type { Address } from '@cophrase/contracts';
import {
  ProviderError,
  SendRefusedError,
  type OutgoingAttachment,
  type OutgoingMessage,
  type ProviderDraftRef,
  type ProviderDraftState,
  type ProviderIdentity,
  type SendReceipt,
} from '../adapter.ts';
import { DraftConflictError } from '../draft-conflict.ts';
import { buildMime, collect, validateHeaders, validateOutgoing } from '../mime-build.ts';
import {
  GRAPH_MAX_ATTACHMENT_BYTES,
  GRAPH_SMALL_ATTACHMENT_LIMIT,
  GRAPH_UPLOAD_CHUNK_BYTES,
} from '../scopes.ts';
import { GraphHttpError, type GraphClient } from './client.ts';

/**
 * Hosts an upload session URL may point at (the host itself or a subdomain): the global cloud
 * and the national clouds (US Government, China).
 */
export const GRAPH_UPLOAD_HOST_SUFFIXES = [
  'graph.microsoft.com',
  'outlook.com',
  'office.com',
  'office365.com',
  'graph.microsoft.us',
  'dod-graph.microsoft.us',
  'office365.us',
  'microsoftgraph.chinacloudapi.cn',
  'partner.outlook.cn',
] as const;

/** Whether an upload session URL is https on an allowlisted Microsoft host. */
export function isAllowedUploadUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  return GRAPH_UPLOAD_HOST_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`),
  );
}

const DRAFT_SELECT = 'id,changeKey,internetMessageId,conversationId,isDraft,lastModifiedDateTime';
const SENT_SELECT =
  'id,changeKey,internetMessageId,conversationId,isDraft,parentFolderId,sentDateTime';
const ATTACHMENT_SELECT =
  'id,name,contentType,size,isInline,microsoft.graph.fileAttachment/contentId';

interface GraphDraft {
  id: string;
  changeKey?: string;
  internetMessageId?: string | null;
  conversationId?: string;
  isDraft?: boolean;
  parentFolderId?: string;
  sentDateTime?: string;
  lastModifiedDateTime?: string;
}

interface GraphAttachmentMeta {
  id: string;
  name?: string | null;
  contentType?: string | null;
  size?: number;
  isInline?: boolean;
  contentId?: string | null;
}

export interface GraphComposeOptions {
  /** Reads and repeatable writes (PATCH, attachment changes, DELETE): retries throttling. */
  client: GraphClient;
  /** Requests that must not repeat (draft creation, send): no retry inside the call. */
  once: GraphClient;
  /** For upload-session chunks, which carry no Authorization header. */
  fetch: typeof globalThis.fetch;
  signal?: AbortSignal;
  sleep: (ms: number) => Promise<void>;
  /** Sent Items searches `findSent` makes after a 404, and the wait between them. */
  findSentAttempts?: number;
  findSentDelayMs?: number;
}

function messagePath(id: string): string {
  return `/me/messages/${encodeURIComponent(id)}`;
}

function recipients(list: Address[]) {
  return list.map((address) => ({
    emailAddress: { address: address.email, ...(address.name ? { name: address.name } : {}) },
  }));
}

/** Subject, body and recipients as Graph's message resource has them. */
function draftFields(message: OutgoingMessage) {
  return {
    subject: message.subject,
    body: { contentType: 'HTML', content: message.html },
    toRecipients: recipients(message.to),
    ccRecipients: recipients(message.cc),
    bccRecipients: recipients(message.bcc),
    replyTo: recipients(message.replyTo),
  };
}

function microsoftRef(ref: ProviderDraftRef): Extract<ProviderDraftRef, { provider: 'microsoft' }> {
  if (ref.provider !== 'microsoft') {
    throw new ProviderError('invalid_request', 'Not a Graph draft reference');
  }
  return ref;
}

function receiptOf(message: GraphDraft): SendReceipt {
  return {
    providerMessageId: message.id,
    providerThreadId: message.conversationId ?? message.id,
    rfcMessageId: message.internetMessageId ?? null,
    sentAt: message.sentDateTime ? new Date(message.sentDateTime) : new Date(),
  };
}

/**
 * A reply or forward with no parent in this mailbox (its thread lives in another account) that
 * still names what it answers: only its In-Reply-To and References can thread it.
 */
function threadsByHeaders(message: OutgoingMessage): boolean {
  return (
    message.kind !== 'new' &&
    !message.parent &&
    (message.inReplyTo !== null || message.references.length > 0)
  );
}

/** OData string literal: single quotes doubled. */
function odataString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * Identity of an attachment for reconciling: name, type, inline flag and Content-ID (plus the
 * content digest, see `uploadedDigests`). Graph's `size` is the stored size (part headers and
 * encoding included), never our byte count, so size only has to be plausible (`plausibleSize`).
 */
function attachmentKey(a: {
  name: string;
  contentType: string;
  isInline: boolean;
  contentId: string | null;
}): string {
  return JSON.stringify([a.name, a.contentType.toLowerCase(), a.isInline, a.contentId ?? '']);
}

/** Whether Graph's stored size can belong to `bytes` bytes (overhead up to 40% or 16 KiB). */
function plausibleSize(stored: number | undefined, bytes: number): boolean {
  if (stored === undefined) return true;
  return Math.abs(stored - bytes) <= Math.max(16 * 1024, bytes * 0.4);
}

/** A draft changed at the provider since the reference the caller holds (Graph 412). */
export { DraftConflictError };

/** Upload-session chunks are abandoned after this long, so a stalled upload cannot hang a push. */
const UPLOAD_TIMEOUT_MS = 5 * 60_000;

/** Graph's refusals of a send or an attachment, as permanent refusals; others stay as they are. */
function refusal(error: unknown, operation: 'draft' | 'send'): unknown {
  if (!(error instanceof GraphHttpError)) return error;
  const code = (error.graphCode ?? '').toLowerCase();
  if (error.status === 413 || code.includes('sizeexceeded') || code.includes('toolarge')) {
    return new SendRefusedError('too_large', `Graph ${operation}: message too large`);
  }
  if (operation === 'draft') return error;
  if (code === 'errorsendasdenied') {
    return new SendRefusedError('identity_refused', 'Graph send: send-as refused');
  }
  if (error.status === 403) {
    return new SendRefusedError(
      'send_not_allowed',
      `Graph send: 403 ${error.graphCode ?? ''}`.trim(),
    );
  }
  if (code.startsWith('errorinvalidrecipients') || code === 'errorinvalidrecipient') {
    return new SendRefusedError('invalid_recipient', 'Graph send: invalid recipient');
  }
  if (code === 'errorsubmissionquotaexceeded') {
    return new SendRefusedError('sending_limit', 'Graph send: sending limit');
  }
  return error;
}

export function createGraphCompose(options: GraphComposeOptions) {
  const { client, once } = options;
  const attempts = Math.max(1, options.findSentAttempts ?? 3);
  const delayMs = options.findSentDelayMs ?? 2_000;

  const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

  async function readDraft(id: string, select = DRAFT_SELECT): Promise<GraphDraft | null> {
    try {
      return await client.json<GraphDraft>(`${messagePath(id)}?$select=${select}`);
    } catch (error) {
      if (error instanceof ProviderError && error.code === 'not_found') return null;
      throw error;
    }
  }

  /**
   * SHA-256 of the bytes this adapter uploaded, by Graph attachment ID. Only an attachment found
   * here with the same digest is kept on a save; anything else (another client's, one from
   * `createForward`, one uploaded before a restart) is replaced.
   */
  const uploadedDigests = new Map<string, string>();

  async function digestOf(attachment: OutgoingAttachment): Promise<string> {
    const hash = createHash('sha256');
    for await (const chunk of attachment.open()) hash.update(chunk);
    return hash.digest('hex');
  }

  /** Bytes of an attachment, checked against its declared size. */
  async function bytesOf(attachment: OutgoingAttachment): Promise<Buffer> {
    const bytes = await collect(attachment.open());
    if (bytes.byteLength !== attachment.size) {
      throw new ProviderError('invalid_request', 'Attachment size does not match its bytes');
    }
    return bytes;
  }

  /** Uploads one attachment through an upload session, in ordered ranges under 4 MB. */
  async function uploadLarge(id: string, attachment: OutgoingAttachment): Promise<void> {
    const session = await client.request(`${messagePath(id)}/attachments/createUploadSession`, {
      method: 'POST',
      body: JSON.stringify({
        AttachmentItem: {
          attachmentType: 'file',
          name: attachment.filename,
          size: attachment.size,
          contentType: attachment.mimeType,
          isInline: attachment.inline,
          ...(attachment.contentId !== null ? { contentId: attachment.contentId } : {}),
        },
      }),
    });
    let uploadUrl: string | null = (await json<{ uploadUrl?: string }>(session)).uploadUrl ?? null;
    if (!uploadUrl || !isAllowedUploadUrl(uploadUrl)) {
      throw new ProviderError('provider', 'Graph upload session URL refused');
    }
    const total = attachment.size;
    let offset = 0;
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    const put = async (chunk: Buffer, last: boolean) => {
      let response: Response;
      const timeout = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
      try {
        // Pre-authenticated URL: no Authorization header, and no redirects to elsewhere.
        response = await options.fetch(uploadUrl!, {
          method: 'PUT',
          headers: {
            'content-range': `bytes ${offset}-${offset + chunk.byteLength - 1}/${total}`,
            'content-type': 'application/octet-stream',
          },
          // A view, not a copy (Node's Buffer pool is a plain ArrayBuffer).
          body: new Uint8Array(chunk.buffer as ArrayBuffer, chunk.byteOffset, chunk.byteLength),
          redirect: 'error',
          signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
        });
      } catch (error) {
        if (options.signal?.aborted) throw error;
        throw new ProviderError('network', 'Graph attachment upload failed to complete');
      }
      const expected = last ? [200, 201] : [200, 202];
      if (!expected.includes(response.status)) {
        await response.body?.cancel();
        if (response.status === 413) {
          throw new SendRefusedError('too_large', 'Graph attachment upload: too large');
        }
        throw new ProviderError(
          response.status === 429 || response.status === 503 ? 'rate_limited' : 'provider',
          `Graph attachment upload failed (${response.status})`,
        );
      }
      await response.body?.cancel();
      offset += chunk.byteLength;
    };
    try {
      for await (const piece of attachment.open()) {
        let rest = Buffer.from(piece);
        while (rest.byteLength > 0) {
          const take = Math.min(GRAPH_UPLOAD_CHUNK_BYTES - pendingBytes, rest.byteLength);
          pending.push(rest.subarray(0, take));
          pendingBytes += take;
          rest = rest.subarray(take);
          if (pendingBytes === GRAPH_UPLOAD_CHUNK_BYTES) {
            const chunk = Buffer.concat(pending);
            pending = [];
            pendingBytes = 0;
            if (offset + chunk.byteLength > total) {
              throw new ProviderError(
                'invalid_request',
                'Attachment size does not match its bytes',
              );
            }
            await put(chunk, offset + chunk.byteLength === total);
          }
        }
      }
      if (pendingBytes > 0) {
        const chunk = Buffer.concat(pending);
        if (offset + chunk.byteLength !== total) {
          throw new ProviderError('invalid_request', 'Attachment size does not match its bytes');
        }
        await put(chunk, true);
      }
      if (offset !== total) {
        throw new ProviderError('invalid_request', 'Attachment size does not match its bytes');
      }
    } finally {
      // The URL is a credential for this one upload: drop it.
      uploadUrl = null;
    }
  }

  /** The draft's attachments, through every page. */
  async function listAttachments(id: string): Promise<GraphAttachmentMeta[]> {
    const attachments: GraphAttachmentMeta[] = [];
    let next: string | undefined = `${messagePath(id)}/attachments?$select=${ATTACHMENT_SELECT}`;
    while (next) {
      const page: { value: GraphAttachmentMeta[]; '@odata.nextLink'?: string } =
        await client.json(next);
      attachments.push(...page.value);
      next = page['@odata.nextLink'];
    }
    return attachments;
  }

  /** Makes the draft's attachments exactly `wanted`, keeping matching ones as they are. */
  async function syncAttachments(id: string, wanted: OutgoingAttachment[]): Promise<void> {
    for (const attachment of wanted) {
      if (attachment.size > GRAPH_MAX_ATTACHMENT_BYTES) {
        throw new SendRefusedError('too_large', 'Graph attachment over 150 MB');
      }
    }
    const existing = await listAttachments(id);
    const keyOf = (a: OutgoingAttachment) =>
      attachmentKey({
        name: a.filename,
        contentType: a.mimeType,
        isInline: a.inline,
        contentId: a.contentId,
      });
    const keyOfExisting = (candidate: GraphAttachmentMeta) =>
      attachmentKey({
        name: candidate.name ?? '',
        contentType: candidate.contentType ?? '',
        isInline: candidate.isInline === true,
        contentId: candidate.contentId ? candidate.contentId.replace(/^<|>$/g, '') : null,
      });
    // Each wanted attachment claims at most one existing one, and only one this adapter uploaded
    // with the same identity and the same bytes (SHA-256): a same-named file whose content
    // changed is never kept. Existing ones nobody claims are deleted, wanted ones without a
    // match added.
    const missing: Array<{ attachment: OutgoingAttachment; digest: string }> = [];
    const unclaimed = [...existing];
    for (const attachment of wanted) {
      const key = keyOf(attachment);
      const digest = await digestOf(attachment);
      const index = unclaimed.findIndex(
        (candidate) =>
          keyOfExisting(candidate) === key &&
          uploadedDigests.get(candidate.id) === digest &&
          plausibleSize(candidate.size, attachment.size),
      );
      if (index >= 0) unclaimed.splice(index, 1);
      else missing.push({ attachment, digest });
    }
    for (const attachment of unclaimed) {
      await client.request(`${messagePath(id)}/attachments/${encodeURIComponent(attachment.id)}`, {
        method: 'DELETE',
      });
      uploadedDigests.delete(attachment.id);
    }
    if (missing.length === 0) return;
    for (const { attachment } of missing) {
      if (attachment.size < GRAPH_SMALL_ATTACHMENT_LIMIT) {
        const bytes = await bytesOf(attachment);
        await client.request(`${messagePath(id)}/attachments`, {
          method: 'POST',
          body: JSON.stringify({
            '@odata.type': '#microsoft.graph.fileAttachment',
            name: attachment.filename,
            contentType: attachment.mimeType,
            contentBytes: bytes.toString('base64'),
            isInline: attachment.inline,
            ...(attachment.contentId !== null ? { contentId: attachment.contentId } : {}),
          }),
        });
      } else {
        await uploadLarge(id, attachment);
      }
    }
    // Remember what was just uploaded under its new attachment ID (an upload session does not
    // return one), so the next save can keep it.
    const known = new Set(existing.map((a) => a.id));
    const added = (await listAttachments(id)).filter((a) => !known.has(a.id));
    for (const { attachment, digest } of missing) {
      const index = added.findIndex((a) => keyOfExisting(a) === keyOf(attachment));
      if (index < 0) continue;
      uploadedDigests.set(added[index]!.id, digest);
      added.splice(index, 1);
    }
  }

  /**
   * Creates the draft: the reply family on the parent, from MIME when the parent is elsewhere,
   * or a new message with our Message-ID. `patch`: the content still has to be set.
   */
  async function create(message: OutgoingMessage): Promise<{ id: string; patch: boolean }> {
    if (message.kind !== 'new' && message.parent) {
      const action =
        message.kind === 'reply'
          ? 'createReply'
          : message.kind === 'reply_all'
            ? 'createReplyAll'
            : 'createForward';
      const created = await json<GraphDraft>(
        await once.request(`${messagePath(message.parent.providerMessageId)}/${action}`, {
          method: 'POST',
          body: '{}',
        }),
      );
      return { id: created.id, patch: true };
    }
    if (threadsByHeaders(message)) {
      // Headers, recipients and body only: attachments follow through `syncAttachments`, so the
      // request stays small and they are reconciled like any other draft's.
      const mime = await collect(
        buildMime(
          {
            rfcMessageId: message.rfcMessageId,
            from: message.from,
            replyTo: message.replyTo,
            to: message.to,
            cc: message.cc,
            bcc: message.bcc,
            subject: message.subject,
            html: message.html,
            text: message.text,
            inReplyTo: message.inReplyTo,
            references: message.references,
            attachments: [],
          },
          { keepBcc: true },
        ),
      );
      const created = await json<GraphDraft>(
        await once.request('/me/messages', {
          method: 'POST',
          body: mime.toString('base64'),
          contentType: 'text/plain',
        }),
      );
      return { id: created.id, patch: true };
    }
    const created = await json<GraphDraft>(
      await once.request('/me/messages', {
        method: 'POST',
        body: JSON.stringify({ ...draftFields(message), internetMessageId: message.rfcMessageId }),
      }),
    );
    return { id: created.id, patch: false };
  }

  async function saveDraft(
    message: OutgoingMessage,
    previous?: ProviderDraftRef,
  ): Promise<{ ref: ProviderDraftRef; version: string; rfcMessageId?: string }> {
    validateHeaders(message);
    let id: string;
    let created = false;
    try {
      if (previous) {
        const ref = microsoftRef(previous);
        id = ref.id;
        // A draft deleted elsewhere is a 404 (`not_found`), never recreated here; one edited
        // elsewhere since `ref` fails the changeKey precondition (`DraftConflictError`).
        await client.request(messagePath(id), {
          method: 'PATCH',
          body: JSON.stringify(draftFields(message)),
          headers: { 'If-Match': `W/"${ref.changeKey}"` },
        });
      } else {
        const made = await create(message);
        id = made.id;
        created = true;
        if (made.patch) {
          await client.request(messagePath(id), {
            method: 'PATCH',
            body: JSON.stringify(draftFields(message)),
          });
        }
      }
      await syncAttachments(id, message.attachments);
    } catch (error) {
      // A draft this call created but could not finish is removed, so no half-made copy stays.
      if (created) {
        await client.request(messagePath(id!), { method: 'DELETE' }).catch(() => {});
      }
      if (error instanceof GraphHttpError && error.status === 412) throw new DraftConflictError();
      throw refusal(error, 'draft');
    }
    // Read back after every change: the Message-ID Graph keeps and the final changeKey.
    const state = await readDraft(id);
    if (!state?.changeKey) throw new ProviderError('not_found', 'Graph draft vanished after save');
    return draftState({ ...state, changeKey: state.changeKey });
  }

  function draftState(state: GraphDraft & { changeKey: string }) {
    return {
      ref: { provider: 'microsoft' as const, id: state.id, changeKey: state.changeKey },
      version: state.changeKey,
      // The Message-ID Graph keeps (it may assign its own instead of ours).
      ...(state.internetMessageId ? { rfcMessageId: state.internetMessageId } : {}),
      // When this version was made: tells our own lost update from an edit elsewhere.
      ...(state.lastModifiedDateTime ? { modifiedAt: state.lastModifiedDateTime } : {}),
    };
  }

  async function getDraft(previous: ProviderDraftRef): Promise<ProviderDraftState | null> {
    const ref = microsoftRef(previous);
    const state = await readDraft(ref.id);
    // A sent message is no longer a draft.
    if (!state || state.isDraft === false || !state.changeKey) return null;
    return draftState({ ...state, changeKey: state.changeKey });
  }

  async function deleteDraft(previous: ProviderDraftRef): Promise<void> {
    const ref = microsoftRef(previous);
    const state = await readDraft(ref.id, 'id,isDraft');
    // Gone already, or sent (the same ID is now the Sent Items copy): nothing to delete.
    if (!state || state.isDraft === false) return;
    try {
      await client.request(messagePath(ref.id), { method: 'DELETE' });
    } catch (error) {
      if (!(error instanceof ProviderError && error.code === 'not_found')) throw error;
    }
  }

  async function listDrafts(pageToken?: string) {
    const page = await client.json<{
      value: GraphDraft[];
      '@odata.nextLink'?: string;
    }>(pageToken ?? `/me/mailFolders/drafts/messages?$select=id,changeKey,isDraft&$top=100`);
    const drafts: Array<{ ref: ProviderDraftRef; messageId: string }> = [];
    for (const item of page.value) {
      if (item.isDraft === false || !item.changeKey) continue;
      drafts.push({
        ref: { provider: 'microsoft', id: item.id, changeKey: item.changeKey },
        messageId: item.id,
      });
    }
    return { drafts, nextPageToken: page['@odata.nextLink'] ?? null };
  }

  async function send(
    message: OutgoingMessage,
    sendOptions: { draft?: ProviderDraftRef; upToDate?: boolean } = {},
  ): Promise<SendReceipt> {
    validateOutgoing(message);
    // Graph builds the message itself and has no iMIP part: sending would drop the calendar
    // reply silently. An Outlook RSVP goes through the linked event instead. Nothing is sent.
    if (message.icalEvent) {
      throw new SendRefusedError(
        'send_not_allowed',
        'Graph cannot send an iMIP calendar part; answer through the linked event',
      );
    }
    if (!sendOptions.draft) {
      throw new ProviderError('invalid_request', 'Graph sends a saved draft');
    }
    let ref = microsoftRef(sendOptions.draft);
    if (!sendOptions.upToDate) ref = microsoftRef((await saveDraft(message, ref)).ref);
    const state = await readDraft(ref.id, SENT_SELECT);
    if (!state) throw new ProviderError('not_found', 'Graph draft not found');
    // Already sent by an earlier attempt whose response was lost: never send it twice.
    if (state.isDraft === false) return receiptOf(state);
    // "Up to date" means the draft holds the version the caller saved: edited elsewhere since
    // (another changeKey), it would send someone else's text. Nothing is sent.
    if (sendOptions.upToDate && state.changeKey && state.changeKey !== ref.changeKey) {
      throw new DraftConflictError('The provider draft changed since it was saved');
    }
    try {
      const response = await once.request(`${messagePath(ref.id)}/send`, { method: 'POST' });
      await response.body?.cancel();
    } catch (error) {
      // The send may have gone through anyway (a lost or failed response): look before failing.
      const after = await readDraft(ref.id, SENT_SELECT).catch(() => null);
      if (after?.isDraft === false) return receiptOf(after);
      throw refusal(error, 'send');
    }
    // The real send time and final state, when readable; the pre-send state otherwise.
    const sent = await readDraft(ref.id, SENT_SELECT).catch(() => null);
    return receiptOf(sent?.isDraft === false ? sent : state);
  }

  async function findInSent(rfcMessageId: string): Promise<SendReceipt | null> {
    const filter = encodeURIComponent(`internetMessageId eq ${odataString(rfcMessageId)}`);
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (attempt > 0) await options.sleep(delayMs);
      const page = await client.json<{ value: GraphDraft[] }>(
        `/me/mailFolders/sentitems/messages?$filter=${filter}&$select=${SENT_SELECT}&$top=5`,
      );
      const found = page.value.find(
        (item) =>
          item.isDraft !== true &&
          (item.internetMessageId ?? '').toLowerCase() === rfcMessageId.toLowerCase(),
      );
      if (found) return receiptOf(found);
    }
    return null;
  }

  async function findSent(query: {
    rfcMessageId: string;
    draft?: ProviderDraftRef;
  }): Promise<'not_sent' | SendReceipt | 'unknown'> {
    if (query.draft) {
      const state = await readDraft(microsoftRef(query.draft).id, SENT_SELECT);
      if (state) return state.isDraft === false ? receiptOf(state) : 'not_sent';
    }
    // The ID is gone (deleted, or not found under it): only the Sent copy can tell.
    return (await findInSent(query.rfcMessageId)) ?? 'unknown';
  }

  async function listIdentities(): Promise<ProviderIdentity[]> {
    const me = await client.json<{
      mail?: string | null;
      userPrincipalName?: string | null;
      displayName?: string | null;
    }>('/me?$select=mail,userPrincipalName,displayName');
    const address = me.mail ?? me.userPrincipalName;
    if (!address) return [];
    return [
      {
        address,
        displayName: me.displayName ?? null,
        replyTo: null,
        isPrimary: true,
        isDefault: true,
        verified: true,
      },
    ];
  }

  return { saveDraft, getDraft, deleteDraft, listDrafts, send, findSent, listIdentities };
}
