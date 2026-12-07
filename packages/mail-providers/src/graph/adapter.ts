// SPDX-License-Identifier: AGPL-3.0-only

// Microsoft Graph (Outlook) adapter. Every request asks for immutable IDs, so a message keeps
// its ID when it moves between folders; sync is a per-folder message delta. Writes are in
// `writes.ts`; drafts, sending and identities in `compose.ts`.
import type { Address, MailboxCapabilities, SystemLabel } from '@cophrase/contracts';
import {
  ProviderError,
  type AdapterContext,
  type ListResult,
  type ListWindow,
  type MailAdapter,
  type ProviderAttachment,
  type ProviderBody,
  type ProviderChange,
  type ProviderFolder,
  type ProviderMessage,
  type SyncResult,
} from '../adapter.ts';
import { captureHeaders, parseHeaderBlock } from '../adapter.ts';
import {
  MAX_ATTACHMENT_BYTES,
  hasAutoReplyScope,
  hasCalendarManageScope,
  hasContactWriteScope,
  hasContactsScope,
  hasSendScope,
  hasWriteScope,
  type GrantedScopes,
} from '../scopes.ts';
import { parseMime } from '../mime.ts';
import { graphMeetingMethod } from '../invite-capture.ts';
import type { RequestGate } from '../gate.ts';
import { GRAPH_BASE_URL, GraphClient, GraphHttpError } from './client.ts';
import { createGraphWrites } from './writes.ts';
import { createGraphCompose } from './compose.ts';
import { createGraphPhotos } from './photos.ts';
import { createGraphAccountFeatures } from './account.ts';

export interface GraphAdapterOptions {
  /**
   * The grant's scope (as stored from the token response). `capabilities.write` is true only
   * when it includes `Mail.ReadWrite`; omitted means a read-only grant.
   */
  scopes?: GrantedScopes;
  /** Graph root including the version segment. Defaults to the public v1.0 endpoint. */
  baseUrl?: string;
  /** Messages per delta page (`Prefer: odata.maxpagesize`). */
  deltaPageSize?: number;
  maxRetries?: number;
  maxRetryWaitMs?: number;
  /** Injected for tests so backoff does not wait in real time. */
  sleep?: (ms: number) => Promise<void>;
  /** Sent Items searches `findSent` makes after a 404 (default 3, 2 s apart). */
  findSentAttempts?: number;
  /**
   * The mailbox's request gate, shared with its Graph calendar adapter (four requests in flight
   * per app and mailbox, `GRAPH_GATE_OPTIONS`). None by default: requests are not capped.
   */
  gate?: RequestGate;
  /** Contacts and users per contact photo page (default 100). */
  contactPageSize?: number;
  /** Users scanned per directory listing (default 5000). */
  directoryMaxUsers?: number;
  /** Clock for the weekly directory refresh (tests). */
  now?: () => number;
}

/** Capabilities of a read-only grant; `write` follows the grant's scope. */
export const GRAPH_CAPABILITIES: MailboxCapabilities = {
  multiLabel: false,
  categories: true,
  folders: true,
  serverSearch: true,
  write: false,
};

/** Graph well-known folder names that map onto system labels. */
const WELL_KNOWN: Array<[string, SystemLabel]> = [
  ['inbox', 'inbox'],
  ['sentitems', 'sent'],
  ['drafts', 'draft'],
  ['deleteditems', 'trash'],
  ['junkemail', 'spam'],
  ['archive', 'archive'],
];

const MESSAGE_FIELDS = [
  'id',
  'conversationId',
  'internetMessageId',
  'internetMessageHeaders',
  'subject',
  'bodyPreview',
  'from',
  'toRecipients',
  'ccRecipients',
  'bccRecipients',
  'replyTo',
  'receivedDateTime',
  'isRead',
  'isDraft',
  'flag',
  'parentFolderId',
  'hasAttachments',
  'changeKey',
  // Meeting requests, cancellations and responses are `eventMessage`s; the cast selects the
  // derived property (absent on plain messages).
  'microsoft.graph.eventMessage/meetingMessageType',
].join(',');

/**
 * A per-item answer that retrying will not change, such as an access refusal on a protected
 * item. A gone message (404), an expired token (401) and throttling are handled apart.
 */
function refusedForGood(status: number): boolean {
  return status >= 400 && status < 500 && ![401, 404, 408, 429].includes(status);
}

/** What a delta round tracks; full metadata is fetched for changed items afterwards. */
const DELTA_FIELDS = 'id,isRead,flag,parentFolderId,receivedDateTime,changeKey';
/** `contentId` is a `fileAttachment` property, selected through the type cast. */
export const ATTACHMENT_FIELDS =
  'id,name,contentType,size,isInline,microsoft.graph.fileAttachment/contentId';
const FOLDER_FIELDS = 'id,displayName,parentFolderId,childFolderCount';
const FOLDER_CONCURRENCY = 4;

interface GraphRecipient {
  emailAddress?: { name?: string; address?: string };
}

export interface GraphMessage {
  id: string;
  conversationId?: string;
  internetMessageId?: string | null;
  internetMessageHeaders?: Array<{ name: string; value: string }>;
  subject?: string | null;
  bodyPreview?: string;
  from?: GraphRecipient | null;
  toRecipients?: GraphRecipient[];
  ccRecipients?: GraphRecipient[];
  bccRecipients?: GraphRecipient[];
  replyTo?: GraphRecipient[];
  receivedDateTime?: string;
  isRead?: boolean;
  isDraft?: boolean;
  flag?: { flagStatus?: string };
  parentFolderId?: string;
  /** False when the only attachments are inline; those show only in the body. */
  hasAttachments?: boolean;
  changeKey?: string;
  /** `eventMessage` only. */
  meetingMessageType?: string;
  '@removed'?: { reason?: string };
}

interface GraphAttachment {
  id: string;
  name?: string | null;
  contentType?: string | null;
  size?: number;
  isInline?: boolean;
  contentId?: string | null;
}

interface GraphFolder {
  id: string;
  displayName: string;
  parentFolderId?: string;
  childFolderCount?: number;
}

interface GraphPage<T> {
  value: T[];
  '@odata.nextLink'?: string;
  '@odata.deltaLink'?: string;
}

function address(recipient: GraphRecipient | null | undefined): Address | null {
  const email = recipient?.emailAddress?.address;
  if (!email) return null;
  const name = recipient.emailAddress?.name;
  return { email, ...(name && name !== email ? { name } : {}) };
}

function addressList(list: GraphRecipient[] | undefined): Address[] {
  return (list ?? []).map(address).filter((a): a is Address => a !== null);
}

function header(message: GraphMessage, name: string): string | undefined {
  const lower = name.toLowerCase();
  return message.internetMessageHeaders?.find((h) => h.name.toLowerCase() === lower)?.value;
}

function angleIds(value: string | undefined): string[] {
  return value ? (value.match(/<[^<>]+>/g) ?? []) : [];
}

function inWindow(message: GraphMessage, window: ListWindow): boolean {
  const at = new Date(message.receivedDateTime ?? 0).getTime();
  if (window.since && at < window.since.getTime()) return false;
  if (window.before && at >= window.before.getTime()) return false;
  return true;
}

function odataDate(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function kqlDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function query(params: Record<string, string | undefined>): string {
  const parts = Object.entries(params)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`);
  return parts.length > 0 ? `?${parts.join('&')}` : '';
}

function folderPath(id: string): string {
  return `/me/mailFolders/${encodeURIComponent(id)}`;
}

function messagePath(id: string): string {
  return `/me/messages/${encodeURIComponent(id)}`;
}

function toProviderAttachment(attachment: GraphAttachment): ProviderAttachment {
  return {
    providerRef: attachment.id,
    filename: attachment.name ?? 'attachment',
    mimeType: attachment.contentType ?? 'application/octet-stream',
    size: attachment.size ?? 0,
    contentId: attachment.contentId ? attachment.contentId.replace(/^<|>$/g, '') : null,
    inline: attachment.isInline === true,
  };
}

export function toProviderMessage(
  message: GraphMessage,
  attachments: GraphAttachment[],
  coverage?: ProviderMessage['attachmentCoverage'],
): ProviderMessage {
  const references = angleIds(header(message, 'References'));
  return {
    providerMessageId: message.id,
    // Graph always returns a conversationId; fall back to the message itself defensively.
    providerThreadId: message.conversationId ?? message.id,
    rfcMessageId: message.internetMessageId ?? null,
    inReplyTo: angleIds(header(message, 'In-Reply-To'))[0] ?? null,
    references,
    from: address(message.from),
    to: addressList(message.toRecipients),
    cc: addressList(message.ccRecipients),
    bcc: addressList(message.bccRecipients),
    replyTo: addressList(message.replyTo),
    subject: message.subject ?? '',
    snippet: message.bodyPreview ?? '',
    internalDate: new Date(message.receivedDateTime ?? 0),
    unread: message.isRead === false,
    starred: message.flag?.flagStatus === 'flagged',
    draft: message.isDraft === true,
    placements: message.parentFolderId ? [{ folderProviderId: message.parentFolderId }] : [],
    attachments: attachments.map(toProviderAttachment),
    ...(coverage ? { attachmentCoverage: coverage } : {}),
    // Graph v1.0 has no first-class size property (it needs a MAPI extended property).
    sizeEstimate: null,
    providerVersion: message.changeKey ?? null,
    ...(message.internetMessageHeaders
      ? { capturedHeaders: captureHeaders(message.internetMessageHeaders) }
      : {}),
    ...captureEventMessage(message),
  };
}

/**
 * Invitations on Graph are `eventMessage`s (no `text/calendar` part is exposed): the method
 * comes from `meetingMessageType` and the calendar module reads the event through the calendar
 * adapter (`eventForMessage`). Every message is fetched with that field selected, so a plain
 * message is known to carry none.
 */
export function captureEventMessage(
  message: Pick<GraphMessage, 'meetingMessageType'>,
): Pick<ProviderMessage, 'calendarMethod' | 'calendarPart'> {
  const method = graphMeetingMethod(message.meetingMessageType);
  if (!method || !message.meetingMessageType) return { calendarMethod: null, calendarPart: null };
  return {
    calendarMethod: method,
    calendarPart: {
      kind: 'graph_event_message',
      meetingMessageType: message.meetingMessageType.slice(0, 64),
    },
  };
}

export function createGraphAdapter(
  context: AdapterContext,
  options: GraphAdapterOptions = {},
): MailAdapter {
  const credentials = context.credentials;
  if (credentials.kind !== 'oauth') {
    throw new ProviderError('provider', 'The Graph adapter needs OAuth credentials');
  }
  const client = new GraphClient({
    getAccessToken: credentials.getAccessToken,
    fetch: context.fetch ?? globalThis.fetch,
    baseUrl: options.baseUrl ?? GRAPH_BASE_URL,
    ...(context.signal ? { signal: context.signal } : {}),
    maxRetries: options.maxRetries ?? 4,
    maxRetryWaitMs: options.maxRetryWaitMs ?? 60_000,
    sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    ...(options.gate ? { gate: options.gate } : {}),
  });
  const fetch = context.fetch ?? globalThis.fetch;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  // Contact photos: throttles surface at once (`rate_limited` with Retry-After) so the caller
  // backs the photo queue off instead of waiting inside a call.
  const photos = createGraphPhotos({
    client: new GraphClient({
      getAccessToken: credentials.getAccessToken,
      fetch,
      baseUrl: options.baseUrl ?? GRAPH_BASE_URL,
      ...(context.signal ? { signal: context.signal } : {}),
      maxRetries: 0,
      maxRetryWaitMs: 0,
      sleep,
      ...(options.gate ? { gate: options.gate } : {}),
    }),
    scopes: options.scopes,
    ...(options.contactPageSize !== undefined ? { pageSize: options.contactPageSize } : {}),
    ...(options.directoryMaxUsers !== undefined
      ? { directoryMaxUsers: options.directoryMaxUsers }
      : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  // Automatic replies and the user's own contacts. Creates never repeat inside the call.
  const account = createGraphAccountFeatures({
    client,
    once: new GraphClient({
      getAccessToken: credentials.getAccessToken,
      fetch,
      baseUrl: options.baseUrl ?? GRAPH_BASE_URL,
      ...(context.signal ? { signal: context.signal } : {}),
      maxRetries: 0,
      maxRetryWaitMs: 0,
      sleep,
      ...(options.gate ? { gate: options.gate } : {}),
    }),
  });
  const compose = createGraphCompose({
    client,
    // Creation and send must not repeat inside the call: a lost response may mean Graph acted.
    once: new GraphClient({
      getAccessToken: credentials.getAccessToken,
      fetch,
      baseUrl: options.baseUrl ?? GRAPH_BASE_URL,
      ...(context.signal ? { signal: context.signal } : {}),
      maxRetries: 0,
      maxRetryWaitMs: 0,
      sleep,
      ...(options.gate ? { gate: options.gate } : {}),
    }),
    fetch,
    ...(context.signal ? { signal: context.signal } : {}),
    sleep,
    ...(options.findSentAttempts !== undefined
      ? { findSentAttempts: options.findSentAttempts }
      : {}),
  });
  const deltaPrefer = [`odata.maxpagesize=${options.deltaPageSize ?? 100}`];

  function requireFolder(folderProviderId: string | undefined): string {
    if (!folderProviderId) {
      throw new ProviderError('provider', 'Graph lists and syncs one folder at a time');
    }
    return folderProviderId;
  }

  /** The pages after `first`. */
  async function allAttachments(first: GraphPage<GraphAttachment>): Promise<GraphAttachment[]> {
    const attachments = [...first.value];
    let next = first['@odata.nextLink'];
    while (next) {
      const page: GraphPage<GraphAttachment> = await client.json(next);
      attachments.push(...page.value);
      next = page['@odata.nextLink'];
    }
    return attachments;
  }

  /**
   * Attachment metadata, batched, for the messages with files. Listings do not fetch bodies, so
   * inline-only messages stay unlisted here (`attachmentCoverage: 'files'`) and the engine finds
   * their parts when a body is fetched. A list refused for good must not hold up the page, so
   * its message comes without one (`unread`); anything transient fails the call, and a message
   * deleted meanwhile is skipped, as in `getMessages`.
   */
  async function withAttachments(messages: GraphMessage[]): Promise<ProviderMessage[]> {
    const needing = messages.filter((m) => m.hasAttachments === true);
    const lists = await client.batchGet<GraphPage<GraphAttachment>>(
      needing.map(
        (m) => `${messagePath(m.id)}/attachments${query({ $select: ATTACHMENT_FIELDS })}`,
      ),
    );
    const listed = new Map<string, GraphAttachment[]>();
    const unread = new Set<string>();
    const gone = new Set<string>();
    for (const [i, message] of needing.entries()) {
      const status = lists[i]?.status ?? 0;
      const page = lists[i]?.body;
      if (status === 404) gone.add(message.id);
      else if (refusedForGood(status)) unread.add(message.id);
      else if (page?.value) listed.set(message.id, await allAttachments(page));
      else {
        throw new GraphHttpError(
          status === 401 ? 'auth_expired' : 'provider',
          status,
          lists[i]?.code ?? null,
        );
      }
    }
    return messages
      .filter((m) => !gone.has(m.id))
      .map((m) => {
        const attachments = listed.get(m.id);
        if (attachments) return toProviderMessage(m, attachments);
        return toProviderMessage(m, [], unread.has(m.id) ? 'unread' : 'files');
      });
  }

  async function getMessages(ids: string[]): Promise<ProviderMessage[]> {
    const results = await client.batchGet<GraphMessage>(
      ids.map((id) => `${messagePath(id)}${query({ $select: MESSAGE_FIELDS })}`),
    );
    const found = results.flatMap((result) => {
      if (result.body) return [result.body];
      if (result.status === 404) return [];
      throw new GraphHttpError('provider', result.status, result.code);
    });
    return withAttachments(found);
  }

  async function wellKnownIds(): Promise<Map<string, SystemLabel | 'root'>> {
    const names = [...WELL_KNOWN.map(([name]) => name), 'msgfolderroot'];
    const results = await client.batchGet<GraphFolder>(
      names.map((name) => `${folderPath(name)}${query({ $select: 'id' })}`),
    );
    const ids = new Map<string, SystemLabel | 'root'>();
    names.forEach((name, i) => {
      const result = results[i];
      const id = result?.body?.id;
      // A mailbox without a given well-known folder (e.g. no archive yet) returns 404.
      if (!id) {
        if (result && result.status !== 404) {
          throw new GraphHttpError('provider', result.status, result.code);
        }
        return;
      }
      ids.set(id, name === 'msgfolderroot' ? 'root' : WELL_KNOWN.find(([n]) => n === name)![1]);
    });
    return ids;
  }

  async function listFolderPages(path: string): Promise<GraphFolder[]> {
    const folders: GraphFolder[] = [];
    let next: string | undefined = `${path}${query({ $select: FOLDER_FIELDS, $top: '100' })}`;
    while (next) {
      const page: GraphPage<GraphFolder> = await client.json<GraphPage<GraphFolder>>(next);
      folders.push(...page.value);
      next = page['@odata.nextLink'];
    }
    return folders;
  }

  /**
   * `$search` answers with REST ids whatever `Prefer` asks for, while everything else stores
   * immutable ids: untranslated, a found message would be stored a second time beside its copy.
   * An id Graph can't translate keeps its value.
   */
  async function withImmutableIds(messages: GraphMessage[]): Promise<GraphMessage[]> {
    if (messages.length === 0) return messages;
    const response = await client.request('/me/translateExchangeIds', {
      method: 'POST',
      body: JSON.stringify({
        inputIds: messages.map((message) => message.id),
        sourceIdType: 'restId',
        targetIdType: 'restImmutableEntryId',
      }),
    });
    const { value } = (await response.json()) as {
      value: Array<{ sourceId?: string; targetId?: string }>;
    };
    const ids = new Map(value.map((item) => [item.sourceId, item.targetId]));
    return messages.map((message) => ({ ...message, id: ids.get(message.id) ?? message.id }));
  }

  async function listPage(
    path: string,
    window: ListWindow,
    params: Record<string, string | undefined>,
    filter: (message: GraphMessage) => boolean = () => true,
    identify: (messages: GraphMessage[]) => Promise<GraphMessage[]> = (messages) =>
      Promise.resolve(messages),
  ): Promise<ListResult> {
    const url = window.pageToken ?? `${path}${query(params)}`;
    const page = await client.json<GraphPage<GraphMessage>>(url);
    return {
      messages: await withAttachments(await identify(page.value.filter(filter))),
      nextPageToken: page['@odata.nextLink'] ?? null,
    };
  }

  return {
    provider: 'microsoft',
    ...createGraphWrites(client),
    ...compose,
    ...photos,
    ...account,
    capabilities: {
      ...GRAPH_CAPABILITIES,
      contacts: hasContactsScope('microsoft', options.scopes),
      autoReplies: hasAutoReplyScope('microsoft', options.scopes),
      contactsWrite: hasContactWriteScope('microsoft', options.scopes),
      calendarManage: hasCalendarManageScope('microsoft', options.scopes),
      write: hasWriteScope('microsoft', options.scopes),
      send: hasSendScope('microsoft', options.scopes),
      // Drafts need Mail.ReadWrite, as writes do.
      draftSync: hasWriteScope('microsoft', options.scopes) ? 'provider' : 'local',
      maxAttachmentBytes: MAX_ATTACHMENT_BYTES,
    },

    async getProfile() {
      const me = await client.json<{
        id?: string | null;
        mail?: string | null;
        userPrincipalName?: string | null;
        displayName?: string | null;
      }>(`/me${query({ $select: 'id,mail,userPrincipalName,displayName' })}`);
      const address = me.mail ?? me.userPrincipalName;
      if (!address) throw new ProviderError('provider', 'Graph profile has no address');
      return {
        address,
        displayName: me.displayName ?? null,
        ...(me.id ? { accountId: me.id } : {}),
      };
    },

    async listFolders() {
      const [special, top] = await Promise.all([
        wellKnownIds(),
        listFolderPages('/me/mailFolders'),
      ]);
      const all: GraphFolder[] = [];
      // Breadth-first over childFolders, skipping leaves to save requests.
      let level = top;
      while (level.length > 0) {
        all.push(...level);
        const parents = level.filter((f) => (f.childFolderCount ?? 0) > 0);
        // A few at a time: a wide folder tree must not become a burst that Graph throttles.
        const children: GraphFolder[] = [];
        for (let i = 0; i < parents.length; i += FOLDER_CONCURRENCY) {
          const batch = parents.slice(i, i + FOLDER_CONCURRENCY);
          const pages = await Promise.all(
            batch.map((f) => listFolderPages(`${folderPath(f.id)}/childFolders`)),
          );
          children.push(...pages.flat());
        }
        level = children;
      }
      return all.map((folder): ProviderFolder => {
        const kind = special.get(folder.id);
        const systemId = kind && kind !== 'root' ? kind : null;
        const parent = folder.parentFolderId ?? null;
        return {
          providerId: folder.id,
          name: folder.displayName,
          parentProviderId: parent && special.get(parent) !== 'root' ? parent : null,
          type: systemId ? 'system' : 'user',
          systemId,
          isFolder: true,
        };
      });
    },

    listMessages(window, folderProviderId) {
      const folder = requireFolder(folderProviderId);
      const filters = [
        window.since ? `receivedDateTime ge ${odataDate(window.since)}` : undefined,
        // Rounded up to the next second (odataDate drops milliseconds); filtered exactly below.
        window.before
          ? `receivedDateTime lt ${odataDate(new Date(Math.ceil(window.before.getTime() / 1000) * 1000))}`
          : undefined,
      ].filter((f): f is string => f !== undefined);
      return listPage(
        `${folderPath(folder)}/messages`,
        window,
        {
          $select: MESSAGE_FIELDS,
          // Graph requires $orderby properties to lead the $filter; both use receivedDateTime.
          ...(filters.length > 0 ? { $filter: filters.join(' and ') } : {}),
          $orderby: 'receivedDateTime desc',
          $top: String(Math.min(Math.max(window.limit, 1), 1000)),
        },
        (message) => inWindow(message, window),
      );
    },

    getMessages,

    async listAttachments(providerMessageId) {
      try {
        const first = await client.json<GraphPage<GraphAttachment>>(
          `${messagePath(providerMessageId)}/attachments${query({ $select: ATTACHMENT_FIELDS })}`,
        );
        return (await allAttachments(first)).map(toProviderAttachment);
      } catch (error) {
        if (error instanceof ProviderError && error.code === 'not_found') return null;
        if (error instanceof GraphHttpError && refusedForGood(error.status)) return null;
        throw error;
      }
    },

    async getBody(providerMessageId): Promise<ProviderBody> {
      const raw = await client.bytes(`${messagePath(providerMessageId)}/$value`);
      return (await parseMime(raw)).body;
    },

    async getHeaders(providerMessageId) {
      // The MIME source: header values exactly as received, in order.
      try {
        return parseHeaderBlock(await client.bytes(`${messagePath(providerMessageId)}/$value`));
      } catch (error) {
        if (error instanceof ProviderError && error.code === 'not_found') return null;
        throw error;
      }
    },

    getAttachment(providerMessageId, attachment: ProviderAttachment) {
      return client.bytes(
        `${messagePath(providerMessageId)}/attachments/${encodeURIComponent(attachment.providerRef)}/$value`,
      );
    },

    async getStartCursor(folderProviderId) {
      // Message delta has no "latest" token, so run a full round with a minimal $select and
      // keep the final deltaLink. Cost: one request per `deltaPageSize` messages in the folder.
      const folder = requireFolder(folderProviderId);
      let next = `${folderPath(folder)}/messages/delta${query({ $select: DELTA_FIELDS })}`;
      for (;;) {
        const page = await client.json<GraphPage<GraphMessage>>(next, deltaPrefer);
        if (page['@odata.deltaLink']) return page['@odata.deltaLink'];
        if (!page['@odata.nextLink']) throw new ProviderError('provider', 'Delta without a link');
        next = page['@odata.nextLink'];
      }
    },

    async sync(cursor, folderProviderId): Promise<SyncResult> {
      const folder = requireFolder(folderProviderId);
      let page: GraphPage<GraphMessage>;
      try {
        page = await client.json<GraphPage<GraphMessage>>(cursor, deltaPrefer);
      } catch (error) {
        if (error instanceof ProviderError && error.code === 'cursor_expired') {
          return { status: 'expired', folderProviderId: folder };
        }
        throw error;
      }
      const changes: ProviderChange[] = [];
      const changed: string[] = [];
      for (const item of page.value) {
        if (item['@removed']) {
          // Moved out or deleted: only this folder's membership goes. An earlier entry for
          // the same message in this page is superseded.
          const index = changed.indexOf(item.id);
          if (index >= 0) changed.splice(index, 1);
          changes.push({ type: 'delete', providerMessageId: item.id, folderProviderId: folder });
        } else if (!changed.includes(item.id)) {
          changed.push(item.id);
        }
      }
      // Delta items carry only the tracked fields; fetch full metadata for upserts. A message
      // deleted since the page was built is skipped; its removal arrives in a later round.
      for (const message of await getMessages(changed)) {
        changes.push({ type: 'upsert', message });
      }
      const next = page['@odata.nextLink'] ?? page['@odata.deltaLink'];
      if (!next) throw new ProviderError('provider', 'Delta without a link');
      return {
        status: 'ok',
        changes,
        cursor: next,
        hasMore: page['@odata.nextLink'] !== undefined,
      };
    },

    search(text, window) {
      if (window.limit <= 0) return Promise.resolve({ messages: [], nextPageToken: null });
      // KQL passthrough; dates narrow the server search and are applied exactly afterwards.
      const clauses = [
        text.trim(),
        window.since ? `received>=${kqlDate(window.since)}` : '',
        window.before ? `received<=${kqlDate(window.before)}` : '',
      ].filter((c) => c.length > 0);
      const kql = clauses.join(' AND ').replaceAll('\\', '\\\\').replaceAll('"', '\\"');
      return listPage(
        '/me/messages',
        window,
        {
          $search: `"${kql}"`,
          $select: MESSAGE_FIELDS,
          $top: String(Math.min(window.limit, 1000)),
        },
        (message) => inWindow(message, window),
        withImmutableIds,
      );
    },

    close() {
      return Promise.resolve();
    },
  };
}
