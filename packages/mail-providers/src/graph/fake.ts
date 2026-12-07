// SPDX-License-Identifier: AGPL-3.0-only

// A stateful in-memory Microsoft Graph mail fake, served through an injected `fetch` (no port).
// It models what the adapter relies on: a folder tree with well-known folders, messages with
// immutable IDs that survive moves, per-folder message delta with nextLink/deltaLink rounds and
// `@removed` entries, MIME `$value`, attachments, JSON batching, `$search`, throttling (429 with
// Retry-After) and delta token expiry (410 syncStateNotFound).
//
// Writes: `PATCH /me/messages/{id}` (`isRead`, `flag.flagStatus`) and
// `POST /me/messages/{id}/move` (`destinationId`: a folder ID or well-known name; an unknown one
// is a 404 like a missing message). Every request must ask for immutable IDs except a move: a
// move without `Prefer: IdType="ImmutableId"` succeeds but gives the message a new ID, as Graph's
// default IDs do, so a client that forgets the header loses track of it. With
// `moveArrivalLag`, a moved message shows in the destination's delta only one round later than
// the source's `@removed`, as Graph's delta can.
//
// Compose: `POST /me/messages` (a draft in Drafts; a client-set `internetMessageId` is kept
// unless `honorClientMessageId` is off; a base64 MIME body sent as `text/plain` makes the draft
// from that MIME, keeping its Message-ID the same way and its In-Reply-To and References, in the
// conversation of the thread it names when this mailbox has one), `createReply`/`createReplyAll`/`createForward` (a draft
// in the parent's conversation with In-Reply-To and References set; a forward copies the
// parent's attachments), `PATCH` of a draft's subject, body and recipients, `DELETE`, attachments
// (`fileAttachment` POST, DELETE, `createUploadSession` with in-order `Content-Range` PUTs to a
// pre-authenticated URL on `outlook.office.com` that refuse an Authorization header and chunks
// over 4 MB), and `POST /messages/{id}/send` (403 without `Mail.Send`; `isDraft` flips at once,
// the move to Sent Items can lag by `sentCopyLag` requests and can give the copy a new ID).
// Every JSON request body over 4 MB is refused (413). Sent mail is recorded as delivered without
// a Bcc header (the envelope keeps the Bcc recipients); the Sent copy keeps `bccRecipients`.
// Contacts, directory users and profile photos are served by `contacts` (`fake-contacts.ts`).
import type { Address } from '@cophrase/contracts';
import { buildRawMessage, parseMime, rootThreadKey, type TestMessageInput } from '../mime.ts';
import type { ParsedMime } from '../mime.ts';
import { MICROSOFT_LOGIN_ORIGIN, OAuthFake } from '../oauth-fake.ts';
import type { OAuthFakeOptions } from '../oauth-fake.ts';
import { GraphSubscriptionsFake } from '../push/fakes.ts';
import { GraphContactsFake } from './fake-contacts.ts';

export const FAKE_GRAPH_BASE_URL = 'https://graph.fake.test/v1.0';
export const FAKE_GRAPH_TOKEN = 'fake-graph-access-token';

const TOKEN_PATH = new RegExp(
  `^${MICROSOFT_LOGIN_ORIGIN.replace(/\./g, '\\.')}/[A-Za-z0-9.-]+/oauth2/v2\\.0/token$`,
);

const SYSTEM_FOLDERS: Array<[wellKnownName: string, displayName: string]> = [
  ['inbox', 'Inbox'],
  ['sentitems', 'Sent Items'],
  ['drafts', 'Drafts'],
  ['deleteditems', 'Deleted Items'],
  ['junkemail', 'Junk Email'],
  ['archive', 'Archive'],
  ['outbox', 'Outbox'],
];

interface FakeFolder {
  id: string;
  displayName: string;
  parentFolderId: string;
  wellKnownName: string | null;
}

interface FakeAttachment {
  id: string;
  name: string;
  contentType: string;
  size: number;
  isInline: boolean;
  contentId: string | null;
  data: Uint8Array;
}

interface FakeMessage {
  id: string;
  folderId: string;
  raw: string;
  parsed: ParsedMime;
  headers: Array<{ name: string; value: string }>;
  receivedDateTime: Date;
  /** `lastModifiedDateTime`: the last change to an API-made draft (else the receive time). */
  modifiedAt?: Date;
  isRead: boolean;
  flagStatus: 'notFlagged' | 'flagged' | 'complete';
  isDraft: boolean;
  conversationId: string;
  /** Global change sequence of the last change to this message in its current folder. */
  version: number;
  /** Destination delta rounds that still hide this message after a move (`moveArrivalLag`). */
  hiddenRounds: number;
  attachments: FakeAttachment[];
  /** Messages made through the API (drafts): their editable fields; raw MIME is rendered. */
  draft?: DraftFields;
  /** Sent, not yet in Sent Items: requests left before the move (`sentCopyLag`). */
  pendingSentRequests?: number;
}

interface DraftFields {
  subject: string;
  html: string;
  from: Address;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  replyTo: Address[];
  internetMessageId: string;
  inReplyTo: string | null;
  references: string[];
}

interface UploadSession {
  token: string;
  messageId: string;
  name: string;
  size: number;
  contentType: string;
  isInline: boolean;
  contentId: string | null;
  chunks: Uint8Array[];
  offset: number;
}

/** What recipients received for one sent message. */
export interface GraphFakeDelivery {
  rfcMessageId: string;
  /** The threading headers recipients got. */
  inReplyTo: string | null;
  references: string[];
  to: string[];
  cc: string[];
  bccHeader: boolean;
  envelope: string[];
}

/** One request to an upload session URL, as the fake saw it. */
export interface GraphFakeUploadRequest {
  authorization: boolean;
  bytes: number;
  range: string | null;
  status: number;
}

/** Host of the fake's pre-authenticated upload session URLs (an allowlisted Microsoft host). */
export const FAKE_UPLOAD_HOST = 'outlook.office.com';
/** Largest JSON request body Graph accepts. */
export const FAKE_REQUEST_LIMIT = 4 * 1024 * 1024;
const MAX_UPLOAD_SESSION_BYTES = 150 * 1024 * 1024;

interface DeltaToken {
  /** Folder ID. */
  f: string;
  /** Changes after this version (0 = initial round, everything currently present). */
  s: number;
  /** Snapshot upper bound for this round. */
  u: number;
  /** Offset within the round (skip tokens only). */
  o: number;
  /** Expiry epoch. */
  e: number;
  /** `$select` carried by the token, as Graph encodes it. */
  sel: string | null;
}

export interface GraphFakeOptions {
  address?: string;
  displayName?: string;
  baseUrl?: string;
  accessToken?: string;
  /** Token endpoint (`login.microsoftonline.com/<tenant>/oauth2/v2.0/token`). Rotates by default. */
  oauth?: Omit<OAuthFakeOptions, 'onAccessToken'>;
  /**
   * Delta rounds of the destination folder that miss a moved message before it shows (the
   * source's `@removed` is immediate). Default 0.
   */
  moveArrivalLag?: number;
  /** Granted delegated scopes (short names); `Mail.Send` gates sending. Default includes it. */
  scopes?: string[];
  /** Clock for `lastModifiedDateTime` of draft changes (ms). Default `Date.now`. */
  now?: () => number;
  /** A personal Microsoft account: contacts only, no organization or directory. */
  personal?: boolean;
}

/** The provider's own view of a message, for tests. */
export interface GraphFakeSnapshot {
  id: string;
  folderId: string;
  isRead: boolean;
  flagStatus: 'notFlagged' | 'flagged' | 'complete';
}

export interface FakeRequestRecord {
  method: string;
  url: string;
  prefer: string | null;
  /** True for a sub-request dispatched from a JSON batch. */
  batched: boolean;
  /** Parsed JSON body of a PATCH or POST, if any. */
  body?: unknown;
  /** The parsed MIME of a `text/plain` (base64 MIME) POST, if any. */
  mime?: ParsedMime;
}

type Throttle = { remaining: number; retryAfterSeconds: number; scope: 'request' | 'batchItem' };

interface FakeResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
  /** Set for `$value` responses. */
  bytes?: Uint8Array;
}

function encodeToken(token: DeltaToken): string {
  return Buffer.from(JSON.stringify(token)).toString('base64url');
}

function decodeToken(value: string): DeltaToken | null {
  try {
    return JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as DeltaToken;
  } catch {
    return null;
  }
}

function graphError(status: number, code: string, message: string): FakeResponse {
  return { status, headers: {}, body: { error: { code, message } } };
}

function ok(body: unknown): FakeResponse {
  return { status: 200, headers: {}, body };
}

function recipient(address: { name?: string; email: string }) {
  return { emailAddress: { name: address.name ?? address.email, address: address.email } };
}

/** Graph recipients (`[{ emailAddress: { address, name } }]`) as addresses; null if malformed. */
function parseRecipients(value: unknown): Address[] | null {
  if (!Array.isArray(value)) return null;
  const out: Address[] = [];
  for (const entry of value) {
    const email = (entry as { emailAddress?: { address?: unknown; name?: unknown } } | null)
      ?.emailAddress;
    if (typeof email?.address !== 'string' || !/^[^\s@<>]+@[^\s@<>]+$/.test(email.address)) {
      return null;
    }
    out.push({
      email: email.address,
      ...(typeof email.name === 'string' && email.name ? { name: email.name } : {}),
    });
  }
  return out;
}

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function rawHeaders(raw: string): Array<{ name: string; value: string }> {
  const block = raw.split(/\r?\n\r?\n/, 1)[0] ?? '';
  const unfolded = block.replace(/\r?\n[ \t]+/g, ' ');
  return unfolded
    .split(/\r?\n/)
    .map((line) => {
      const colon = line.indexOf(':');
      return colon > 0
        ? { name: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() }
        : null;
    })
    .filter((h): h is { name: string; value: string } => h !== null);
}

function pick(object: Record<string, unknown>, select: string | null): Record<string, unknown> {
  if (!select) return object;
  // A type cast (`microsoft.graph.fileAttachment/contentId`) selects the derived property.
  const fields = new Set(['id', ...select.split(',').map((f) => f.trim().split('/').pop()!)]);
  return Object.fromEntries(Object.entries(object).filter(([key]) => fields.has(key)));
}

const DATE_CLAUSE = /^receivedDateTime (ge|gt|le|lt) (\S+)$/;

/** A REST id, as `$search` returns: the fake's own ids stand for immutable ones. */
const REST_ID_PREFIX = 'rest-id-';

export class GraphFake {
  readonly baseUrl: string;
  readonly address: string;
  readonly displayName: string;
  accessToken: string;
  /**
   * Microsoft's OAuth server: `fetch` routes the token endpoint here, and every access token it
   * issues becomes the one the API accepts.
   */
  readonly oauth: OAuthFake;
  /** Every request served, in order (sub-requests of a batch included). */
  readonly requests: FakeRequestRecord[] = [];
  /**
   * Change-notification subscriptions (`/subscriptions`, shared with the calendar fake when it
   * falls back here). Set `subscriptions.deliver` to receive the validation handshake and
   * notifications; `subscriptions.emit('me/messages')` announces a change.
   */
  readonly subscriptions: GraphSubscriptionsFake;
  /** Contacts, directory users and profile photos (contact photo index). */
  readonly contacts: GraphContactsFake;

  private folders = new Map<string, FakeFolder>();
  private messages = new Map<string, FakeMessage>();
  /** Per folder: message ID → version at which it left the folder. */
  private tombstones = new Map<string, Map<string, number>>();
  private conversations = new Map<string, string>();
  private version = 0;
  private epoch = 0;
  private counter = 0;
  private rootId = '';
  private throttles: Throttle[] = [];
  private readonly moveArrivalLag: number;
  private scopes: Set<string>;
  private sessions = new Map<string, UploadSession>();
  private deliveryLog: GraphFakeDelivery[] = [];
  private attachmentListFailure: { status: number; ids?: readonly string[] } | null = null;
  private maxMessageBytes = 150 * 1024 * 1024;
  private sentCopyLag = 0;
  private reissueSentIds = false;
  private honorClientMessageId = true;
  private stripBccOnDelivery = true;
  /** Bytes Graph's reported attachment `size` adds over the content (part headers, encoding). */
  private attachmentSizeOverhead = 0;
  /** Messages sent since the last reset. */
  sentCount = 0;
  /** Requests to upload session URLs since the last reset. */
  readonly uploadRequests: GraphFakeUploadRequest[] = [];
  private readonly now: () => number;
  #draftsCreated = 0;

  /** Drafts created through the API (`POST /messages`, `createReply` and friends) so far. */
  get draftsCreated(): number {
    return this.#draftsCreated;
  }

  constructor(options: GraphFakeOptions = {}) {
    this.baseUrl = (options.baseUrl ?? FAKE_GRAPH_BASE_URL).replace(/\/+$/, '');
    this.address = options.address ?? 'user@cophrase.test';
    this.displayName = options.displayName ?? 'Test User';
    this.accessToken = options.accessToken ?? FAKE_GRAPH_TOKEN;
    this.moveArrivalLag = Math.max(0, options.moveArrivalLag ?? 0);
    this.now = options.now ?? Date.now;
    this.scopes = new Set(
      (options.scopes ?? ['Mail.ReadWrite', 'Mail.Send', 'User.Read']).map((s) => s.toLowerCase()),
    );
    this.subscriptions = new GraphSubscriptionsFake({
      baseUrl: this.baseUrl,
      accessToken: () => this.accessToken,
      now: this.now,
    });
    this.contacts = new GraphContactsFake({
      baseUrl: this.baseUrl,
      personal: options.personal ?? false,
      domains: [this.address.split('@')[1]!.toLowerCase()],
    });
    this.oauth = new OAuthFake({
      prefix: 'graph',
      rotateRefreshTokens: true,
      ...options.oauth,
      onAccessToken: (token) => {
        this.accessToken = token;
      },
    });
    this.reset();
  }

  // ----- Scenario controls -------------------------------------------------------------------

  /** Empties the mailbox and recreates the well-known folders with fresh IDs. */
  reset(): void {
    this.folders.clear();
    this.messages.clear();
    this.tombstones.clear();
    this.conversations.clear();
    this.throttles = [];
    this.sessions.clear();
    this.deliveryLog = [];
    this.maxMessageBytes = 150 * 1024 * 1024;
    this.sentCopyLag = 0;
    this.reissueSentIds = false;
    this.honorClientMessageId = true;
    this.stripBccOnDelivery = true;
    this.attachmentSizeOverhead = 0;
    this.sentCount = 0;
    this.uploadRequests.length = 0;
    this.contacts.reset();
    this.autoReplies = { status: 'disabled', externalAudience: 'all' };
    this.mailboxSettingsRefused = false;
    this.epoch += 1;
    this.rootId = this.newId('F');
    for (const [wellKnownName, displayName] of SYSTEM_FOLDERS) {
      const id = this.newId('F');
      this.folders.set(id, { id, displayName, parentFolderId: this.rootId, wellKnownName });
    }
  }

  wellKnownId(name: string): string {
    if (name === 'msgfolderroot') return this.rootId;
    const folder = [...this.folders.values()].find((f) => f.wellKnownName === name);
    if (!folder) throw new Error(`No well-known folder ${name}`);
    return folder.id;
  }

  /** Creates a user folder at the top level, or under `parentId`. */
  createFolder(displayName: string, parentId?: string): string {
    const parentFolderId = parentId ?? this.rootId;
    if (parentFolderId !== this.rootId && !this.folders.has(parentFolderId)) {
      throw new Error('Unknown parent folder');
    }
    const id = this.newId('F');
    this.folders.set(id, { id, displayName, parentFolderId, wellKnownName: null });
    return id;
  }

  /** Delivers a message to a folder (the Inbox when omitted); returns its immutable ID. */
  async addMessage(
    input: TestMessageInput,
    folderId?: string,
    flags: { isRead?: boolean; flagged?: boolean; isDraft?: boolean } = {},
  ): Promise<string> {
    const target = folderId ?? this.wellKnownId('inbox');
    if (!this.folders.has(target)) throw new Error('Unknown folder');
    const raw = buildRawMessage(input);
    const parsed = await parseMime(raw);
    const id = this.newId('M');
    const threadKey = rootThreadKey(parsed) ?? id;
    let conversationId = this.conversations.get(threadKey);
    if (!conversationId) {
      conversationId = this.newId('C');
      this.conversations.set(threadKey, conversationId);
    }
    this.messages.set(id, {
      id,
      folderId: target,
      raw,
      parsed,
      headers: rawHeaders(raw),
      receivedDateTime: input.date,
      isRead: flags.isRead ?? false,
      flagStatus: flags.flagged ? 'flagged' : 'notFlagged',
      isDraft: flags.isDraft ?? false,
      conversationId,
      version: this.bump(),
      hiddenRounds: 0,
      attachments: parsed.attachments.map((attachment) => ({
        id: this.newId('A'),
        name: attachment.filename,
        contentType: attachment.mimeType,
        size: attachment.size,
        isInline: attachment.inline,
        contentId: attachment.contentId,
        data: attachment.data,
      })),
    });
    return id;
  }

  setFlags(id: string, flags: { unread?: boolean; starred?: boolean }): void {
    const message = this.mustGet(id);
    if (flags.unread !== undefined) message.isRead = !flags.unread;
    if (flags.starred !== undefined) message.flagStatus = flags.starred ? 'flagged' : 'notFlagged';
    message.version = this.bump();
  }

  /**
   * Moves a message; with immutable IDs the ID stays the same. With `immutableId: false` (a move
   * request without the immutable-ID preference) the message gets a new ID; returns the ID.
   */
  move(id: string, folderId: string, { immutableId = true } = {}): string {
    const message = this.mustGet(id);
    if (!this.folders.has(folderId)) throw new Error('Unknown folder');
    if (message.folderId === folderId) return id;
    this.tombstone(message.folderId, id);
    if (!immutableId) {
      this.messages.delete(id);
      message.id = this.newId('M');
      this.messages.set(message.id, message);
    }
    message.folderId = folderId;
    message.version = this.bump();
    message.hiddenRounds = this.moveArrivalLag;
    return message.id;
  }

  /** The message as the provider holds it, or null when it does not exist. */
  snapshot(id: string): GraphFakeSnapshot | null {
    const message = this.messages.get(id);
    return message
      ? {
          id: message.id,
          folderId: message.folderId,
          isRead: message.isRead,
          flagStatus: message.flagStatus,
        }
      : null;
  }

  /** Outlook "Delete": a move to Deleted Items. */
  softDelete(id: string): void {
    this.move(id, this.wellKnownId('deleteditems'));
  }

  /** Permanent delete (shift+delete, or emptying Deleted Items). */
  hardDelete(id: string): void {
    const message = this.mustGet(id);
    this.tombstone(message.folderId, id);
    this.messages.delete(id);
  }

  folderOf(id: string): string | null {
    return this.messages.get(id)?.folderId ?? null;
  }

  /** Invalidates every outstanding delta and skip token (the service answers 410). */
  expireDeltaTokens(): void {
    this.contacts.expireDeltaTokens();
    this.epoch += 1;
  }

  /**
   * The next `count` requests (or batch sub-requests) answer 429 with Retry-After.
   */
  throttle(count: number, retryAfterSeconds = 1, scope: Throttle['scope'] = 'request'): void {
    this.throttles.push({ remaining: count, retryAfterSeconds, scope });
  }

  // ----- Compose scenario controls -----------------------------------------------------------

  /** Granted scopes (short names, e.g. `Mail.ReadWrite`); without `Mail.Send` sends get 403. */
  setGrantedScopes(scopes: string[]): void {
    this.scopes = new Set(scopes.map((s) => s.toLowerCase()));
  }

  /** Largest message a send accepts (`ErrorMessageSizeExceeded` above). */
  setMaxMessageBytes(bytes: number): void {
    this.maxMessageBytes = bytes;
  }

  /** Requests after a send before the message moves to Sent Items (`isDraft` flips at once). */
  setSentCopyLag(requests: number): void {
    this.sentCopyLag = Math.max(0, requests);
  }

  /** The Sent Items copy gets a new ID (the old one answers 404), as a move without immutable IDs. */
  setReissueSentIds(on: boolean): void {
    this.reissueSentIds = on;
  }

  /** Off: recipients get the Bcc header too (a broken server; the Bcc checks must catch it). */
  setStripBccOnDelivery(on: boolean): void {
    this.stripBccOnDelivery = on;
  }

  /** Bytes the reported attachment `size` adds over the content, as Graph's stored size does. */
  setAttachmentSizeOverhead(bytes: number): void {
    this.attachmentSizeOverhead = bytes;
  }

  /** Whether a client-set `internetMessageId` on `POST /messages` is kept (default true). */
  setHonorClientMessageId(on: boolean): void {
    this.honorClientMessageId = on;
  }

  /** Drafts as Outlook shows them (Drafts folder, `isDraft`). */
  draftList(): Array<{
    id: string;
    subject: string;
    rfcMessageId: string | null;
    changeKey: string;
  }> {
    const drafts = this.wellKnownId('drafts');
    return [...this.messages.values()]
      .filter((m) => m.folderId === drafts && m.isDraft)
      .map((m) => ({
        id: m.id,
        subject: m.parsed.subject,
        rfcMessageId: m.parsed.rfcMessageId,
        changeKey: String(m.version),
      }));
  }

  /** Edits a draft as another client would: new content and a new changeKey. */
  editDraftElsewhere(id: string, change: { subject?: string; html?: string }): string {
    const message = this.mustGet(id);
    if (!message.draft) throw new Error('Not an API-made draft');
    message.draft = {
      ...message.draft,
      ...(change.subject !== undefined ? { subject: change.subject } : {}),
      ...(change.html !== undefined ? { html: change.html } : {}),
    };
    this.touchDraft(message);
    return String(message.version);
  }

  /** Deletes the draft carrying `rfcMessageId`, as another client would. */
  discardDraftByMessageId(rfcMessageId: string): boolean {
    const draft = this.draftList().find((d) => d.rfcMessageId === rfcMessageId);
    if (!draft) return false;
    this.hardDelete(draft.id);
    return true;
  }

  /** Sent Items copies of a message, with their Bcc addresses. */
  sentCopies(rfcMessageId: string): Array<{ providerMessageId: string; bcc: string[] }> {
    const sent = this.wellKnownId('sentitems');
    return [...this.messages.values()]
      .filter((m) => m.folderId === sent && m.parsed.rfcMessageId === rfcMessageId)
      .map((m) => ({ providerMessageId: m.id, bcc: m.parsed.bcc.map((a) => a.email) }));
  }

  /** What recipients received for a message, or null. */
  delivery(rfcMessageId: string): GraphFakeDelivery | null {
    return this.deliveryLog.find((d) => d.rfcMessageId === rfcMessageId) ?? null;
  }

  get deliveries(): readonly GraphFakeDelivery[] {
    return this.deliveryLog;
  }

  /** Listing attachments (of `ids`, or any message) answers `status`; null ends it. */
  failAttachmentLists(status: number | null, ids?: readonly string[]): void {
    this.attachmentListFailure = status === null ? null : { status, ...(ids ? { ids } : {}) };
  }

  /** The message's raw `isDraft`, folder and changeKey, for tests. */
  draftState(id: string): { isDraft: boolean; folderId: string; changeKey: string } | null {
    const message = this.messages.get(id);
    return message
      ? { isDraft: message.isDraft, folderId: message.folderId, changeKey: String(message.version) }
      : null;
  }

  // ----- HTTP surface ------------------------------------------------------------------------

  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : null;
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (TOKEN_PATH.test(url)) return this.oauth.handleToken(new Request(input, init));
    if (this.subscriptions.handles(url)) return this.subscriptions.handle(new Request(input, init));
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers ?? request?.headers);
    if (new URL(url).hostname === FAKE_UPLOAD_HOST) {
      const source = init?.body ?? (request ? await request.arrayBuffer() : null);
      const bytes = new Uint8Array(await new Response(source).arrayBuffer());
      return this.toResponse(this.uploadChunk(method, new URL(url), headers, bytes));
    }
    const body =
      typeof init?.body === 'string' ? init.body : request ? await request.text() : undefined;
    if (body !== undefined && Buffer.byteLength(body) > FAKE_REQUEST_LIMIT) {
      return this.toResponse(
        graphError(413, 'RequestBodyTooLarge', 'The request body exceeds the 4 MB limit.'),
      );
    }
    // Graph's MIME create: base64 MIME as `text/plain` (parsed here, as parsing is async).
    let mime: ParsedMime | null | undefined;
    if (
      method === 'POST' &&
      body !== undefined &&
      (headers.get('content-type') ?? '').toLowerCase().startsWith('text/plain')
    ) {
      mime = await parseMime(Buffer.from(body, 'base64').toString('utf8')).catch(() => null);
      if (!mime?.rfcMessageId && !mime?.subject) mime = null;
    }
    const response =
      mime === null
        ? graphError(400, 'ErrorMimeContentInvalid', 'The MIME content is not valid.')
        : this.handle(method, url, headers, body, false, mime);
    return this.toResponse(response);
  };

  private toResponse(response: FakeResponse): Response {
    if (response.body === null && !response.bytes) {
      return new Response(null, { status: response.status, headers: response.headers });
    }
    if (response.bytes) {
      const buffer = response.bytes.slice().buffer;
      return new Response(buffer, { status: response.status, headers: response.headers });
    }
    return new Response(JSON.stringify(response.body), {
      status: response.status,
      headers: { 'Content-Type': 'application/json', ...response.headers },
    });
  }

  private handle(
    method: string,
    rawUrl: string,
    headers: Headers,
    body: string | undefined,
    batched: boolean,
    mime?: ParsedMime,
  ): FakeResponse {
    const prefer = headers.get('prefer');
    let parsedBody: unknown;
    if (body !== undefined && body !== '' && !mime) {
      try {
        parsedBody = JSON.parse(body);
      } catch {
        return graphError(400, 'BadRequest', 'Invalid JSON body.');
      }
    }
    this.requests.push({
      method,
      url: rawUrl,
      prefer,
      batched,
      ...(parsedBody !== undefined ? { body: parsedBody } : {}),
      ...(mime ? { mime } : {}),
    });
    if (!batched) this.tick();
    const throttled = this.takeThrottle(batched ? 'batchItem' : 'request');
    if (throttled) {
      return {
        ...graphError(429, 'TooManyRequests', 'Application is over its MailboxConcurrency limit.'),
        headers: { 'Retry-After': String(throttled) },
      };
    }
    if (!batched && headers.get('authorization') !== `Bearer ${this.accessToken}`) {
      return graphError(401, 'InvalidAuthenticationToken', 'Access token has expired.');
    }
    const immutableId = prefer?.includes('IdType="ImmutableId"') ?? false;
    const url = new URL(rawUrl, `${this.baseUrl}/`);
    // A move is served either way (to show what forgetting the header costs); nothing else is.
    if (!immutableId && !(method === 'POST' && url.pathname.endsWith('/move'))) {
      return graphError(400, 'fakeImmutableIdRequired', 'The fake only serves immutable IDs.');
    }
    const basePath = new URL(this.baseUrl).pathname;
    if (url.origin !== new URL(this.baseUrl).origin || !url.pathname.startsWith(basePath)) {
      return graphError(404, 'fakeUnknownHost', 'Unknown host');
    }
    const segments = url.pathname
      .slice(basePath.length)
      .split('/')
      .filter((s) => s.length > 0)
      .map((s) => decodeURIComponent(s));
    if (method === 'POST' && segments.length === 1 && segments[0] === '$batch') {
      return this.batch(body, headers);
    }
    if (method === 'GET') {
      const contacts = this.contacts.route(segments, url, headers);
      if (contacts) return contacts;
    }
    if (segments[0] !== 'me') return graphError(400, 'BadRequest', 'Unsupported resource.');
    if (method === 'POST' && segments[1] === 'translateExchangeIds') {
      const { inputIds = [] } = parsedBody as { inputIds?: string[] };
      return ok({
        value: inputIds.map((sourceId) => ({
          sourceId,
          targetId: sourceId.replace(REST_ID_PREFIX, ''),
        })),
      });
    }
    if (segments[1] === 'mailboxSettings')
      return this.mailboxSettings(method, segments, parsedBody);
    if (method === 'PATCH' || method === 'POST') {
      const contact = this.contacts.write(method, segments, parsedBody);
      if (contact) return contact;
    }
    if (method === 'PATCH' || method === 'POST' || method === 'DELETE') {
      const composed = this.compose(method, segments.slice(1), parsedBody, headers, mime);
      if (composed) return composed;
      if (mime) return graphError(400, 'BadRequest', 'MIME is accepted only to create a message.');
      if (method === 'DELETE') return graphError(405, 'BadRequest', 'Unsupported method.');
      return this.write(method, segments.slice(1), parsedBody, immutableId);
    }
    if (method !== 'GET') return graphError(405, 'BadRequest', 'Unsupported method.');
    return this.route(segments.slice(1), url, headers);
  }

  /** Automatic replies as Graph stores them (`automaticRepliesSetting`). */
  autoReplies: Record<string, unknown> = { status: 'disabled', externalAudience: 'all' };
  /** The grant lacks `MailboxSettings.ReadWrite`: mailbox settings answer 403. */
  mailboxSettingsRefused = false;

  private mailboxSettings(method: string, segments: string[], body: unknown): FakeResponse {
    if (this.mailboxSettingsRefused)
      return graphError(403, 'ErrorAccessDenied', 'Access is denied.');
    const [, , part, extra] = segments;
    if (extra !== undefined || (part !== undefined && part !== 'automaticRepliesSetting')) {
      return graphError(400, 'BadRequest', 'Unsupported mailbox setting.');
    }
    const all = () => ({ automaticRepliesSetting: { ...this.autoReplies }, timeZone: 'UTC' });
    if (method === 'GET') return ok(part ? { ...this.autoReplies } : all());
    if (method !== 'PATCH' || part !== undefined) {
      return graphError(405, 'BadRequest', 'Unsupported method.');
    }
    const input = (body ?? {}) as { automaticRepliesSetting?: Record<string, unknown> };
    const next = { ...this.autoReplies, ...(input.automaticRepliesSetting ?? {}) };
    const statuses = ['disabled', 'alwaysEnabled', 'scheduled'];
    const audiences = ['none', 'contactsOnly', 'all'];
    if (
      !statuses.includes(String(next.status)) ||
      !audiences.includes(String(next.externalAudience))
    ) {
      return graphError(400, 'ErrorInvalidArgument', 'Invalid automatic replies setting.');
    }
    if (next.status === 'scheduled') {
      const time = (value: unknown) => {
        const entry = value as { dateTime?: string; timeZone?: string } | undefined;
        return entry?.dateTime && entry.timeZone === 'UTC' ? Date.parse(`${entry.dateTime}Z`) : NaN;
      };
      const start = time(next.scheduledStartDateTime);
      const end = time(next.scheduledEndDateTime);
      if (!(end > start)) {
        return graphError(400, 'ErrorInvalidScheduledOofDuration', 'Invalid schedule.');
      }
    }
    this.autoReplies = next;
    return ok(all());
  }

  private batch(body: string | undefined, headers: Headers): FakeResponse {
    const parsed = JSON.parse(body ?? '{}') as {
      requests?: Array<{
        id: string;
        method: string;
        url: string;
        headers?: Record<string, string>;
        body?: unknown;
      }>;
    };
    const requests = parsed.requests ?? [];
    if (requests.length > 20) return graphError(400, 'BadRequest', 'Too many batch requests.');
    const responses = requests.map((item) => {
      const subHeaders = new Headers(item.headers);
      // Batch sub-requests inherit the outer authentication.
      subHeaders.set('authorization', headers.get('authorization') ?? '');
      const url = item.url.startsWith('/') ? `${this.baseUrl}${item.url}` : item.url;
      const subBody = item.body === undefined ? undefined : JSON.stringify(item.body);
      const result = this.handle(item.method.toUpperCase(), url, subHeaders, subBody, true);
      return {
        id: item.id,
        status: result.status,
        headers: result.headers,
        body: result.bytes ? Buffer.from(result.bytes).toString('base64') : result.body,
      };
    });
    return ok({ responses });
  }

  private write(
    method: 'PATCH' | 'POST',
    path: string[],
    body: unknown,
    immutableId: boolean,
  ): FakeResponse {
    const [resource, id, action, extra] = path;
    if (resource !== 'messages' || id === undefined || extra !== undefined) {
      return graphError(400, 'BadRequest', 'Unsupported write.');
    }
    const message = this.messages.get(id);
    if (!message)
      return graphError(404, 'ErrorItemNotFound', 'The specified object was not found.');
    const input = (body ?? {}) as Record<string, unknown>;
    if (method === 'PATCH' && action === undefined) {
      const flag = input.flag as { flagStatus?: unknown } | undefined;
      const known = new Set(['isRead', 'flag']);
      if (Object.keys(input).some((key) => !known.has(key))) {
        return graphError(400, 'ErrorInvalidProperty', 'The fake patches isRead and flag only.');
      }
      if (input.isRead !== undefined && typeof input.isRead !== 'boolean') {
        return graphError(400, 'ErrorInvalidRequest', 'isRead must be a boolean.');
      }
      const status = flag?.flagStatus;
      const isStatus = (value: unknown): value is FakeMessage['flagStatus'] =>
        value === 'flagged' || value === 'notFlagged' || value === 'complete';
      if (flag !== undefined && !isStatus(status)) {
        return graphError(400, 'ErrorInvalidRequest', 'Invalid flagStatus.');
      }
      if (typeof input.isRead === 'boolean') message.isRead = input.isRead;
      if (isStatus(status)) message.flagStatus = status;
      message.version = this.bump();
      return ok(this.messageJson(message));
    }
    if (method === 'POST' && action === 'move') {
      const destination =
        typeof input.destinationId === 'string' ? this.resolveFolder(input.destinationId) : null;
      if (!destination || destination.id === this.rootId) {
        return graphError(404, 'ErrorItemNotFound', 'The specified object was not found.');
      }
      const newId = this.move(id, destination.id, { immutableId });
      return { status: 201, headers: {}, body: this.messageJson(this.mustGet(newId)) };
    }
    return graphError(400, 'BadRequest', 'Unsupported write.');
  }

  // ----- Compose -----------------------------------------------------------------------------

  /** Draft, attachment and send routes; null for any other write. */
  private compose(
    method: string,
    path: string[],
    body: unknown,
    headers: Headers,
    mime?: ParsedMime,
  ): FakeResponse | null {
    const [resource, id, action, sub, extra] = path;
    if (resource !== 'messages') return null;
    const input = (body ?? {}) as Record<string, unknown>;
    if (id === undefined && method === 'POST' && mime) return this.createDraftFromMime(mime);
    if (mime) return null;
    if (id === undefined) return method === 'POST' ? this.createDraft(input) : null;
    const message = this.messages.get(id);
    const notFound = () =>
      graphError(404, 'ErrorItemNotFound', 'The specified object was not found in the store.');
    if (method === 'DELETE' && action === undefined) {
      if (!message) return notFound();
      this.hardDelete(id);
      return { status: 204, headers: {}, body: null };
    }
    if (
      method === 'POST' &&
      (action === 'createReply' || action === 'createReplyAll' || action === 'createForward') &&
      sub === undefined
    ) {
      return message ? this.createReplyDraft(message, action) : notFound();
    }
    if (method === 'POST' && action === 'send' && sub === undefined) {
      return message ? this.sendDraft(message) : notFound();
    }
    if (action === 'attachments') {
      if (!message) return notFound();
      if (method === 'POST' && sub === undefined) return this.addAttachment(message, input);
      if (method === 'POST' && sub === 'createUploadSession' && extra === undefined) {
        return this.createUploadSession(message, input);
      }
      if (method === 'DELETE' && sub !== undefined && extra === undefined) {
        const index = message.attachments.findIndex((a) => a.id === sub);
        if (index === -1) return notFound();
        message.attachments.splice(index, 1);
        this.touchDraft(message);
        return { status: 204, headers: {}, body: null };
      }
      return graphError(400, 'BadRequest', 'Unsupported attachment request.');
    }
    if (method === 'PATCH' && action === undefined && message?.draft) {
      // A stale changeKey in If-Match fails the precondition, as Exchange does.
      const ifMatch = headers.get('if-match');
      if (ifMatch && ifMatch !== '*' && ifMatch.replace(/^W\//, '') !== `"${message.version}"`) {
        return graphError(412, 'ErrorIrresolvableConflict', 'The change key does not match.');
      }
      return this.patchDraft(message, input);
    }
    return null;
  }

  private generatedMessageId(): string {
    this.counter += 1;
    return `<FAKE${this.epoch}X${this.counter}@fake.prod.outlook.com>`;
  }

  private newDraft(fields: DraftFields, conversationId: string): FakeMessage {
    this.#draftsCreated += 1;
    const message: FakeMessage = {
      id: this.newId('M'),
      folderId: this.wellKnownId('drafts'),
      raw: '',
      parsed: undefined as unknown as ParsedMime,
      headers: [],
      receivedDateTime: new Date(),
      isRead: true,
      flagStatus: 'notFlagged',
      isDraft: true,
      conversationId,
      version: this.bump(),
      hiddenRounds: 0,
      attachments: [],
      draft: fields,
    };
    this.render(message);
    this.messages.set(message.id, message);
    return message;
  }

  /** Applies the editable message fields of a POST or PATCH body; an error response if invalid. */
  private applyFields(fields: DraftFields, input: Record<string, unknown>): FakeResponse | null {
    const known = new Set([
      'subject',
      'body',
      'toRecipients',
      'ccRecipients',
      'bccRecipients',
      'replyTo',
      'internetMessageId',
      'isRead',
      'flag',
    ]);
    if (Object.keys(input).some((key) => !known.has(key))) {
      return graphError(400, 'ErrorInvalidProperty', 'Unsupported property.');
    }
    if (input.subject !== undefined) {
      if (typeof input.subject !== 'string')
        return graphError(400, 'ErrorInvalidRequest', 'subject');
      fields.subject = input.subject;
    }
    if (input.body !== undefined) {
      const content = (input.body as { content?: unknown })?.content;
      if (typeof content !== 'string') return graphError(400, 'ErrorInvalidRequest', 'body');
      fields.html = content;
    }
    const lists = [
      ['toRecipients', 'to'],
      ['ccRecipients', 'cc'],
      ['bccRecipients', 'bcc'],
      ['replyTo', 'replyTo'],
    ] as const;
    for (const [key, field] of lists) {
      if (input[key] === undefined) continue;
      const parsed = parseRecipients(input[key]);
      if (!parsed) return graphError(400, 'ErrorInvalidRecipients', 'Invalid recipient.');
      fields[field] = parsed;
    }
    return null;
  }

  private createDraft(input: Record<string, unknown>): FakeResponse {
    const fields: DraftFields = {
      subject: '',
      html: '',
      from: { email: this.address, name: this.displayName },
      to: [],
      cc: [],
      bcc: [],
      replyTo: [],
      internetMessageId: this.generatedMessageId(),
      inReplyTo: null,
      references: [],
    };
    const invalid = this.applyFields(fields, input);
    if (invalid) return invalid;
    const clientId = input.internetMessageId;
    if (clientId !== undefined) {
      if (typeof clientId !== 'string' || !/^<[^\s<>]+@[^\s<>]+>$/.test(clientId)) {
        return graphError(400, 'ErrorInvalidInternetMessageId', 'Invalid internetMessageId.');
      }
      if (this.honorClientMessageId) fields.internetMessageId = clientId;
    }
    const message = this.newDraft(fields, this.newId('C'));
    return { status: 201, headers: {}, body: this.messageJson(message) };
  }

  /** A draft from MIME: its threading headers kept, in the conversation it names, if known. */
  private createDraftFromMime(p: ParsedMime): FakeResponse {
    const clientId = p.rfcMessageId;
    const fields: DraftFields = {
      subject: p.subject,
      html: p.body.html ?? escapeHtml(p.body.text ?? ''),
      from: { email: this.address, name: this.displayName },
      to: p.to,
      cc: p.cc,
      bcc: p.bcc,
      replyTo: p.replyTo,
      internetMessageId:
        clientId && this.honorClientMessageId ? clientId : this.generatedMessageId(),
      inReplyTo: p.inReplyTo,
      references: p.references,
    };
    const threadKey = rootThreadKey(p);
    let conversationId = threadKey ? this.conversations.get(threadKey) : undefined;
    if (!conversationId) {
      conversationId = this.newId('C');
      if (threadKey) this.conversations.set(threadKey, conversationId);
    }
    const message = this.newDraft(fields, conversationId);
    return { status: 201, headers: {}, body: this.messageJson(message) };
  }

  private createReplyDraft(
    parent: FakeMessage,
    action: 'createReply' | 'createReplyAll' | 'createForward',
  ): FakeResponse {
    const p = parent.parsed;
    const self = this.address.toLowerCase();
    const notSelf = (a: Address) => a.email.toLowerCase() !== self;
    const replyTarget = p.replyTo.length > 0 ? p.replyTo : p.from ? [p.from] : [];
    const base = p.subject.replace(/^\s*((re|fw|fwd)\s*:\s*)+/i, '');
    const fields: DraftFields = {
      subject: `${action === 'createForward' ? 'FW' : 'RE'}: ${base}`,
      html: `<html><body><p></p><hr><div>${escapeHtml(p.body.text ?? '')}</div></body></html>`,
      from: { email: this.address, name: this.displayName },
      to:
        action === 'createForward'
          ? []
          : action === 'createReply'
            ? replyTarget
            : [...replyTarget, ...p.to.filter(notSelf)],
      cc: action === 'createReplyAll' ? p.cc.filter(notSelf) : [],
      bcc: [],
      replyTo: [],
      internetMessageId: this.generatedMessageId(),
      inReplyTo: p.rfcMessageId,
      references: [...p.references, ...(p.rfcMessageId ? [p.rfcMessageId] : [])],
    };
    const message = this.newDraft(fields, parent.conversationId);
    if (action === 'createForward') {
      message.attachments = parent.attachments.map((a) => ({ ...a, id: this.newId('A') }));
      this.render(message);
    }
    return { status: 201, headers: {}, body: this.messageJson(message) };
  }

  private patchDraft(message: FakeMessage, input: Record<string, unknown>): FakeResponse {
    if (!message.isDraft) {
      return graphError(400, 'ErrorInvalidOperation', 'Only drafts can be edited.');
    }
    const fields = { ...message.draft! };
    if (input.internetMessageId !== undefined) {
      return graphError(400, 'ErrorInvalidProperty', 'internetMessageId is set only on create.');
    }
    const invalid = this.applyFields(fields, input);
    if (invalid) return invalid;
    if (typeof input.isRead === 'boolean') message.isRead = input.isRead;
    message.draft = fields;
    this.touchDraft(message);
    return ok(this.messageJson(message));
  }

  private addAttachment(message: FakeMessage, input: Record<string, unknown>): FakeResponse {
    if (!message.isDraft) {
      return graphError(400, 'ErrorInvalidOperation', 'Only drafts take attachments.');
    }
    if (input['@odata.type'] !== '#microsoft.graph.fileAttachment') {
      return graphError(400, 'ErrorInvalidRequest', 'Only file attachments are supported.');
    }
    if (typeof input.name !== 'string' || typeof input.contentBytes !== 'string') {
      return graphError(400, 'ErrorInvalidRequest', 'name and contentBytes are required.');
    }
    const data = new Uint8Array(Buffer.from(input.contentBytes, 'base64'));
    const attachment: FakeAttachment = {
      id: this.newId('A'),
      name: input.name,
      contentType:
        typeof input.contentType === 'string' ? input.contentType : 'application/octet-stream',
      size: data.byteLength,
      isInline: input.isInline === true,
      contentId: typeof input.contentId === 'string' ? input.contentId : null,
      data,
    };
    message.attachments.push(attachment);
    this.touchDraft(message);
    return { status: 201, headers: {}, body: this.attachmentJson(attachment) };
  }

  private createUploadSession(message: FakeMessage, input: Record<string, unknown>): FakeResponse {
    if (!message.isDraft) {
      return graphError(400, 'ErrorInvalidOperation', 'Only drafts take attachments.');
    }
    const item = (input.AttachmentItem ?? {}) as Record<string, unknown>;
    const size = item.size;
    if (
      item.attachmentType !== 'file' ||
      typeof item.name !== 'string' ||
      typeof size !== 'number'
    ) {
      return graphError(400, 'ErrorInvalidRequest', 'AttachmentItem is incomplete.');
    }
    if (size <= 0 || size > MAX_UPLOAD_SESSION_BYTES) {
      return graphError(400, 'ErrorAttachmentSizeShouldNotBeGreaterThan150MB', 'Too large.');
    }
    const token = Buffer.from(`${this.newId('S')}:${Math.random()}`).toString('base64url');
    this.sessions.set(token, {
      token,
      messageId: message.id,
      name: item.name,
      size,
      contentType:
        typeof item.contentType === 'string' ? item.contentType : 'application/octet-stream',
      isInline: item.isInline === true,
      contentId: typeof item.contentId === 'string' ? item.contentId : null,
      chunks: [],
      offset: 0,
    });
    return {
      status: 201,
      headers: {},
      body: {
        uploadUrl: `https://${FAKE_UPLOAD_HOST}/api/v2.0/Users('fake')/Messages('${encodeURIComponent(message.id)}')/AttachmentSessions('${token}')?authtoken=${token}`,
        expirationDateTime: new Date(Date.now() + 15 * 60_000).toISOString(),
        nextExpectedRanges: ['0-'],
      },
    };
  }

  /** A PUT to a pre-authenticated upload URL: in-order ranges, no Authorization header. */
  private uploadChunk(method: string, url: URL, headers: Headers, bytes: Uint8Array): FakeResponse {
    const range = headers.get('content-range');
    const answer = (response: FakeResponse): FakeResponse => {
      this.uploadRequests.push({
        authorization: headers.has('authorization'),
        bytes: bytes.byteLength,
        range,
        status: response.status,
      });
      return response;
    };
    if (headers.has('authorization')) {
      return answer(
        graphError(401, 'InvalidAuthenticationToken', 'Upload URLs take no Authorization header.'),
      );
    }
    if (method !== 'PUT') return answer(graphError(405, 'BadRequest', 'Unsupported method.'));
    const token = url.searchParams.get('authtoken') ?? '';
    const session = this.sessions.get(token);
    if (!session || !url.pathname.includes(`AttachmentSessions('${token}')`)) {
      return answer(graphError(404, 'ErrorItemNotFound', 'Upload session not found.'));
    }
    if (bytes.byteLength > FAKE_REQUEST_LIMIT) {
      return answer(graphError(413, 'RequestBodyTooLarge', 'Each range must be under 4 MB.'));
    }
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range ?? '');
    if (!match) return answer(graphError(400, 'InvalidRange', 'Content-Range required.'));
    const [start, end, total] = [Number(match[1]), Number(match[2]), Number(match[3])];
    if (total !== session.size || end - start + 1 !== bytes.byteLength) {
      return answer(graphError(400, 'InvalidRange', 'Content-Range does not match.'));
    }
    if (start !== session.offset) {
      return answer({
        status: 416,
        headers: {},
        body: { error: { code: 'InvalidRange', message: 'Ranges must arrive in order.' } },
      });
    }
    session.chunks.push(bytes);
    session.offset = end + 1;
    if (session.offset < session.size) {
      return answer(
        ok({
          expirationDateTime: new Date(Date.now() + 15 * 60_000).toISOString(),
          nextExpectedRanges: [`${session.offset}-`],
        }),
      );
    }
    this.sessions.delete(token);
    const message = this.messages.get(session.messageId);
    if (!message?.isDraft) {
      return answer(graphError(404, 'ErrorItemNotFound', 'The draft no longer exists.'));
    }
    const data = new Uint8Array(Buffer.concat(session.chunks));
    message.attachments.push({
      id: this.newId('A'),
      name: session.name,
      contentType: session.contentType,
      size: data.byteLength,
      isInline: session.isInline,
      contentId: session.contentId,
      data,
    });
    this.touchDraft(message);
    return answer({ status: 201, headers: {}, body: null });
  }

  private sendDraft(message: FakeMessage): FakeResponse {
    if (!this.scopes.has('mail.send')) {
      return graphError(
        403,
        'ErrorAccessDenied',
        'Access is denied. Check credentials and try again.',
      );
    }
    if (!message.isDraft) {
      return graphError(400, 'ErrorInvalidOperation', 'The item has already been sent.');
    }
    const p = message.parsed;
    if (p.to.length + p.cc.length + p.bcc.length === 0) {
      return graphError(400, 'ErrorInvalidRecipients', 'At least one recipient is not valid.');
    }
    if (Buffer.byteLength(message.raw) > this.maxMessageBytes) {
      return graphError(400, 'ErrorMessageSizeExceeded', 'The message exceeds the maximum size.');
    }
    message.isDraft = false;
    message.version = this.bump();
    this.sentCount += 1;
    const emails = (list: Address[]) => list.map((a) => a.email);
    // What recipients get: the rendered MIME, Bcc header removed (unless told to misbehave).
    const delivered = this.stripBccOnDelivery
      ? message.raw.replace(/^Bcc:[^\r\n]*\r?\n/im, '')
      : message.raw;
    const head = delivered.split(/\r?\n\r?\n/, 1)[0] ?? '';
    this.deliveryLog.push({
      rfcMessageId: p.rfcMessageId ?? '',
      inReplyTo: p.inReplyTo,
      references: p.references,
      to: emails(p.to),
      cc: emails(p.cc),
      bccHeader: /^Bcc:/im.test(head),
      envelope: [...new Set([...emails(p.to), ...emails(p.cc), ...emails(p.bcc)])],
    });
    if (this.sentCopyLag > 0) message.pendingSentRequests = this.sentCopyLag;
    else this.moveToSent(message);
    return { status: 202, headers: {}, body: null };
  }

  private moveToSent(message: FakeMessage): void {
    delete message.pendingSentRequests;
    this.move(message.id, this.wellKnownId('sentitems'), { immutableId: !this.reissueSentIds });
  }

  /** One request passed: sent messages waiting for the move to Sent Items get closer to it. */
  private tick(): void {
    for (const message of [...this.messages.values()]) {
      if (message.pendingSentRequests === undefined) continue;
      message.pendingSentRequests -= 1;
      if (message.pendingSentRequests <= 0) this.moveToSent(message);
    }
  }

  /** A draft changed: a new changeKey and re-rendered MIME. */
  private touchDraft(message: FakeMessage): void {
    message.version = this.bump();
    message.modifiedAt = new Date(this.now());
    if (message.draft) this.render(message);
  }

  /** Renders an API-made message's fields into raw MIME, headers and the parsed view. */
  private render(message: FakeMessage): void {
    const d = message.draft!;
    const text = d.html
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const raw = buildRawMessage({
      from: d.from,
      to: d.to,
      cc: d.cc,
      subject: d.subject,
      date: message.receivedDateTime,
      text,
      html: d.html,
      messageId: d.internetMessageId,
      ...(d.inReplyTo ? { inReplyTo: d.inReplyTo } : {}),
      ...(d.references.length ? { references: d.references } : {}),
      attachments: message.attachments.map((a) => ({
        filename: a.name,
        mimeType: a.contentType,
        content: a.data,
        ...(a.isInline && a.contentId ? { contentId: a.contentId } : {}),
      })),
    });
    const format = (a: Address) => (a.name ? `"${a.name}" <${a.email}>` : a.email);
    const extra = [
      ...(d.bcc.length ? [`Bcc: ${d.bcc.map(format).join(', ')}`] : []),
      ...(d.replyTo.length ? [`Reply-To: ${d.replyTo.map(format).join(', ')}`] : []),
    ];
    message.raw = extra.length ? `${extra.join('\r\n')}\r\n${raw}` : raw;
    message.headers = rawHeaders(message.raw);
    message.parsed = {
      rfcMessageId: d.internetMessageId,
      inReplyTo: d.inReplyTo,
      references: d.references,
      from: d.from,
      to: d.to,
      cc: d.cc,
      bcc: d.bcc,
      replyTo: d.replyTo,
      subject: d.subject,
      date: message.receivedDateTime,
      body: { html: d.html, text },
      attachments: message.attachments.map((a) => ({
        filename: a.name,
        mimeType: a.contentType,
        size: a.size,
        contentId: a.contentId,
        inline: a.isInline,
        data: a.data,
      })),
    };
  }

  private route(path: string[], url: URL, headers: Headers): FakeResponse {
    const params = url.searchParams;
    const select = params.get('$select');
    const [resource, id, sub, subId, leaf] = path;
    if (resource === undefined) {
      return ok(
        pick(
          {
            id: 'fake-user',
            displayName: this.displayName,
            mail: this.address,
            userPrincipalName: this.address,
          },
          select,
        ),
      );
    }
    if (resource === 'mailFolders') {
      if (id === undefined) return this.collection(url, this.childrenOf(this.rootId), select);
      if (id === 'delta') return this.folderDelta(select);
      const folder = this.resolveFolder(id);
      if (!folder)
        return graphError(404, 'ErrorItemNotFound', 'The specified folder was not found.');
      if (sub === undefined) return ok(pick(this.folderJson(folder), select));
      if (sub === 'childFolders' && subId === undefined) {
        return this.collection(url, this.childrenOf(folder.id), select);
      }
      if (sub === 'messages' && subId === 'delta')
        return this.messageDelta(folder.id, url, headers);
      if (sub === 'messages' && subId === undefined) return this.listMessages(folder.id, url);
      return graphError(400, 'BadRequest', 'Unsupported folder path.');
    }
    if (resource === 'messages') {
      if (id === undefined) return this.listMessages(null, url);
      const message = this.messages.get(id);
      if (!message)
        return graphError(404, 'ErrorItemNotFound', 'The specified object was not found.');
      if (sub === undefined) return ok(pick(this.messageJson(message), select));
      if (sub === '$value')
        return { status: 200, headers: {}, body: null, bytes: this.encode(message.raw) };
      if (sub === 'attachments') {
        if (subId === undefined) {
          const failure = this.attachmentListFailure;
          if (failure && (!failure.ids || failure.ids.includes(message.id))) {
            return graphError(failure.status, 'ErrorAccessDenied', 'Injected.');
          }
          return this.collection(
            url,
            message.attachments.map((a) => this.attachmentJson(a)),
            select,
          );
        }
        const attachment = message.attachments.find((a) => a.id === subId);
        if (!attachment) return graphError(404, 'ErrorItemNotFound', 'Attachment not found.');
        if (leaf === '$value')
          return { status: 200, headers: {}, body: null, bytes: attachment.data };
        if (leaf === undefined) {
          return ok({
            ...this.attachmentJson(attachment),
            contentBytes: Buffer.from(attachment.data).toString('base64'),
          });
        }
      }
      return graphError(400, 'BadRequest', 'Unsupported message path.');
    }
    return graphError(400, 'BadRequest', 'Unsupported resource.');
  }

  /** Pages any collection with `$top`/`$skip` (default page size 10, as Graph). */
  private collection(url: URL, items: Array<Record<string, unknown>>, select: string | null) {
    const top = Number(url.searchParams.get('$top') ?? 10);
    const skip = Number(url.searchParams.get('$skip') ?? 0);
    const page = items.slice(skip, skip + top).map((item) => pick(item, select));
    const result: Record<string, unknown> = { value: page };
    if (skip + top < items.length) {
      const next = new URL(url);
      next.searchParams.set('$skip', String(skip + top));
      result['@odata.nextLink'] = next.href;
    }
    return ok(result);
  }

  private listMessages(folderId: string | null, url: URL): FakeResponse {
    const params = url.searchParams;
    let list = [...this.messages.values()].filter((m) => !folderId || m.folderId === folderId);
    const search = params.get('$search');
    const filter = params.get('$filter');
    const orderby = params.get('$orderby');
    if (search !== null) {
      if (filter !== null || orderby !== null) {
        return graphError(400, 'ErrorInvalidUrlQuery', '$search cannot be combined here.');
      }
      const matched = this.search(list, search);
      if (!matched) return graphError(400, 'BadRequest', 'Malformed $search.');
      list = matched.sort((a, b) => this.sentAt(b) - this.sentAt(a)).slice(0, 1000);
    } else {
      const byMessageId = filter
        ? /^internetMessageId eq '((?:[^']|'')*)'$/.exec(filter.trim())
        : null;
      if (byMessageId) {
        const wanted = byMessageId[1]!.replaceAll("''", "'");
        list = list.filter((m) => m.parsed.rfcMessageId === wanted);
      } else if (filter !== null) {
        const clauses = filter.split(' and ').map((c) => DATE_CLAUSE.exec(c.trim()));
        if (clauses.some((c) => c === null)) {
          return graphError(400, 'ErrorInvalidUrlQueryFilter', 'Unsupported filter.');
        }
        if (orderby && !filter.startsWith(orderby.split(' ')[0] ?? '')) {
          return graphError(
            400,
            'InefficientFilter',
            'The restriction or sort order is too complex.',
          );
        }
        for (const clause of clauses as RegExpExecArray[]) {
          const at = new Date(clause[2]!).getTime();
          const op = clause[1];
          list = list.filter((m) => {
            const t = m.receivedDateTime.getTime();
            return op === 'ge' ? t >= at : op === 'gt' ? t > at : op === 'le' ? t <= at : t < at;
          });
        }
      }
      if (orderby === 'receivedDateTime desc') {
        list.sort((a, b) => b.receivedDateTime.getTime() - a.receivedDateTime.getTime());
      } else if (orderby !== null) {
        return graphError(400, 'BadRequest', 'Unsupported $orderby.');
      }
    }
    // As Graph: `$search` ignores `Prefer: IdType="ImmutableId"`.
    return this.collection(
      url,
      list.map((m) => {
        const json = this.messageJson(m);
        return search === null ? json : { ...json, id: `${REST_ID_PREFIX}${m.id}` };
      }),
      params.get('$select'),
    );
  }

  /** KQL subset: free text (subject, sender, body) and `received>=`/`received<=` dates. */
  private search(list: FakeMessage[], raw: string): FakeMessage[] | null {
    const match = /^"((?:[^"\\]|\\.)*)"$/.exec(raw.trim());
    if (!match) return null;
    const kql = match[1]!.replace(/\\(.)/g, '$1');
    const terms: string[] = [];
    let since = -Infinity;
    let until = Infinity;
    for (const clause of kql.split(/\s+AND\s+/)) {
      const date = /^received(>=|<=)(\d{4}-\d{2}-\d{2})$/.exec(clause.trim());
      if (date) {
        const day = Date.parse(`${date[2]}T00:00:00Z`);
        if (date[1] === '>=') since = day;
        else until = day + 86_400_000;
      } else if (clause.trim()) {
        terms.push(clause.trim().toLowerCase());
      }
    }
    return list.filter((m) => {
      const at = m.receivedDateTime.getTime();
      if (at < since || at >= until) return false;
      const haystack = [
        m.parsed.subject,
        m.parsed.from?.email ?? '',
        m.parsed.from?.name ?? '',
        m.parsed.body.text ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }

  private messageDelta(folderId: string, url: URL, headers: Headers): FakeResponse {
    const params = url.searchParams;
    const skip = params.get('$skiptoken');
    const delta = params.get('$deltatoken');
    let token: DeltaToken;
    if (skip !== null || delta !== null) {
      const decoded = decodeToken(skip ?? delta ?? '');
      if (!decoded || decoded.f !== folderId) {
        return graphError(400, 'BadRequest', 'The sync state is malformed.');
      }
      if (decoded.e !== this.epoch) {
        return graphError(410, 'syncStateNotFound', 'The sync state could not be found.');
      }
      token = delta !== null ? { ...decoded, u: this.version, o: 0 } : decoded;
    } else {
      token = {
        f: folderId,
        s: 0,
        u: this.version,
        o: 0,
        e: this.epoch,
        sel: params.get('$select'),
      };
    }
    if (skip === null) this.startRound(folderId);
    const pageSize = Number(
      /odata\.maxpagesize=(\d+)/.exec(headers.get('prefer') ?? '')?.[1] ?? 10,
    );
    const entries = this.deltaEntries(token);
    const page = entries.slice(token.o, token.o + pageSize);
    const done = token.o + pageSize >= entries.length;
    const link = (key: string, value: DeltaToken) =>
      `${this.baseUrl}/me/mailFolders/${encodeURIComponent(folderId)}/messages/delta?${key}=${encodeToken(value)}`;
    return ok({
      value: page,
      ...(done
        ? { '@odata.deltaLink': link('$deltatoken', { ...token, s: token.u, o: 0 }) }
        : { '@odata.nextLink': link('$skiptoken', { ...token, o: token.o + pageSize }) }),
    });
  }

  /**
   * A new delta round on `folderId` (after its upper bound is fixed): messages hidden by
   * `moveArrivalLag` count down, and one that becomes visible gets a version past the bound, so
   * the next round reports it.
   */
  private startRound(folderId: string): void {
    for (const message of this.messages.values()) {
      if (message.folderId !== folderId || message.hiddenRounds === 0) continue;
      message.hiddenRounds -= 1;
      if (message.hiddenRounds === 0) message.version = this.bump();
    }
  }

  private deltaEntries(token: DeltaToken): Array<Record<string, unknown>> {
    const items: Array<{ version: number; json: Record<string, unknown> }> = [];
    for (const message of this.messages.values()) {
      if (message.folderId !== token.f || message.hiddenRounds > 0) continue;
      if (message.version > token.s && message.version <= token.u) {
        items.push({ version: message.version, json: pick(this.messageJson(message), token.sel) });
      }
    }
    if (token.s > 0) {
      for (const [id, version] of this.tombstones.get(token.f) ?? []) {
        if (version <= token.s || version > token.u) continue;
        const current = this.messages.get(id);
        // Moved back in later: the item entry already describes it.
        if (current?.folderId === token.f && current.version > version) continue;
        items.push({ version, json: { id, '@removed': { reason: 'deleted' } } });
      }
    }
    return items.sort((a, b) => a.version - b.version).map((item) => item.json);
  }

  /** Full folder hierarchy, flat, ending with a deltaLink (no incremental folder tracking). */
  private folderDelta(select: string | null): FakeResponse {
    return ok({
      value: [...this.folders.values()].map((f) => pick(this.folderJson(f), select)),
      '@odata.deltaLink': `${this.baseUrl}/me/mailFolders/delta?$deltatoken=${encodeToken({ f: '', s: this.version, u: this.version, o: 0, e: this.epoch, sel: select })}`,
    });
  }

  // ----- Serialization -----------------------------------------------------------------------

  private folderJson(folder: FakeFolder): Record<string, unknown> {
    const inside = [...this.messages.values()].filter((m) => m.folderId === folder.id);
    return {
      id: folder.id,
      displayName: folder.displayName,
      parentFolderId: folder.parentFolderId,
      childFolderCount: this.childrenOf(folder.id).length,
      totalItemCount: inside.length,
      unreadItemCount: inside.filter((m) => !m.isRead).length,
      isHidden: false,
    };
  }

  private messageJson(message: FakeMessage): Record<string, unknown> {
    const p = message.parsed;
    return {
      id: message.id,
      '@odata.etag': `W/"${message.version}"`,
      changeKey: String(message.version),
      createdDateTime: message.receivedDateTime.toISOString(),
      lastModifiedDateTime: (message.modifiedAt ?? message.receivedDateTime).toISOString(),
      receivedDateTime: message.receivedDateTime.toISOString(),
      sentDateTime: (p.date ?? message.receivedDateTime).toISOString(),
      // As Graph: inline attachments do not count.
      hasAttachments: message.attachments.some((a) => !a.isInline),
      internetMessageId: p.rfcMessageId,
      internetMessageHeaders: message.headers,
      subject: p.subject,
      bodyPreview: (p.body.text ?? '').trim().slice(0, 255),
      parentFolderId: message.folderId,
      conversationId: message.conversationId,
      isRead: message.isRead,
      isDraft: message.isDraft,
      from: p.from ? recipient(p.from) : null,
      sender: p.from ? recipient(p.from) : null,
      toRecipients: p.to.map(recipient),
      ccRecipients: p.cc.map(recipient),
      bccRecipients: p.bcc.map(recipient),
      replyTo: p.replyTo.map(recipient),
      flag: { flagStatus: message.flagStatus },
    };
  }

  private attachmentJson(attachment: FakeAttachment): Record<string, unknown> {
    return {
      '@odata.type': '#microsoft.graph.fileAttachment',
      id: attachment.id,
      name: attachment.name,
      contentType: attachment.contentType,
      size: attachment.size + this.attachmentSizeOverhead,
      isInline: attachment.isInline,
      contentId: attachment.contentId,
    };
  }

  // ----- Helpers -----------------------------------------------------------------------------

  private childrenOf(parentId: string): Array<Record<string, unknown>> {
    return [...this.folders.values()]
      .filter((f) => f.parentFolderId === parentId)
      .map((f) => this.folderJson(f));
  }

  private resolveFolder(idOrName: string): FakeFolder | null {
    if (idOrName === 'msgfolderroot') {
      return {
        id: this.rootId,
        displayName: 'Top of Information Store',
        parentFolderId: '',
        wellKnownName: 'msgfolderroot',
      };
    }
    return (
      this.folders.get(idOrName) ??
      [...this.folders.values()].find((f) => f.wellKnownName === idOrName.toLowerCase()) ??
      null
    );
  }

  private sentAt(message: FakeMessage): number {
    return (message.parsed.date ?? message.receivedDateTime).getTime();
  }

  private takeThrottle(scope: Throttle['scope']): number | null {
    const throttle = this.throttles.find((t) => t.scope === scope && t.remaining > 0);
    if (!throttle) return null;
    throttle.remaining -= 1;
    return throttle.retryAfterSeconds;
  }

  private tombstone(folderId: string, messageId: string): void {
    let folder = this.tombstones.get(folderId);
    if (!folder) {
      folder = new Map();
      this.tombstones.set(folderId, folder);
    }
    folder.set(messageId, this.bump());
  }

  private bump(): number {
    this.version += 1;
    return this.version;
  }

  private mustGet(id: string): FakeMessage {
    const message = this.messages.get(id);
    if (!message) throw new Error('Unknown message');
    return message;
  }

  /** IDs shaped like Graph's (base64 with padding), so callers must URL-encode them. */
  private newId(kind: string): string {
    this.counter += 1;
    const body = Buffer.from(`${kind}:${this.epoch}:${this.counter}:${Math.random()}`)
      .toString('base64')
      .replace(/\//g, '-');
    return `AAMk${body}`;
  }

  private encode(raw: string): Uint8Array {
    return new TextEncoder().encode(raw);
  }
}
