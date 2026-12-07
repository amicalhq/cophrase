// SPDX-License-Identifier: AGPL-3.0-only

// Gmail adapter over the REST API. Lists are mailbox-wide; the change cursor is the mailbox
// historyId. Writes are in `writes.ts`; label creation and renames (mirrored app labels) in
// `labels.ts`; drafts, sending and identities in `compose.ts`.
import type {
  AdapterContext,
  ListResult,
  ListWindow,
  MailAdapter,
  ProviderBody,
  ProviderChange,
  ProviderFolder,
  ProviderMessage,
  ProviderRefusal,
  SyncResult,
} from '../adapter.ts';
import { parseHeaderBlock, ProviderError } from '../adapter.ts';
import {
  MAX_ATTACHMENT_BYTES,
  hasAutoReplyScope,
  hasCalendarManageScope,
  hasContactWriteScope,
  hasContactsScope,
  hasDraftScope,
  hasSendScope,
  hasWriteScope,
  type GrantedScopes,
} from '../scopes.ts';
import { parseMime } from '../mime.ts';
import { DEFAULT_GMAIL_BASE_URL, DEFAULT_RETRY, GmailHttp, defaultSleep } from './http.ts';
import type { RetryPolicy } from './http.ts';
import {
  PART_REF_PREFIX,
  findPart,
  flagsFromLabels,
  mapLabels,
  placementsFromLabels,
  toProviderMessage,
} from './mapping.ts';
import { HISTORY_TYPES } from './types.ts';
import { RequestGate, type RequestGateOptions } from '../gate.ts';
import { createGmailWrites } from './writes.ts';
import { createGmailLabels } from './labels.ts';
import { createGmailAccountFeatures } from './account.ts';
import { createGmailCompose, gmailUploadBaseUrl } from './compose.ts';
import { DEFAULT_PEOPLE_BASE_URL, createGooglePhotos } from './photos.ts';
import type {
  GmailAttachmentResponse,
  GmailHistoryResponse,
  GmailLabel,
  GmailListMessagesResponse,
  GmailMessage,
  GmailProfile,
} from './types.ts';

export interface GmailAdapterOptions {
  /**
   * The grant's scope (as stored from the token response). `capabilities.write` is true only
   * when it includes `gmail.modify`; omitted means a read-only grant. Writes are not blocked
   * client-side either way: the provider refuses them without the scope.
   */
  scopes?: GrantedScopes;
  /** Ends with `/users/me/`. Defaults to the public Gmail API. */
  baseUrl?: string;
  /** The upload endpoint (drafts and sends); derived from `baseUrl` by default. */
  uploadBaseUrl?: string;
  /** Bytes per resumable upload chunk (a multiple of 256 KiB). Default 2 MiB. */
  resumableChunkBytes?: number;
  /** Parallel `messages.get` calls per `getMessages`. */
  concurrency?: number;
  /** `maxResults` for `history.list` pages. */
  historyPageSize?: number;
  retry?: Partial<RetryPolicy>;
  /**
   * Told about every throttled read (also ones retried inside the call), so the caller can slow
   * its pacing down. Writes surface throttling as errors instead.
   */
  onRateLimited?: (retryAfterMs: number | null) => void;
  /**
   * Awaited before every read request with the quota units it costs (see
   * GmailHttpOptions.beforeRequest).
   */
  beforeRequest?: (units: number) => Promise<void>;
  /** Told about every write, draft and send request with its quota units (see `onRequest`). */
  onRequest?: (units: number) => void;
  /** Told about every rate refusal on any request, with what Gmail said. */
  onRefusal?: (refusal: ProviderRefusal) => void;
  /**
   * Requests in flight for this mailbox, shared by reads and writes (Gmail limits concurrent
   * requests per user): see `RequestGate`. `false` turns the gate off; a gate instance is used
   * as given (tests that watch it; one adapter per instance).
   */
  gate?: RequestGateOptions | RequestGate | false;
  /** Longest one HTTP request may take before it is abandoned and retried. Default 60 s. */
  requestTimeoutMs?: number;
  /** Overrides for `applyChanges`/`getWriteState` (default: rate limits surface at once). */
  writeRetry?: Partial<RetryPolicy>;
  /** Injected for tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  /** The People API root (contact photos), ending in `/v1/`. Defaults to the public endpoint. */
  peopleBaseUrl?: string;
  /** People per contact photo page (1..1000, default 1000). */
  contactPageSize?: number;
  /** Directory pages per contact photo listing (default 20). */
  directoryMaxPages?: number;
  /** Extra hosts photo bytes may come from (tests); `*.googleusercontent.com` always may. */
  photoHosts?: readonly string[];
}

const MAX_PAGE = 500;
const MAX_EMPTY_HISTORY_PAGES = 20;

/**
 * `format=full` without part data: headers and attachment metadata only. Gmail partial-response
 * syntax cannot recurse, so it spells out a fixed nesting depth, deeper than real mail uses.
 */
function fullFieldsMask(depth: number): string {
  const part = (level: number): string =>
    `partId,mimeType,filename,headers,body/attachmentId,body/size${level > 0 ? `,parts(${part(level - 1)})` : ''}`;
  return `id,threadId,labelIds,snippet,historyId,internalDate,sizeEstimate,payload(${part(depth)})`;
}
const FULL_FIELDS = fullFieldsMask(8);

function epochSeconds(date: Date): number {
  return date.getTime() / 1000;
}

/** `after:`/`before:` with a one-second margin; results are filtered exactly afterwards. */
function windowQuery(window: ListWindow): string[] {
  const terms: string[] = [];
  if (window.since) terms.push(`after:${Math.floor(epochSeconds(window.since)) - 1}`);
  if (window.before) terms.push(`before:${Math.ceil(epochSeconds(window.before)) + 1}`);
  return terms;
}

function inWindow(message: ProviderMessage, window: ListWindow): boolean {
  const time = message.internalDate.getTime();
  if (window.since && time < window.since.getTime()) return false;
  if (window.before && time >= window.before.getTime()) return false;
  return true;
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export function createGmailAdapter(
  context: AdapterContext,
  options: GmailAdapterOptions = {},
): MailAdapter {
  if (context.credentials.kind !== 'oauth') {
    throw new ProviderError('auth_revoked', 'Gmail requires OAuth credentials');
  }
  const gate =
    options.gate === false
      ? undefined
      : options.gate instanceof RequestGate
        ? options.gate
        : new RequestGate(options.gate);
  const timeout =
    options.requestTimeoutMs !== undefined ? { requestTimeoutMs: options.requestTimeoutMs } : {};
  // Every client reports its requests' quota units and rate refusals (the caller's ledger).
  const ledger = {
    ...(options.onRequest ? { onRequest: options.onRequest } : {}),
    ...(options.onRefusal ? { onRefusal: options.onRefusal } : {}),
  };
  const http = new GmailHttp({
    ...timeout,
    baseUrl: options.baseUrl ?? DEFAULT_GMAIL_BASE_URL,
    credentials: context.credentials,
    fetch: context.fetch ?? globalThis.fetch.bind(globalThis),
    signal: context.signal,
    retry: { ...DEFAULT_RETRY, ...options.retry },
    sleep: options.sleep ?? defaultSleep,
    random: options.random ?? Math.random,
    ...(options.onRateLimited ? { onRateLimited: options.onRateLimited } : {}),
    ...(options.beforeRequest ? { beforeRequest: options.beforeRequest } : {}),
    ...ledger,
    ...(gate ? { gate, gateKind: 'read' as const } : {}),
  });
  // Writes surface throttling at once (the caller retries them in a second or two and slows
  // background sync); reads keep retrying with backoff inside the call.
  const writeHttp = new GmailHttp({
    ...timeout,
    baseUrl: options.baseUrl ?? DEFAULT_GMAIL_BASE_URL,
    credentials: context.credentials,
    fetch: context.fetch ?? globalThis.fetch.bind(globalThis),
    signal: context.signal,
    retry: { ...DEFAULT_RETRY, rateLimitAttempts: 1, ...options.retry, ...options.writeRetry },
    sleep: options.sleep ?? defaultSleep,
    random: options.random ?? Math.random,
    ...ledger,
    ...(gate ? { gate, gateKind: 'write' as const } : {}),
  });
  // Calls that must not repeat inside the call (drafts.create, upload chunks, sends): a lost
  // response may mean Gmail acted, so the caller decides (sends: `findSent`). Sends take the
  // gate's own send allowance.
  const once = (gateKind: 'write' | 'send') =>
    new GmailHttp({
      ...timeout,
      baseUrl: options.baseUrl ?? DEFAULT_GMAIL_BASE_URL,
      credentials: context.credentials as Extract<typeof context.credentials, { kind: 'oauth' }>,
      fetch: context.fetch ?? globalThis.fetch.bind(globalThis),
      signal: context.signal,
      retry: { ...DEFAULT_RETRY, maxAttempts: 1, rateLimitAttempts: 1 },
      sleep: options.sleep ?? defaultSleep,
      random: options.random ?? Math.random,
      ...ledger,
      ...(gate ? { gate, gateKind } : {}),
    });
  const compose = createGmailCompose(
    { read: http, write: writeHttp, once: once('write'), send: once('send') },
    {
      uploadBaseUrl:
        options.uploadBaseUrl ?? gmailUploadBaseUrl(options.baseUrl ?? DEFAULT_GMAIL_BASE_URL),
      ...(options.resumableChunkBytes !== undefined
        ? { resumableChunkBytes: options.resumableChunkBytes }
        : {}),
      sleep: (ms) => (options.sleep ?? defaultSleep)(ms, context.signal),
    },
  );
  // Contact photos: the People API has its own quota (not Gmail's units), and its throttles
  // surface at once so the caller backs the photo queue off instead of waiting inside a call.
  const peopleHttp = new GmailHttp({
    ...timeout,
    baseUrl: options.peopleBaseUrl ?? DEFAULT_PEOPLE_BASE_URL,
    credentials: context.credentials,
    fetch: context.fetch ?? globalThis.fetch.bind(globalThis),
    signal: context.signal,
    retry: { ...DEFAULT_RETRY, rateLimitAttempts: 1, ...options.retry },
    sleep: options.sleep ?? defaultSleep,
    random: options.random ?? Math.random,
    ...(options.onRefusal ? { onRefusal: options.onRefusal } : {}),
    ...(gate ? { gate, gateKind: 'read' as const } : {}),
  });
  const photos = createGooglePhotos({
    http: peopleHttp,
    fetch: context.fetch ?? globalThis.fetch.bind(globalThis),
    scopes: options.scopes,
    signal: context.signal,
    ...(options.contactPageSize !== undefined ? { pageSize: options.contactPageSize } : {}),
    ...(options.directoryMaxPages !== undefined
      ? { directoryMaxPages: options.directoryMaxPages }
      : {}),
    ...(options.photoHosts ? { photoHosts: options.photoHosts } : {}),
  });
  // Automatic replies (Gmail settings) and the user's own contacts (People API).
  const account = createGmailAccountFeatures({
    gmail: writeHttp,
    people: peopleHttp,
    sleep: (ms) => (options.sleep ?? defaultSleep)(ms),
  });
  const concurrency = Math.max(1, options.concurrency ?? 8);
  const historyPageSize = Math.min(MAX_PAGE, Math.max(1, options.historyPageSize ?? MAX_PAGE));
  /** Label IDs seen by the last `listFolders`; an unknown one in history means labels changed. */
  let knownLabels: Set<string> | null = null;

  const getMessages = async (ids: string[]): Promise<ProviderMessage[]> => {
    const unique = [...new Set(ids)];
    const fetched = await mapConcurrent(unique, concurrency, (id) =>
      http.get<GmailMessage>(
        `messages/${encodeURIComponent(id)}`,
        { format: 'full', fields: FULL_FIELDS },
        { allowNotFound: true },
      ),
    );
    const messages: ProviderMessage[] = [];
    for (const message of fetched) if (message) messages.push(await toProviderMessage(message));
    return messages;
  };

  const list = async (
    window: ListWindow,
    query: { q: string[]; labelIds?: string[]; includeSpamTrash: boolean },
  ): Promise<ListResult> => {
    const q = [...query.q, ...windowQuery(window)].join(' ').trim();
    const response = await http.getOrThrow<GmailListMessagesResponse>('messages', {
      maxResults: Math.min(MAX_PAGE, Math.max(1, window.limit)),
      pageToken: window.pageToken,
      q: q || undefined,
      labelIds: query.labelIds,
      includeSpamTrash: query.includeSpamTrash || undefined,
    });
    const messages = (await getMessages((response.messages ?? []).map((ref) => ref.id)))
      .filter((message) => inWindow(message, window))
      .sort(
        (a, b) =>
          b.internalDate.getTime() - a.internalDate.getTime() ||
          (a.providerMessageId < b.providerMessageId ? 1 : -1),
      );
    return { messages, nextPageToken: response.nextPageToken ?? null };
  };

  return {
    provider: 'gmail',
    ...createGmailWrites(writeHttp),
    ...createGmailLabels(writeHttp),
    ...compose,
    ...photos,
    ...account,
    capabilities: {
      multiLabel: true,
      categories: false,
      folders: false,
      serverSearch: true,
      write: hasWriteScope('gmail', options.scopes),
      send: hasSendScope('gmail', options.scopes),
      draftSync: hasDraftScope('gmail', options.scopes) ? 'provider' : 'local',
      maxAttachmentBytes: MAX_ATTACHMENT_BYTES,
      contacts: hasContactsScope('gmail', options.scopes),
      autoReplies: hasAutoReplyScope('gmail', options.scopes),
      contactsWrite: hasContactWriteScope('gmail', options.scopes),
      calendarManage: hasCalendarManageScope('gmail', options.scopes),
    },

    async getProfile() {
      const profile = await http.getOrThrow<GmailProfile>('profile');
      // Gmail's profile has no display name; that needs the People API or a sent message.
      return { address: profile.emailAddress, displayName: null };
    },

    async listFolders(): Promise<ProviderFolder[]> {
      const response = await http.getOrThrow<{ labels?: GmailLabel[] }>('labels');
      const labels = response.labels ?? [];
      knownLabels = new Set(labels.map((label) => label.id));
      // `counts` stay unset: labels.list omits them and labels.get is one request per label,
      // which for accounts with hundreds of labels costs more than the counts are worth per poll.
      return mapLabels(labels);
    },

    listMessages(window, folderProviderId) {
      // Mailbox-wide listing covers spam and trash too: they are views like any other.
      return list(window, {
        q: [],
        ...(folderProviderId ? { labelIds: [folderProviderId] } : {}),
        includeSpamTrash: !folderProviderId,
      });
    },

    getMessages,

    async getBody(providerMessageId): Promise<ProviderBody> {
      const message = await http.getOrThrow<GmailMessage>(
        `messages/${encodeURIComponent(providerMessageId)}`,
        { format: 'raw' },
      );
      const parsed = await parseMime(Buffer.from(message.raw ?? '', 'base64url'));
      return parsed.body;
    },

    async getHeaders(providerMessageId) {
      // The raw source: header values there are never shortened.
      const message = await http.get<GmailMessage>(
        `messages/${encodeURIComponent(providerMessageId)}`,
        { format: 'raw' },
        { allowNotFound: true },
      );
      if (!message) return null;
      return parseHeaderBlock(Buffer.from(message.raw ?? '', 'base64url'));
    },

    async getAttachment(providerMessageId, attachment) {
      const id = encodeURIComponent(providerMessageId);
      if (attachment.providerRef.startsWith(PART_REF_PREFIX)) {
        const partId = attachment.providerRef.slice(PART_REF_PREFIX.length);
        const message = await http.getOrThrow<GmailMessage>(`messages/${id}`, { format: 'full' });
        const part = message.payload ? findPart(message.payload, partId) : null;
        if (!part) throw new ProviderError('not_found', 'Gmail attachment part not found');
        if (part.body?.attachmentId) {
          return this.getAttachment(providerMessageId, {
            ...attachment,
            providerRef: part.body.attachmentId,
          });
        }
        return new Uint8Array(Buffer.from(part.body?.data ?? '', 'base64url'));
      }
      const response = await http.getOrThrow<GmailAttachmentResponse>(
        `messages/${id}/attachments/${encodeURIComponent(attachment.providerRef)}`,
      );
      return new Uint8Array(Buffer.from(response.data, 'base64url'));
    },

    async getStartCursor() {
      const profile = await http.getOrThrow<GmailProfile>('profile');
      return profile.historyId;
    },

    async sync(cursor): Promise<SyncResult> {
      if (!/^\d+$/.test(cursor)) return { status: 'expired' };
      const query = {
        startHistoryId: cursor,
        historyTypes: HISTORY_TYPES,
        maxResults: historyPageSize,
      };
      let response = await http.get<GmailHistoryResponse>('history', query, {
        allowNotFound: true,
      });
      if (!response) return { status: 'expired' };
      // A page can be empty yet have a successor (the type filter applies after paging). Its
      // records cannot be resumed by historyId, so follow the page token within this call
      // rather than jump to the mailbox's latest historyId and skip the pages after it.
      for (let empty = 0; !response.history?.length && response.nextPageToken; empty += 1) {
        if (empty >= MAX_EMPTY_HISTORY_PAGES) {
          throw new ProviderError('provider', 'Gmail history: too many empty pages');
        }
        response = await http.get<GmailHistoryResponse>(
          'history',
          { ...query, pageToken: response.nextPageToken },
          { allowNotFound: true },
        );
        if (!response) return { status: 'expired' };
      }
      const records = response.history ?? [];

      // Net effect per message across this page, in record order.
      const added = new Set<string>();
      const relabeled = new Set<string>();
      const deleted = new Set<string>();
      const order: string[] = [];
      const touch = (id: string) => {
        if (!added.has(id) && !relabeled.has(id) && !deleted.has(id)) order.push(id);
      };
      let foldersChanged = false;
      for (const record of records) {
        for (const { message } of record.messagesAdded ?? []) {
          touch(message.id);
          deleted.delete(message.id);
          added.add(message.id);
        }
        for (const entry of [...(record.labelsAdded ?? []), ...(record.labelsRemoved ?? [])]) {
          touch(entry.message.id);
          if (!deleted.has(entry.message.id)) relabeled.add(entry.message.id);
          if (knownLabels && entry.labelIds.some((id) => !knownLabels?.has(id))) {
            foldersChanged = true;
          }
        }
        for (const { message } of record.messagesDeleted ?? []) {
          touch(message.id);
          added.delete(message.id);
          relabeled.delete(message.id);
          deleted.add(message.id);
        }
      }

      const upserts = new Map(
        (await getMessages(order.filter((id) => added.has(id)))).map((message) => [
          message.providerMessageId,
          message,
        ]),
      );
      const updateIds = order.filter((id) => relabeled.has(id) && !added.has(id));
      const current = new Map<string, GmailMessage | null>(
        (
          await mapConcurrent(updateIds, concurrency, (id) =>
            http.get<GmailMessage>(
              `messages/${encodeURIComponent(id)}`,
              { format: 'minimal' },
              { allowNotFound: true },
            ),
          )
        ).map((message, i) => [updateIds[i] as string, message]),
      );

      const changes: ProviderChange[] = foldersChanged ? [{ type: 'folders_changed' }] : [];
      for (const id of order) {
        if (deleted.has(id)) {
          changes.push({ type: 'delete', providerMessageId: id });
        } else if (added.has(id)) {
          const message = upserts.get(id);
          // Gone between the history record and the fetch: a later page reports the delete.
          changes.push(
            message ? { type: 'upsert', message } : { type: 'delete', providerMessageId: id },
          );
        } else {
          const message = current.get(id);
          if (!message) {
            changes.push({ type: 'delete', providerMessageId: id });
            continue;
          }
          const { unread, starred } = flagsFromLabels(message.labelIds);
          changes.push({
            type: 'update',
            providerMessageId: id,
            unread,
            starred,
            placements: placementsFromLabels(message.labelIds),
          });
        }
      }

      // Paging restarts from the last record seen rather than carrying a page token, so a cursor
      // persisted mid-sequence stays a plain historyId. Changes are idempotent if one repeats.
      const last = records.at(-1);
      if (response.nextPageToken && last) {
        return { status: 'ok', changes, cursor: last.id, hasMore: true };
      }
      return { status: 'ok', changes, cursor: response.historyId, hasMore: false };
    },

    search(query, window) {
      return list(window, { q: [query], includeSpamTrash: false });
    },

    close() {
      return Promise.resolve();
    },
  };
}
