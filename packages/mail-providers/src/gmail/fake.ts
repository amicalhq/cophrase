// SPDX-License-Identifier: AGPL-3.0-only

// An in-process, stateful fake of the Gmail REST API subset the adapter uses. Pass `fake.fetch`
// as the adapter's `fetch`; no network port is opened. Routing ignores the host, so the default
// Gmail base URL works as is.
//
// Served (GET): profile, labels, labels/:id, messages (q, labelIds, pageToken, maxResults,
// includeSpamTrash), messages/:id (format minimal|metadata|full|raw, metadataHeaders),
// messages/:id/attachments/:id, threads/:id, history (startHistoryId, historyTypes, labelId,
// pageToken, maxResults). Writes (POST): messages/batchModify (≤ 1000 IDs, atomic: an unknown
// message is a 404 and nothing changes), messages/:id/modify, messages/:id/trash (adds TRASH,
// removes INBOX), messages/:id/untrash (removes TRASH), and the multipart HTTP batch endpoint
// `/batch/gmail/v1` (≤ 100 parts, each answered with its own status; faults match parts too),
// and labels (`labels.create`: a user label; a name that exists, ignoring case, is a 409
// `duplicate`).
// Every real label change writes `labelAdded`/`labelRemoved` history, one record per message
// and type. Scenario drivers change state through the methods.
//
// Compose: drafts (GET drafts, GET/DELETE drafts/:id, POST drafts and PUT drafts/:id with a JSON
// `message.raw` or through the upload endpoint, POST drafts/send), POST messages/send and
// GET settings/sendAs. The upload endpoint (`/upload/gmail/v1/users/me/...`) takes
// `uploadType=multipart` (`multipart/related`, at most 5 MB of message) and `resumable`
// (a session URI from `Location`, chunks with `Content-Range`, 308 with `Range` until complete,
// `bytes */N` asks for the status; a finished session answers its result again). Each
// `drafts.update` stores the new message under a new ID and deletes the old one (with
// `messageDeleted` history); `drafts.send` turns the draft's message into the sent one (DRAFT
// off, SENT on) and deletes the draft. Sent mail is "delivered" without its Bcc header (the
// envelope keeps the Bcc recipients) while the Sent copy keeps it. Scenario knobs: a per-message
// size limit (413), a daily sending limit (403 `dailyLimitExceeded`), Message-ID rewriting
// (`X-Google-Original-Message-ID` keeps ours), `rfc822msgid:` search lag, send-as addresses
// with verification states, and faults that lose the response after the request took effect.
// Automatic replies: GET and PUT settings/vacation (the whole `VacationSettings`); a scope
// refusal for them is `refuseVacation()` (403 `insufficientPermissions`).
// Contact photos: the People API and Google's photo host are served by `people` (`fake-people.ts`).
import addressparser from 'nodemailer/lib/addressparser';
import { buildRawMessage } from '../mime.ts';
import { gmailQuotaUnits } from './quota.ts';
import { GOOGLE_TOKEN_URL, OAuthFake } from '../oauth-fake.ts';
import type { OAuthFakeOptions } from '../oauth-fake.ts';
import type { TestMessageInput } from '../mime.ts';
import {
  findNode,
  headerValue,
  parseHeaders,
  parseMimeTree,
  plainText,
  toGmailPayload,
} from './mime-tree.ts';
import type { MimeNode } from './mime-tree.ts';
import { GmailWatchFake } from '../push/fakes.ts';
import { PeopleFake } from './fake-people.ts';
import type {
  GmailHistoryRecord,
  GmailLabel,
  GmailMessage,
  GmailMessageRef,
  GmailProfile,
} from './types.ts';

export const FAKE_SYSTEM_LABELS = [
  'INBOX',
  'SENT',
  'DRAFT',
  'TRASH',
  'SPAM',
  'STARRED',
  'IMPORTANT',
  'UNREAD',
  'CHAT',
  'CATEGORY_PERSONAL',
  'CATEGORY_SOCIAL',
  'CATEGORY_PROMOTIONS',
  'CATEGORY_UPDATES',
  'CATEGORY_FORUMS',
] as const;

export const FAKE_ACCESS_TOKEN = 'fake-gmail-access-token';

export interface GmailFakeOptions {
  address?: string;
  /** The bearer token the fake accepts; `null` accepts any. */
  accessToken?: string | null;
  /** First historyId. */
  historyStart?: number;
  /** History records kept; older ones are pruned and cursors before them expire. */
  historyLimit?: number;
  /** Requests kept in `requests` (oldest dropped). */
  requestLogLimit?: number;
  /** Token endpoint (`oauth2.googleapis.com/token`): clients, rotation, TTL. */
  oauth?: Omit<OAuthFakeOptions, 'onAccessToken'>;
  /**
   * Per-user rate limit like Gmail's (250 quota units per second as a moving average): requests
   * over `unitsPerSecond × windowMs` within the window answer 429 `rateLimitExceeded`. Off
   * when omitted.
   */
  quota?: {
    unitsPerSecond: number;
    windowMs?: number;
    /**
     * Strict mode: also no more than this many units within any one second, so bursts 429 even
     * when the moving average is under the limit (real accounts throttle below the documented
     * limit and unevenly).
     */
    burstUnitsPerSecond?: number;
    /**
     * After refusing a request for its rate, refuse every request for this long (refused ones
     * spend nothing and do not extend it): a live account kept refusing for many seconds after
     * its traffic stopped, as if the user were put in a penalty box. Off when omitted.
     */
    penaltyMs?: number;
    /** Status of a rate refusal: 429 (default) or 403 `PERMISSION_DENIED`, as live Gmail sent. */
    status?: 403 | 429;
    /** Name the penalty's end in the message ("Retry after <ISO date>"), as Gmail sometimes does. */
    retryHint?: boolean;
    /**
     * Name the limit in an `ErrorInfo` detail (`quota_limit`, with `quota_limit_value` the units
     * per window), as live Gmail does for its per-user per-minute query cost.
     */
    limitName?: string;
    now?: () => number;
  };
  /**
   * Concurrent requests per user, like Gmail's: a request arriving while this many are in
   * flight answers 429 `rateLimitExceeded` ("Too many concurrent requests for user"). HTTP batch
   * parts run in parallel and each counts; the batch envelope does not. Requests overlap only
   * with `latency`. Off when omitted.
   */
  concurrentRequests?: number;
  /** Milliseconds each request (or batch part) spends inside the fake, holding its slot. */
  latency?: (request: FakeRequest) => number;
}

/** Gmail API quota units per call (see `quota.ts`). */
export { gmailQuotaUnits };

export interface FakeRequest {
  method: string;
  /** True for a request to the upload endpoint (`/upload/gmail/v1/...`). */
  upload?: boolean;
  /** Body size in bytes, for requests that have one. */
  bytes?: number;
  /** Path below `users/me/`, e.g. `messages/0000000000000001`; `/batch/gmail/v1` for a batch. */
  path: string;
  query: URLSearchParams;
  /** True for a call dispatched from an HTTP batch. */
  batched: boolean;
  /** Parsed JSON body of a POST, if any. */
  body?: unknown;
}

export interface FaultSpec {
  /** HTTP status to return; 0 rejects the fetch like a network failure. */
  status: number;
  /** How many matching requests fail; default 1. */
  times?: number;
  retryAfterSeconds?: number;
  /** Gmail error reason, e.g. `rateLimitExceeded`. */
  reason?: string;
  /** Path substring, a RegExp tested against `METHOD path?query`, or a predicate. */
  match?: string | RegExp | ((request: FakeRequest) => boolean);
  /** The error's message (default "Injected fault"). */
  message?: string;
  /**
   * With `status: 0`: the request takes effect and only its response is lost (the fetch
   * rejects afterwards), like a connection dropped after the server acted.
   */
  after?: boolean;
}

/** What recipients received for one sent message. */
export interface FakeDelivery {
  /** The Message-ID the message was sent with (before any rewrite). */
  rfcMessageId: string;
  /** The Message-ID Gmail stored (differs when rewritten). */
  storedMessageId: string;
  to: string[];
  cc: string[];
  /** A Bcc header in the delivered copy (Gmail strips it: always false unless misbehaving). */
  bccHeader: boolean;
  envelope: string[];
  messageId: string;
}

export interface FakeSendAs {
  sendAsEmail: string;
  displayName?: string;
  replyToAddress?: string;
  signature?: string;
  isPrimary?: boolean;
  isDefault?: boolean;
  verificationStatus?: 'accepted' | 'pending';
}

interface UploadSession {
  id: string;
  method: string;
  segments: string[];
  metadata: unknown;
  total: number;
  chunks: Uint8Array[];
  offset: number;
  result?: { status: number; body: unknown };
}

/** Largest message the fake accepts through `uploadType=multipart`. */
export const FAKE_MULTIPART_LIMIT = 5 * 1024 * 1024;

export interface InsertOptions {
  /** Defaults to `['INBOX', 'UNREAD']`. */
  labelIds?: string[];
  /** Defaults to the thread of a known In-Reply-To/References target, else a new thread. */
  threadId?: string;
  /** Defaults to the message date. */
  internalDate?: Date | number;
}

export interface FakeMessageSnapshot {
  id: string;
  threadId: string;
  labelIds: string[];
  internalDate: number;
  historyId: number;
}

interface StoredLabel {
  id: string;
  name: string;
  type: 'system' | 'user';
  color?: { textColor: string; backgroundColor: string };
}

interface StoredMessage {
  id: string;
  /** `rfc822msgid:` searches that still miss this message (index lag). */
  searchLag?: number;
  threadId: string;
  labelIds: Set<string>;
  internalDate: number;
  historyId: number;
  rfcMessageId: string | null;
  input: TestMessageInput | null;
  raw: string | null;
  /** Generated mailboxes rebuild raw MIME on demand instead of holding it. */
  cache: boolean;
  tree?: MimeNode;
  snippet?: string;
  sizeEstimate?: number;
  search?: { subject: string; from: string; to: string; text: string; hasAttachment: boolean };
}

interface Fault extends FaultSpec {
  remaining: number;
}

type HistoryType = 'messageAdded' | 'messageDeleted' | 'labelAdded' | 'labelRemoved';

interface StoredHistory {
  id: number;
  messageId: string;
  threadId: string;
  /** Labels of the message when the record was written. */
  labelIds: string[];
  added?: true;
  deleted?: true;
  labelsAdded?: string[];
  labelsRemoved?: string[];
}

function compareMessages(a: StoredMessage, b: StoredMessage): number {
  return b.internalDate - a.internalDate || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

function escapeSnippet(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatAddress(address: { name?: string; email: string }): string {
  return address.name ? `${address.name} <${address.email}>` : address.email;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

const STATUS_NAMES: Record<number, string> = {
  400: 'INVALID_ARGUMENT',
  401: 'UNAUTHENTICATED',
  403: 'PERMISSION_DENIED',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  429: 'RESOURCE_EXHAUSTED',
  500: 'INTERNAL',
  503: 'UNAVAILABLE',
};

function gmailError(
  status: number,
  reason: string,
  message: string,
  headers: Record<string, string> = {},
  details?: unknown[],
): Response {
  return json(
    status,
    {
      error: {
        code: status,
        message,
        status: STATUS_NAMES[status] ?? 'UNKNOWN',
        errors: [{ reason, domain: 'global', message }],
        ...(details ? { details } : {}),
      },
    },
    headers,
  );
}

const DEFAULT_REASONS: Record<number, string> = {
  400: 'invalidArgument',
  401: 'authError',
  403: 'forbidden',
  404: 'notFound',
  429: 'rateLimitExceeded',
  500: 'backendError',
  503: 'backendError',
};

/** Splits a Gmail query into terms, keeping quoted phrases together. */
function tokenize(query: string): string[] {
  return (query.match(/(?:[^\s"]+:)?"[^"]*"|\S+/g) ?? []).map((token) => token.replace(/"/g, ''));
}

function parseDateTerm(value: string): number | null {
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const match = value.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  return match ? Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : null;
}

function normalizeSubject(subject: string): string {
  return subject
    .replace(/^\s*((re|fwd?|aw|wg)\s*:\s*)+/i, '')
    .trim()
    .toLowerCase();
}

/** Plain addresses of an address header (`Name <a@b>, c@d`). */
function headerAddresses(headers: { name: string; value: string }[], name: string): string[] {
  const value = headerValue(headers, name);
  if (!value) return [];
  return addressparser(value, { flatten: true })
    .map((entry) => entry.address)
    .filter((address): address is string => Boolean(address));
}

function rawOf(value: unknown): Uint8Array | null {
  return typeof value === 'string' && value
    ? new Uint8Array(Buffer.from(value, 'base64url'))
    : null;
}

function missingRaw(): Response {
  return gmailError(
    400,
    'invalidArgument',
    "'raw' RFC822 payload message string or uploading message via /upload/* URL required",
  );
}

/** Which call an upload request is: `drafts.create`, `drafts.update` or `messages.send`. */
function uploadTarget(method: string, segments: string[]): 'create' | 'update' | 'send' | null {
  if (method === 'POST' && segments.length === 1 && segments[0] === 'drafts') return 'create';
  if (method === 'PUT' && segments.length === 2 && segments[0] === 'drafts') return 'update';
  if (method === 'POST' && segments.join('/') === 'messages/send') return 'send';
  return null;
}

/** A `multipart/related` upload: the JSON metadata part and the `message/rfc822` part. */
function parseMultipartRelated(
  contentType: string,
  bytes: Uint8Array,
): { metadata: unknown; raw: Uint8Array } | null {
  const boundary = /boundary="?([^";]+)"?/i.exec(contentType)?.[1];
  if (!boundary || !/^multipart\/related/i.test(contentType)) return null;
  const text = Buffer.from(bytes).toString('latin1');
  const parts = text
    .split(`--${boundary}`)
    .slice(1)
    .filter((part) => !part.startsWith('--'))
    .map((part) => {
      const content = part.replace(/^\r\n/, '');
      const split = content.indexOf('\r\n\r\n');
      return {
        head: split === -1 ? content : content.slice(0, split),
        body: split === -1 ? '' : content.slice(split + 4).replace(/\r\n$/, ''),
      };
    });
  if (parts.length !== 2) return null;
  let metadata: unknown;
  try {
    metadata = parts[0]!.body.trim()
      ? JSON.parse(Buffer.from(parts[0]!.body, 'latin1').toString('utf8'))
      : {};
  } catch {
    return null;
  }
  if (!/message\/rfc822/i.test(parts[1]!.head)) return null;
  return { metadata, raw: new Uint8Array(Buffer.from(parts[1]!.body, 'latin1')) };
}

export class GmailFake {
  readonly address: string;
  readonly displayName = 'Test User';
  /** Recent requests, oldest first. */
  readonly requests: FakeRequest[] = [];
  /** Pass this as the adapter's `fetch`. */
  readonly fetch: typeof globalThis.fetch;
  /** `users.watch` and `users.stop`; `push.notification()` is what Gmail publishes to the topic. */
  readonly push: GmailWatchFake;
  /**
   * Google's OAuth server: `fetch` routes `oauth2.googleapis.com/token` here, and every access
   * token it issues becomes the one the API accepts.
   */
  readonly oauth: OAuthFake;

  readonly #options: Required<
    Omit<
      GmailFakeOptions,
      'address' | 'accessToken' | 'oauth' | 'quota' | 'concurrentRequests' | 'latency'
    >
  >;
  #accessToken: string | null;
  #labels = new Map<string, StoredLabel>();
  /** `labels.create` and `labels.patch` requests served, in order (tests). */
  readonly labelRequests: { method: 'POST' | 'PATCH'; id: string; name: string }[] = [];
  #messages = new Map<string, StoredMessage>();
  #sorted: StoredMessage[] | null = [];
  #threadByRfcId = new Map<string, string>();
  #history: StoredHistory[] = [];
  #historyId = 0;
  #minHistoryId = 0;
  #nextMessage = 0;
  #nextLabel = 0;
  #faults: Fault[] = [];
  /** Quota spent: (time, units) within the moving window. */
  #spent: { at: number; units: number }[] = [];
  /** Until when every request is refused (`quota.penaltyMs`). */
  #penaltyUntil = 0;
  /** Penalties started (`quota.penaltyMs`). */
  penalties = 0;
  /** Requests answered 429 by the quota or concurrency model. */
  throttled = 0;
  /** Of those, answered 429 for too many concurrent requests. */
  throttledConcurrent = 0;
  /** Requests in flight now (concurrency model). */
  #inFlight = 0;
  readonly #quota: GmailFakeOptions['quota'];
  readonly #concurrentRequests: number | undefined;
  readonly #latency: GmailFakeOptions['latency'];
  #batchCounter = 0;
  /** Draft ID → its current message ID, in creation order. */
  #drafts = new Map<string, string>();
  #nextDraft = 0;
  #sessions = new Map<string, UploadSession>();
  #nextSession = 0;
  #deliveries: FakeDelivery[] = [];
  #sendAs: FakeSendAs[] = [];
  #vacation: Record<string, unknown> = {};
  #vacationRefused = false;
  #maxMessageBytes = 35 * 1024 * 1024;
  #dailySendLimit: number | null = null;
  #searchLag = 0;
  #rewriteMessageIds = false;
  #stripBccOnDelivery = true;
  /** Messages sent (drafts.send and messages.send) since the last reset. */
  sentCount = 0;
  /** The People API and Google's photo host (contact photos); `fetch` routes them here. */
  readonly people = new PeopleFake();

  constructor(options: GmailFakeOptions = {}) {
    this.address = options.address ?? 'user@cophrase.test';
    this.#accessToken = options.accessToken === undefined ? FAKE_ACCESS_TOKEN : options.accessToken;
    this.#quota = options.quota;
    this.#concurrentRequests = options.concurrentRequests;
    this.#latency = options.latency;
    this.#options = {
      historyStart: options.historyStart ?? 1000,
      historyLimit: options.historyLimit ?? 100_000,
      requestLogLimit: options.requestLogLimit ?? 5_000,
    };
    this.oauth = new OAuthFake({
      prefix: 'gmail',
      ...options.oauth,
      onAccessToken: (token) => this.setAccessToken(token),
    });
    this.fetch = (input, init) => this.handle(new Request(input, init));
    this.push = new GmailWatchFake({
      address: () => this.address,
      historyId: () => this.#historyId,
    });
    this.reset();
  }

  // ---- State and scenario controls -------------------------------------------------------

  /** The stored vacation settings, as Gmail would return them. */
  vacation(): Record<string, unknown> {
    return { ...this.#vacation };
  }

  /** Replaces the stored vacation settings (another client changed them). */
  setVacation(settings: Record<string, unknown>): void {
    this.#vacation = { ...settings };
  }

  /** The grant lacks `gmail.settings.basic`: vacation reads and writes answer 403. */
  refuseVacation(on = true): void {
    this.#vacationRefused = on;
  }

  /** Empties the mailbox, history and faults; recreates the system labels. */
  reset(): void {
    this.#labels.clear();
    this.#messages.clear();
    this.#sorted = [];
    this.#threadByRfcId.clear();
    this.#history = [];
    this.#historyId = this.#options.historyStart;
    this.#minHistoryId = 0;
    this.#nextMessage = 0;
    this.#nextLabel = 0;
    this.#faults = [];
    this.requests.length = 0;
    for (const id of FAKE_SYSTEM_LABELS) this.#labels.set(id, { id, name: id, type: 'system' });
    this.#drafts.clear();
    this.#nextDraft = 0;
    this.#sessions.clear();
    this.#deliveries = [];
    this.#sendAs = [
      {
        sendAsEmail: this.address,
        displayName: this.displayName,
        isPrimary: true,
        isDefault: true,
      },
    ];
    this.#vacation = { enableAutoReply: false };
    this.#vacationRefused = false;
    this.#maxMessageBytes = 35 * 1024 * 1024;
    this.#dailySendLimit = null;
    this.#searchLag = 0;
    this.#rewriteMessageIds = false;
    this.#stripBccOnDelivery = true;
    this.sentCount = 0;
  }

  get historyId(): number {
    return this.#historyId;
  }

  get messageCount(): number {
    return this.#messages.size;
  }

  /** Changes the accepted bearer token (`null` accepts any). */
  setAccessToken(token: string | null): void {
    this.#accessToken = token;
  }

  /** Every request now fails with 401 until `setAccessToken`. */
  revokeAccess(): void {
    this.#accessToken = '\u0000revoked';
  }

  injectFault(spec: FaultSpec): void {
    this.#faults.push({ ...spec, remaining: spec.times ?? 1 });
  }

  clearFaults(): void {
    this.#faults = [];
  }

  /** Invalidates every outstanding history cursor; `getProfile().historyId` stays valid. */
  expireHistory(): void {
    this.#historyId += 1;
    this.#minHistoryId = this.#historyId;
    this.#history = [];
  }

  createLabel(
    name: string,
    options: { color?: { textColor: string; backgroundColor: string } } = {},
  ): string {
    for (const label of this.#labels.values()) {
      if (label.name.toLowerCase() === name.toLowerCase()) {
        throw new Error(`Label name exists: ${name}`);
      }
    }
    this.#nextLabel += 1;
    const id = `Label_${this.#nextLabel}`;
    this.#labels.set(id, { id, name, type: 'user', ...options });
    return id;
  }

  /** A label's full name, or null when there is none with that id. */
  labelName(id: string): string | null {
    return this.#labels.get(id)?.name ?? null;
  }

  /** Renames a label directly (as a user would in Gmail). */
  renameLabel(id: string, name: string): void {
    const label = this.#labels.get(id);
    if (!label) throw new Error(`Unknown label: ${id}`);
    label.name = name;
  }

  /** Deletes a user label and takes it off every message (as a user would in Gmail). */
  deleteLabel(id: string): void {
    const label = this.#labels.get(id);
    if (!label || label.type === 'system') throw new Error(`Not a user label: ${id}`);
    for (const message of this.#messages.values()) {
      if (message.labelIds.has(id)) this.modifyMessage(message.id, { remove: [id] });
    }
    this.#labels.delete(id);
  }

  labelIdByName(name: string): string | null {
    const lower = name.toLowerCase();
    for (const label of this.#labels.values()) {
      if (label.name.toLowerCase() === lower || label.id.toLowerCase() === lower) return label.id;
    }
    return null;
  }

  /** Inserts a message built with `buildRawMessage`; records `messageAdded` history. */
  insertMessage(input: TestMessageInput, options: InsertOptions = {}): string {
    const id = this.#allocateId();
    const withId: TestMessageInput = {
      ...input,
      messageId: input.messageId ?? `<${id}@fake.gmail.test>`,
    };
    return this.#insert(id, withId, null, options, true, true);
  }

  /** Inserts an arbitrary raw RFC 5322 message. */
  insertRawMessage(raw: string, options: InsertOptions = {}): string {
    return this.#insert(this.#allocateId(), null, raw, options, true, true);
  }

  /**
   * Bulk load without history records or cached MIME (for large generated mailboxes). Call
   * `finishLoad()` afterwards to rebuild the list index.
   */
  loadMessage(input: TestMessageInput, options: InsertOptions = {}): string {
    return this.#insert(this.#allocateId(), input, null, options, false, false);
  }

  finishLoad(): void {
    this.#sorted = null;
    this.#historyId += 1;
  }

  /**
   * Adds and removes labels; records `labelRemoved` then `labelAdded` history (one record per
   * type, as Gmail does) for real changes only.
   */
  modifyMessage(id: string, change: { add?: string[]; remove?: string[] }): void {
    const message = this.#require(id);
    const added = (change.add ?? []).filter((label) => {
      this.#requireLabel(label);
      return !message.labelIds.has(label);
    });
    const removed = (change.remove ?? []).filter((label) => message.labelIds.has(label));
    if (added.length === 0 && removed.length === 0) return;
    for (const label of removed) message.labelIds.delete(label);
    if (removed.length) this.#record(message, { labelsRemoved: removed });
    for (const label of added) message.labelIds.add(label);
    if (added.length) this.#record(message, { labelsAdded: added });
  }

  /** Permanently deletes a message; records `messageDeleted`. */
  deleteMessage(id: string): void {
    const message = this.#require(id);
    this.#messages.delete(id);
    if (this.#sorted) {
      const index = this.#sortedIndex(message);
      if (this.#sorted[index] === message) this.#sorted.splice(index, 1);
    }
    this.#record(message, { deleted: true });
  }

  getMessage(id: string): FakeMessageSnapshot | null {
    const message = this.#messages.get(id);
    return message
      ? {
          id: message.id,
          threadId: message.threadId,
          labelIds: [...message.labelIds],
          internalDate: message.internalDate,
          historyId: message.historyId,
        }
      : null;
  }

  /** Raw RFC 5322 source, as `format=raw` returns it (decoded). */
  rawMessage(id: string): string {
    return this.#raw(this.#require(id));
  }

  // ---- Compose scenario controls ---------------------------------------------------------

  /** Drafts as Gmail's own clients show them, newest first. */
  draftList(): Array<{
    draftId: string;
    messageId: string;
    subject: string;
    rfcMessageId: string | null;
  }> {
    return [...this.#drafts.entries()].reverse().flatMap(([draftId, messageId]) => {
      const message = this.#messages.get(messageId);
      if (!message) return [];
      return [
        {
          draftId,
          messageId,
          subject: this.#searchFields(message).subject,
          rfcMessageId: message.rfcMessageId,
        },
      ];
    });
  }

  /** Sent copies of a message (by the Message-ID it was sent with or the one stored). */
  sentCopies(rfcMessageId: string): Array<{ providerMessageId: string; bcc: string[] }> {
    const wanted = rfcMessageId.toLowerCase();
    const copies: Array<{ providerMessageId: string; bcc: string[] }> = [];
    for (const message of this.#messages.values()) {
      if (!message.labelIds.has('SENT')) continue;
      const raw = this.#raw(message);
      const end = raw.search(/\r?\n\r?\n/);
      const headers = parseHeaders(end === -1 ? raw : raw.slice(0, end));
      const ids = [
        headerValue(headers, 'Message-ID'),
        headerValue(headers, 'X-Google-Original-Message-ID'),
      ];
      if (!ids.some((id) => id?.toLowerCase() === wanted)) continue;
      copies.push({ providerMessageId: message.id, bcc: headerAddresses(headers, 'Bcc') });
    }
    return copies;
  }

  /** What recipients received for a message (by the Message-ID sent or stored), or null. */
  delivery(rfcMessageId: string): FakeDelivery | null {
    const wanted = rfcMessageId.toLowerCase();
    return (
      this.#deliveries.find(
        (d) =>
          d.rfcMessageId.toLowerCase() === wanted || d.storedMessageId.toLowerCase() === wanted,
      ) ?? null
    );
  }

  /** Every delivery since the last reset, in order. */
  get deliveries(): readonly FakeDelivery[] {
    return this.#deliveries;
  }

  /** Deletes a draft as another client would; false when there is none. */
  discardDraft(draftId: string): boolean {
    return this.#deleteDraft(draftId).status === 204;
  }

  /** Deletes the draft whose message carries `rfcMessageId`, as another client would. */
  discardDraftByMessageId(rfcMessageId: string): boolean {
    const draft = this.draftList().find(
      (entry) => entry.rfcMessageId?.toLowerCase() === rfcMessageId.toLowerCase(),
    );
    return draft ? this.discardDraft(draft.draftId) : false;
  }

  /**
   * Edits a draft as another client would (drafts.update): its message gets a new ID and the
   * old one is deleted. Returns the new message ID.
   */
  editDraftElsewhere(draftId: string, input: TestMessageInput): string {
    const raw = new Uint8Array(Buffer.from(buildRawMessage(input), 'latin1'));
    const response = this.#updateDraft(draftId, raw, null);
    if (response.status !== 200) throw new Error(`No such draft: ${draftId}`);
    return this.#drafts.get(draftId)!;
  }

  /** The current message ID of a draft, or null. */
  draftMessageId(draftId: string): string | null {
    return this.#drafts.get(draftId) ?? null;
  }

  /** Largest raw message accepted (413 above); Gmail's API ceiling is 35 MB. */
  setMaxMessageBytes(bytes: number): void {
    this.#maxMessageBytes = bytes;
  }

  /** Sends allowed before 403 `dailyLimitExceeded`; null for no limit. */
  setDailySendLimit(limit: number | null): void {
    this.#dailySendLimit = limit;
  }

  /** `rfc822msgid:` searches that miss each newly sent message before it is indexed. */
  setSearchLag(searches: number): void {
    this.#searchLag = Math.max(0, searches);
  }

  /** Gmail replaces the Message-ID of sent mail (keeping ours as X-Google-Original-Message-ID). */
  setRewriteMessageIds(on: boolean): void {
    this.#rewriteMessageIds = on;
  }

  /** Off: recipients get the Bcc header too (a broken server; the Bcc checks must catch it). */
  setStripBccOnDelivery(on: boolean): void {
    this.#stripBccOnDelivery = on;
  }

  /** The account's send-as addresses (the primary one included). */
  setSendAs(entries: FakeSendAs[]): void {
    this.#sendAs = entries.map((entry) => ({ ...entry }));
  }

  /** Resumable upload sessions started since the last reset. */
  get uploadSessionCount(): number {
    return this.#nextSession;
  }

  /** Drafts created (`drafts.create`) so far. */
  get draftsCreated(): number {
    return this.#nextDraft;
  }

  // ---- HTTP ------------------------------------------------------------------------------

  handle(request: Request): Promise<Response> {
    return this.#dispatch(request, false);
  }

  async #dispatch(request: Request, batched: boolean): Promise<Response> {
    const url = new URL(request.url);
    if (`${url.origin}${url.pathname}` === GOOGLE_TOKEN_URL) return this.oauth.handleToken(request);
    if (!batched && this.people.handles(url)) return this.people.handle(request);
    const match = url.pathname.match(/\/gmail\/v1\/users\/([^/]+)\/(.*)$/);
    const path = match?.[2] ?? url.pathname;
    const bytes =
      request.method === 'GET' ? new Uint8Array() : new Uint8Array(await request.arrayBuffer());
    const text = Buffer.from(bytes).toString('latin1');
    let body: unknown;
    if (text && (request.headers.get('content-type') ?? '').includes('json')) {
      try {
        body = JSON.parse(Buffer.from(bytes).toString('utf8'));
      } catch {
        return gmailError(400, 'parseError', 'Invalid JSON');
      }
    }
    const upload = url.pathname.startsWith('/upload/');
    const entry: FakeRequest = {
      method: request.method,
      path,
      query: url.searchParams,
      batched,
      ...(upload ? { upload } : {}),
      ...(bytes.byteLength > 0 ? { bytes: bytes.byteLength } : {}),
      ...(body !== undefined ? { body } : {}),
    };
    this.requests.push(entry);
    if (this.requests.length > this.#options.requestLogLimit) this.requests.shift();

    const fault = this.#takeFault(entry);
    if (fault?.after) {
      // The request takes effect; only the response is lost.
      await this.#serve(request, url, match, path, text, body, batched, bytes);
      throw new TypeError('fetch failed');
    }
    if (fault) {
      if (fault.status === 0) throw new TypeError('fetch failed');
      return gmailError(
        fault.status,
        fault.reason ?? DEFAULT_REASONS[fault.status] ?? 'backendError',
        fault.message ?? 'Injected fault',
        fault.retryAfterSeconds !== undefined
          ? { 'retry-after': String(fault.retryAfterSeconds) }
          : {},
      );
    }

    // The batch envelope is free; each part counts (quota and concurrency).
    const envelope = url.pathname === '/batch/gmail/v1' && !batched;
    if (
      !envelope &&
      this.#concurrentRequests !== undefined &&
      this.#inFlight >= this.#concurrentRequests
    ) {
      this.throttled += 1;
      this.throttledConcurrent += 1;
      return gmailError(429, 'rateLimitExceeded', 'Too many concurrent requests for user.');
    }
    if (this.#quota && !envelope) {
      if (this.#overQuota(gmailQuotaUnits(request.method, path))) {
        this.throttled += 1;
        const quota = this.#quota;
        const hint =
          quota.retryHint && this.#penaltyUntil > 0
            ? `.  Retry after ${new Date(this.#penaltyUntil).toISOString()}`
            : '';
        const details = quota.limitName
          ? [
              {
                '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                reason: 'RATE_LIMIT_EXCEEDED',
                domain: 'googleapis.com',
                metadata: {
                  quota_limit: quota.limitName,
                  quota_limit_value: String(
                    Math.round((quota.unitsPerSecond * (quota.windowMs ?? 10_000)) / 1000),
                  ),
                },
              },
            ]
          : undefined;
        return gmailError(
          quota.status ?? 429,
          'rateLimitExceeded',
          `User-rate limit exceeded${hint}`,
          {},
          details,
        );
      }
    }
    if (envelope) return this.#serve(request, url, match, path, text, body, batched, bytes);
    this.#inFlight += 1;
    try {
      const latency = this.#latency?.(entry) ?? 0;
      if (latency > 0) await new Promise((resolve) => setTimeout(resolve, latency));
      return await this.#serve(request, url, match, path, text, body, batched, bytes);
    } finally {
      this.#inFlight -= 1;
    }
  }

  async #serve(
    request: Request,
    url: URL,
    match: RegExpMatchArray | null,
    path: string,
    text: string,
    body: unknown,
    batched: boolean,
    bytes: Uint8Array = new Uint8Array(),
  ): Promise<Response> {
    const auth = request.headers.get('authorization');
    if (
      !auth?.startsWith('Bearer ') ||
      (this.#accessToken && auth.slice(7) !== this.#accessToken)
    ) {
      return gmailError(401, 'authError', 'Invalid Credentials', {
        'www-authenticate': 'Bearer realm="https://accounts.google.com/"',
      });
    }
    if (url.pathname === '/batch/gmail/v1' && request.method === 'POST' && !batched) {
      return this.#batch(request, text, url.origin);
    }
    if (!match) return gmailError(404, 'notFound', 'Not Found');
    const user = decodeURIComponent(match[1] ?? '');
    if (user !== 'me' && user.toLowerCase() !== this.address.toLowerCase()) {
      return gmailError(403, 'forbidden', 'Delegation denied');
    }

    await Promise.resolve();
    const segments = path.split('/').map(decodeURIComponent);
    if (url.pathname.startsWith('/upload/')) {
      return this.#upload(request, url, segments, bytes, body);
    }
    if (this.push.handles(request.method, segments)) return this.push.handle(segments, body);
    const compose = this.#compose(request.method, segments, url.searchParams, body);
    if (compose) return compose;
    if (request.method === 'POST') return this.#post(segments, body);
    if (request.method === 'PATCH' && segments[0] === 'labels' && segments.length === 2) {
      return this.#patchLabelRequest(segments[1] ?? '', body);
    }
    if (request.method !== 'GET') return gmailError(405, 'methodNotAllowed', 'Unsupported method');
    const query = url.searchParams;
    switch (segments[0]) {
      case 'profile':
        return json(200, this.#profile());
      case 'labels':
        return segments[1] ? this.#getLabel(segments[1]) : json(200, { labels: this.#labelList() });
      case 'messages':
        if (segments.length === 1) return this.#listMessages(query);
        if (segments[2] === 'attachments' && segments[3]) {
          return this.#getAttachment(segments[1] ?? '', segments[3]);
        }
        return this.#getMessage(segments[1] ?? '', query);
      case 'threads':
        return this.#getThread(segments[1] ?? '', query);
      case 'history':
        return this.#listHistory(query);
      default:
        return gmailError(404, 'notFound', 'Not Found');
    }
  }

  // ---- Compose ---------------------------------------------------------------------------

  /** Draft, send and send-as routes on the API path; null for any other request. */
  #compose(
    method: string,
    segments: string[],
    query: URLSearchParams,
    body: unknown,
  ): Response | null {
    const [first, second, third] = segments;
    if (first === 'settings' && second === 'vacation' && third === undefined) {
      if (this.#vacationRefused) {
        return gmailError(403, 'insufficientPermissions', 'Request had insufficient scopes.');
      }
      if (method === 'GET') return json(200, { ...this.#vacation });
      if (method !== 'PUT') return gmailError(405, 'methodNotAllowed', 'Unsupported method');
      const input = (body ?? {}) as Record<string, unknown>;
      const start = Number(input.startTime ?? 0);
      const end = Number(input.endTime ?? 0);
      if (start > 0 && end > 0 && end <= start) {
        return gmailError(400, 'invalidArgument', 'End time must be after start time');
      }
      const known = [
        'enableAutoReply',
        'responseSubject',
        'responseBodyPlainText',
        'responseBodyHtml',
        'restrictToContacts',
        'restrictToDomain',
        'startTime',
        'endTime',
      ];
      // A PUT replaces the settings: fields it leaves out are cleared.
      this.#vacation = Object.fromEntries(
        known.filter((key) => input[key] !== undefined).map((key) => [key, input[key]]),
      );
      return json(200, { ...this.#vacation });
    }
    if (first === 'settings' && second === 'sendAs' && third === undefined) {
      if (method !== 'GET') return gmailError(405, 'methodNotAllowed', 'Unsupported method');
      return json(200, { sendAs: this.#sendAs.map((entry) => ({ ...entry })) });
    }
    if (first === 'messages' && second === 'send' && segments.length === 2) {
      if (method !== 'POST') return gmailError(405, 'methodNotAllowed', 'Unsupported method');
      const input = (body ?? {}) as { raw?: unknown; threadId?: unknown };
      const raw = rawOf(input.raw);
      return raw ? this.#sendRaw(raw, input.threadId) : missingRaw();
    }
    if (first !== 'drafts') return null;
    if (segments.length === 1) {
      if (method === 'GET') return this.#listDrafts(query);
      if (method !== 'POST') return gmailError(405, 'methodNotAllowed', 'Unsupported method');
      const message = ((body ?? {}) as { message?: { raw?: unknown; threadId?: unknown } }).message;
      const raw = rawOf(message?.raw);
      return raw ? this.#createDraft(raw, message?.threadId) : missingRaw();
    }
    if (second === 'send' && segments.length === 2) {
      if (method !== 'POST') return gmailError(405, 'methodNotAllowed', 'Unsupported method');
      const id = ((body ?? {}) as { id?: unknown }).id;
      if (typeof id !== 'string') return gmailError(400, 'invalidArgument', 'Draft id required');
      return this.#sendDraft(id);
    }
    if (segments.length !== 2 || !second) return gmailError(404, 'notFound', 'Not Found');
    switch (method) {
      case 'GET':
        return this.#getDraft(second, query.get('format') ?? 'full');
      case 'DELETE':
        return this.#deleteDraft(second);
      case 'PUT': {
        const message = ((body ?? {}) as { message?: { raw?: unknown; threadId?: unknown } })
          .message;
        const raw = rawOf(message?.raw);
        return raw ? this.#updateDraft(second, raw, message?.threadId) : missingRaw();
      }
      default:
        return gmailError(405, 'methodNotAllowed', 'Unsupported method');
    }
  }

  /** The upload endpoint: multipart uploads, resumable session starts and their chunks. */
  async #upload(
    request: Request,
    url: URL,
    segments: string[],
    bytes: Uint8Array,
    body: unknown,
  ): Promise<Response> {
    const sessionId = url.searchParams.get('upload_id');
    if (sessionId !== null) return this.#uploadChunk(request, sessionId, bytes);
    const target = uploadTarget(request.method, segments);
    if (!target) return gmailError(404, 'notFound', 'Not Found');
    switch (url.searchParams.get('uploadType')) {
      case 'multipart': {
        const parsed = parseMultipartRelated(request.headers.get('content-type') ?? '', bytes);
        if (!parsed) return gmailError(400, 'badRequest', 'Malformed multipart body');
        if (parsed.raw.byteLength > FAKE_MULTIPART_LIMIT) {
          return gmailError(400, 'badRequest', 'Media size exceeds the multipart upload size');
        }
        return this.#applyUpload(request.method, segments, parsed.metadata, parsed.raw);
      }
      case 'resumable': {
        const total = Number(request.headers.get('x-upload-content-length') ?? NaN);
        if (!Number.isInteger(total) || total <= 0) {
          return gmailError(400, 'badRequest', 'X-Upload-Content-Length required');
        }
        const id = `session${(this.#nextSession += 1)}`;
        this.#sessions.set(id, {
          id,
          method: request.method,
          segments,
          metadata: body ?? {},
          total,
          chunks: [],
          offset: 0,
        });
        const location = new URL(url);
        location.search = '';
        location.searchParams.set('uploadType', 'resumable');
        location.searchParams.set('upload_id', id);
        return new Response(null, { status: 200, headers: { location: location.toString() } });
      }
      default:
        return gmailError(400, 'badRequest', 'Unsupported uploadType');
    }
  }

  async #uploadChunk(request: Request, id: string, bytes: Uint8Array): Promise<Response> {
    const session = this.#sessions.get(id);
    if (!session) return gmailError(404, 'notFound', 'Upload session not found');
    if (request.method !== 'PUT') return gmailError(405, 'methodNotAllowed', 'Unsupported method');
    if (session.result) return json(session.result.status, session.result.body);
    const range = request.headers.get('content-range') ?? '';
    const incomplete = () =>
      new Response(null, {
        status: 308,
        headers: session.offset > 0 ? { range: `bytes=0-${session.offset - 1}` } : {},
      });
    if (/^bytes \*\/\d+$/.test(range)) return incomplete();
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
    if (!match) return gmailError(400, 'badRequest', 'Content-Range required');
    const [start, end, total] = [Number(match[1]), Number(match[2]), Number(match[3])];
    if (total !== session.total || end < start || end >= total) {
      return gmailError(400, 'badRequest', 'Invalid Content-Range');
    }
    if (end - start + 1 !== bytes.byteLength) {
      return gmailError(400, 'badRequest', 'Content-Range does not match the body');
    }
    // Out of order (a resend of what the session holds, or a gap): say where it stands.
    if (start !== session.offset) return incomplete();
    session.chunks.push(bytes);
    session.offset = end + 1;
    if (session.offset < session.total) return incomplete();
    const response = this.#applyUpload(
      session.method,
      session.segments,
      session.metadata,
      Buffer.concat(session.chunks),
    );
    session.chunks = [];
    session.result = { status: response.status, body: await response.clone().json() };
    return response;
  }

  #applyUpload(method: string, segments: string[], metadata: unknown, raw: Uint8Array): Response {
    const meta = (metadata ?? {}) as { threadId?: unknown; message?: { threadId?: unknown } };
    const target = uploadTarget(method, segments);
    if (target === 'create') return this.#createDraft(raw, meta.message?.threadId);
    if (target === 'update') return this.#updateDraft(segments[1]!, raw, meta.message?.threadId);
    if (target === 'send') return this.#sendRaw(raw, meta.threadId);
    return gmailError(404, 'notFound', 'Not Found');
  }

  /** The thread an uploaded message joins: Gmail's rules for `threadId` (headers or subject). */
  #threadFor(raw: string, threadId: unknown): string | null | Response {
    if (threadId === undefined || threadId === null || threadId === '') return null;
    if (typeof threadId !== 'string') return gmailError(400, 'invalidArgument', 'Invalid threadId');
    const thread = [...this.#messages.values()].filter((m) => m.threadId === threadId);
    if (thread.length === 0) return gmailError(404, 'notFound', 'Requested entity was not found.');
    const headers = parseHeaders(raw.slice(0, Math.max(0, raw.search(/\r?\n\r?\n/))) || raw);
    const parents = [
      ...(headerValue(headers, 'References')?.match(/<[^<>]+>/g) ?? []),
      ...(headerValue(headers, 'In-Reply-To')?.match(/<[^<>]+>/g) ?? []),
    ];
    const ids = new Set(thread.map((m) => m.rfcMessageId).filter(Boolean));
    const subject = normalizeSubject(headerValue(headers, 'Subject') ?? '');
    const subjects = new Set(thread.map((m) => normalizeSubject(this.#searchFields(m).subject)));
    return parents.some((id) => ids.has(id)) || subjects.has(subject) ? threadId : null;
  }

  #tooLarge(raw: Uint8Array): Response | null {
    return raw.byteLength > this.#maxMessageBytes
      ? gmailError(413, 'uploadTooLarge', 'Request payload size exceeds the limit')
      : null;
  }

  /** Stores an uploaded message under a new ID with `labelIds`; a Response when refused. */
  #store(raw: Uint8Array, threadId: unknown, labelIds: string[]): StoredMessage | Response {
    const tooLarge = this.#tooLarge(raw);
    if (tooLarge) return tooLarge;
    const text = Buffer.from(raw).toString('latin1');
    const thread = this.#threadFor(text, threadId);
    if (thread instanceof Response) return thread;
    const id = this.#allocateId();
    this.#insert(
      id,
      null,
      text,
      { labelIds, threadId: thread ?? id, internalDate: Date.now() },
      true,
      true,
    );
    return this.#require(id);
  }

  #draftJson(draftId: string, message: StoredMessage): Response {
    return json(200, {
      id: draftId,
      message: { id: message.id, threadId: message.threadId, labelIds: [...message.labelIds] },
    });
  }

  #createDraft(raw: Uint8Array, threadId: unknown): Response {
    const message = this.#store(raw, threadId, ['DRAFT']);
    if (message instanceof Response) return message;
    const draftId = `r${(1_000_000 + (this.#nextDraft += 1)).toString()}`;
    this.#drafts.set(draftId, message.id);
    return this.#draftJson(draftId, message);
  }

  #updateDraft(draftId: string, raw: Uint8Array, threadId: unknown): Response {
    const previous = this.#drafts.get(draftId);
    if (previous === undefined) {
      return gmailError(404, 'notFound', 'Requested entity was not found.');
    }
    const message = this.#store(raw, threadId, ['DRAFT']);
    if (message instanceof Response) return message;
    // The draft keeps its ID; its message is new and the old one is deleted.
    this.#drafts.set(draftId, message.id);
    if (this.#messages.has(previous)) this.deleteMessage(previous);
    return this.#draftJson(draftId, message);
  }

  #getDraft(draftId: string, format: string): Response {
    const messageId = this.#drafts.get(draftId);
    const message = messageId === undefined ? undefined : this.#messages.get(messageId);
    if (!message) return gmailError(404, 'notFound', 'Requested entity was not found.');
    return json(200, { id: draftId, message: this.#format(message, format, []) });
  }

  #deleteDraft(draftId: string): Response {
    const messageId = this.#drafts.get(draftId);
    if (messageId === undefined) {
      return gmailError(404, 'notFound', 'Requested entity was not found.');
    }
    this.#drafts.delete(draftId);
    if (this.#messages.has(messageId)) this.deleteMessage(messageId);
    return new Response(null, { status: 204 });
  }

  #listDrafts(query: URLSearchParams): Response {
    const maxResults = Math.min(500, Math.max(1, Number(query.get('maxResults') ?? 100) || 100));
    const offset = Number(query.get('pageToken') ?? 0) || 0;
    const all = [...this.#drafts.entries()].reverse();
    const page = all.slice(offset, offset + maxResults);
    return json(200, {
      ...(page.length
        ? {
            drafts: page.map(([id, messageId]) => ({
              id,
              message: { id: messageId, threadId: this.#messages.get(messageId)?.threadId ?? '' },
            })),
          }
        : {}),
      ...(offset + maxResults < all.length ? { nextPageToken: String(offset + maxResults) } : {}),
      resultSizeEstimate: page.length,
    });
  }

  /** Refuses a send over the daily limit or without recipients; null when it may go. */
  #refuseSend(raw: string): Response | null {
    if (this.#dailySendLimit !== null && this.sentCount >= this.#dailySendLimit) {
      return gmailError(403, 'dailyLimitExceeded', 'Daily user sending limit exceeded.');
    }
    const end = raw.search(/\r?\n\r?\n/);
    const headers = parseHeaders(end === -1 ? raw : raw.slice(0, end));
    if (!['To', 'Cc', 'Bcc'].some((name) => headerAddresses(headers, name).length > 0)) {
      return gmailError(400, 'invalidArgument', 'Recipient address required');
    }
    return null;
  }

  #sendDraft(draftId: string): Response {
    const messageId = this.#drafts.get(draftId);
    const message = messageId === undefined ? undefined : this.#messages.get(messageId);
    if (!message) return gmailError(404, 'notFound', 'Requested entity was not found.');
    const refused = this.#refuseSend(this.#raw(message));
    if (refused) return refused;
    this.#drafts.delete(draftId);
    this.modifyMessage(message.id, { add: ['SENT'], remove: ['DRAFT'] });
    this.#delivered(message);
    return json(200, {
      id: message.id,
      threadId: message.threadId,
      labelIds: [...message.labelIds],
    });
  }

  #sendRaw(raw: Uint8Array, threadId: unknown): Response {
    const refused = this.#refuseSend(Buffer.from(raw).toString('latin1'));
    if (refused) return refused;
    const message = this.#store(raw, threadId, ['SENT']);
    if (message instanceof Response) return message;
    this.#delivered(message);
    return json(200, {
      id: message.id,
      threadId: message.threadId,
      labelIds: [...message.labelIds],
    });
  }

  /**
   * A sent message leaves: recipients get it without the Bcc header, the Sent copy keeps it.
   * With rewriting on, Gmail's own Message-ID replaces ours (kept as
   * `X-Google-Original-Message-ID`); with search lag, `rfc822msgid:` misses it for a while.
   */
  #delivered(message: StoredMessage): void {
    this.sentCount += 1;
    let raw = this.#raw(message);
    const original = message.rfcMessageId ?? '';
    if (this.#rewriteMessageIds && original) {
      const rewritten = `<CAfake${message.id}.${this.sentCount}@mail.gmail.com>`;
      raw = raw.replace(
        /^Message-ID:[^\r\n]*(\r?\n[ \t][^\r\n]*)*/im,
        `Message-ID: ${rewritten}\r\nX-Google-Original-Message-ID: ${original}`,
      );
      message.raw = raw;
      delete message.tree;
      delete message.search;
      delete message.snippet;
      message.rfcMessageId = rewritten;
      if (!this.#threadByRfcId.has(rewritten)) this.#threadByRfcId.set(rewritten, message.threadId);
    }
    if (this.#searchLag > 0) message.searchLag = this.#searchLag;
    const end = raw.search(/\r?\n\r?\n/);
    const headers = parseHeaders(end === -1 ? raw : raw.slice(0, end));
    const to = headerAddresses(headers, 'To');
    const cc = headerAddresses(headers, 'Cc');
    const bcc = headerAddresses(headers, 'Bcc');
    // The copy recipients get: Gmail removes the Bcc header (unless told to misbehave).
    const delivered = this.#stripBccOnDelivery
      ? headers.filter((h) => h.name.toLowerCase() !== 'bcc')
      : headers;
    this.#deliveries.push({
      rfcMessageId: original,
      storedMessageId: message.rfcMessageId ?? original,
      to,
      cc,
      bccHeader: delivered.some((h) => h.name.toLowerCase() === 'bcc'),
      envelope: [...new Set([...to, ...cc, ...bcc])],
      messageId: message.id,
    });
  }

  // ---- Writes ----------------------------------------------------------------------------

  #post(segments: string[], body: unknown): Response {
    if (segments[0] === 'labels' && segments.length === 1) return this.#createLabelRequest(body);
    if (segments[0] !== 'messages') return gmailError(404, 'notFound', 'Not Found');
    const input = (body ?? {}) as {
      ids?: unknown;
      addLabelIds?: unknown;
      removeLabelIds?: unknown;
    };
    const labels = (value: unknown): string[] | null =>
      value === undefined
        ? []
        : Array.isArray(value) && value.every((v) => typeof v === 'string')
          ? value
          : null;
    const add = labels(input.addLabelIds);
    const remove = labels(input.removeLabelIds);
    if (segments.length === 2 && segments[1] === 'batchModify') {
      const ids = input.ids;
      if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => typeof id === 'string')) {
        return gmailError(400, 'invalidArgument', 'ids required');
      }
      if (ids.length > 1000) {
        return gmailError(400, 'invalidArgument', 'Too many ids: at most 1000 per request');
      }
      if (!add || !remove) return gmailError(400, 'invalidArgument', 'Invalid label list');
      if (add.length === 0 && remove.length === 0) {
        return gmailError(400, 'invalidArgument', 'No label changes specified');
      }
      const invalid = this.#invalidLabel([...add, ...remove]);
      if (invalid) return invalid;
      // Atomic, like the real call: an unknown message fails the whole request.
      if (ids.some((id) => !this.#messages.has(id))) {
        return gmailError(404, 'notFound', 'Requested entity was not found.');
      }
      for (const id of new Set(ids)) this.modifyMessage(id, { add, remove });
      return new Response(null, { status: 204 });
    }
    const id = segments[1] ?? '';
    const action = segments[2];
    if (segments.length !== 3 || !action) return gmailError(404, 'notFound', 'Not Found');
    if (!this.#messages.has(id)) {
      return gmailError(404, 'notFound', 'Requested entity was not found.');
    }
    switch (action) {
      case 'modify': {
        if (!add || !remove) return gmailError(400, 'invalidArgument', 'Invalid label list');
        const invalid = this.#invalidLabel([...add, ...remove]);
        if (invalid) return invalid;
        this.modifyMessage(id, { add, remove });
        break;
      }
      case 'trash':
        this.modifyMessage(id, { add: ['TRASH'], remove: ['INBOX'] });
        break;
      case 'untrash':
        this.modifyMessage(id, { remove: ['TRASH'] });
        break;
      default:
        return gmailError(404, 'notFound', 'Not Found');
    }
    const message = this.#require(id);
    return json(200, { id, threadId: message.threadId, labelIds: [...message.labelIds] });
  }

  #invalidLabel(ids: string[]): Response | null {
    const unknown = ids.find((id) => !this.#labels.has(id));
    return unknown ? gmailError(400, 'invalidArgument', 'Invalid label') : null;
  }

  /** The multipart/mixed HTTP batch endpoint: each part is dispatched as its own request. */
  async #batch(request: Request, text: string, origin: string): Promise<Response> {
    const boundary = /boundary="?([^";]+)"?/i.exec(request.headers.get('content-type') ?? '')?.[1];
    if (!boundary) return gmailError(400, 'invalidArgument', 'Missing multipart boundary');
    const parts = text
      .split(`--${boundary}`)
      .map((chunk) => chunk.replace(/^\r?\n/, ''))
      .filter((chunk) => chunk.trim() && !chunk.startsWith('--'));
    if (parts.length > 100) {
      return gmailError(400, 'invalidArgument', 'Too many requests in batch: at most 100');
    }
    const out = `batch_fake_${(this.#batchCounter += 1)}`;
    // Parts run in parallel, as Gmail runs them (each holds its own concurrency slot).
    const responses = await Promise.all(
      parts.map((part) => this.#batchPart(request, part, origin, out)),
    );
    return new Response(`${responses.join('\r\n')}\r\n--${out}--\r\n`, {
      status: 200,
      headers: { 'content-type': `multipart/mixed; boundary=${out}` },
    });
  }

  /** One part of a batch, dispatched as its own request; its multipart response section. */
  async #batchPart(request: Request, part: string, origin: string, out: string): Promise<string> {
    const [outerHead = '', ...rest] = part.split(/\r?\n\r?\n/);
    const contentId = /content-id:\s*<([^>]+)>/i.exec(outerHead)?.[1] ?? '';
    const [innerHead = '', ...bodyChunks] = rest.join('\r\n\r\n').split(/\r?\n\r?\n/);
    const [requestLine = '', ...headerLines] = innerHead.split(/\r?\n/);
    const [method = 'GET', target = '/'] = requestLine.split(' ');
    const headers = new Headers({ authorization: request.headers.get('authorization') ?? '' });
    for (const line of headerLines) {
      const colon = line.indexOf(':');
      if (colon > 0) headers.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
    }
    const body = bodyChunks.join('\r\n\r\n').trim();
    const sub = new Request(`${origin}${target}`, {
      method,
      headers,
      ...(method === 'POST' && body ? { body } : {}),
    });
    let response: Response;
    try {
      response = await this.#dispatch(sub, true);
    } catch {
      response = gmailError(503, 'backendError', 'Backend Error');
    }
    const responseText = await response.text();
    const retryAfter = response.headers.get('retry-after');
    return [
      `--${out}`,
      'Content-Type: application/http',
      `Content-ID: <response-${contentId}>`,
      '',
      `HTTP/1.1 ${response.status} ${response.statusText || 'Status'}`,
      'Content-Type: application/json; charset=UTF-8',
      ...(retryAfter ? [`Retry-After: ${retryAfter}`] : []),
      '',
      responseText,
    ].join('\r\n');
  }

  /** Spends `units` unless that would exceed the moving-window limit (or a penalty runs). */
  #overQuota(units: number): boolean {
    const quota = this.#quota!;
    const now = (quota.now ?? Date.now)();
    if (now < this.#penaltyUntil) return true;
    const windowMs = quota.windowMs ?? 10_000;
    this.#spent = this.#spent.filter((entry) => entry.at > now - windowMs);
    const used = this.#spent.reduce((sum, entry) => sum + entry.units, 0);
    let over = used + units > (quota.unitsPerSecond * windowMs) / 1000;
    if (!over && quota.burstUnitsPerSecond !== undefined) {
      const lastSecond = this.#spent
        .filter((entry) => entry.at > now - 1000)
        .reduce((sum, entry) => sum + entry.units, 0);
      over = lastSecond + units > quota.burstUnitsPerSecond;
    }
    if (over) {
      if (quota.penaltyMs) {
        this.#penaltyUntil = now + quota.penaltyMs;
        this.penalties += 1;
      }
      return true;
    }
    this.#spent.push({ at: now, units });
    return false;
  }

  #takeFault(request: FakeRequest): Fault | null {
    const fault = this.#faults.find((candidate) => {
      if (candidate.remaining <= 0) return false;
      const { match } = candidate;
      if (match === undefined) return true;
      if (typeof match === 'string') return request.path.includes(match);
      if (match instanceof RegExp) {
        return match.test(`${request.method} ${request.path}?${request.query.toString()}`);
      }
      return match(request);
    });
    if (!fault) return null;
    fault.remaining -= 1;
    this.#faults = this.#faults.filter((candidate) => candidate.remaining > 0);
    return fault;
  }

  #profile(): GmailProfile {
    return {
      emailAddress: this.address,
      messagesTotal: this.#messages.size,
      threadsTotal: new Set([...this.#messages.values()].map((m) => m.threadId)).size,
      historyId: String(this.#historyId),
    };
  }

  #labelList(): GmailLabel[] {
    return [...this.#labels.values()].map((label) => ({
      id: label.id,
      name: label.name,
      type: label.type,
      ...(label.type === 'user'
        ? { messageListVisibility: 'show', labelListVisibility: 'labelShow' }
        : {}),
      ...(label.color ? { color: label.color } : {}),
    }));
  }

  /** `labels.create`: a user label named `name` (nested names use `/`, as Gmail shows them). */
  #createLabelRequest(body: unknown): Response {
    const name = (body as { name?: unknown } | null)?.name;
    if (typeof name !== 'string' || name.trim() === '') {
      return gmailError(400, 'invalidArgument', 'Invalid label name');
    }
    if (this.labelIdByName(name) !== null) {
      return gmailError(409, 'duplicate', 'Label name exists or conflicts');
    }
    const id = this.createLabel(name);
    this.labelRequests.push({ method: 'POST', id, name });
    return json(
      200,
      this.#labelList().find((label) => label.id === id),
    );
  }

  /** `labels.patch` with a new name: user labels only; a taken name (any case) is 409. */
  #patchLabelRequest(id: string, body: unknown): Response {
    const label = this.#labels.get(id);
    if (!label) return gmailError(404, 'notFound', 'Requested entity was not found.');
    const name = (body as { name?: unknown } | null)?.name;
    if (name === undefined)
      return json(
        200,
        this.#labelList().find((entry) => entry.id === id),
      );
    if (typeof name !== 'string' || name.trim() === '') {
      return gmailError(400, 'invalidArgument', 'Invalid label name');
    }
    if (label.type === 'system') return gmailError(400, 'invalidArgument', 'Invalid label');
    const other = this.labelIdByName(name);
    if (other !== null && other !== id) {
      return gmailError(409, 'duplicate', 'Label name exists or conflicts');
    }
    label.name = name;
    this.labelRequests.push({ method: 'PATCH', id, name });
    return json(
      200,
      this.#labelList().find((entry) => entry.id === id),
    );
  }

  #getLabel(id: string): Response {
    const label = this.#labelList().find((candidate) => candidate.id === id);
    if (!label) return gmailError(404, 'notFound', 'Requested entity was not found.');
    let total = 0;
    let unread = 0;
    const threads = new Set<string>();
    const unreadThreads = new Set<string>();
    for (const message of this.#messages.values()) {
      if (!message.labelIds.has(id)) continue;
      total += 1;
      threads.add(message.threadId);
      if (message.labelIds.has('UNREAD')) {
        unread += 1;
        unreadThreads.add(message.threadId);
      }
    }
    return json(200, {
      ...label,
      messagesTotal: total,
      messagesUnread: unread,
      threadsTotal: threads.size,
      threadsUnread: unreadThreads.size,
    });
  }

  #listMessages(query: URLSearchParams): Response {
    const maxResults = Math.min(500, Math.max(1, Number(query.get('maxResults') ?? 100) || 100));
    const labelIds = query.getAll('labelIds');
    const includeSpamTrash = query.get('includeSpamTrash') === 'true';
    const predicate = this.#predicate(query.get('q') ?? '', labelIds, includeSpamTrash);
    const sorted = this.#sortedMessages();
    let start = 0;
    const token = query.get('pageToken');
    if (token) {
      const [date, id] = Buffer.from(token, 'base64url').toString('utf8').split(':');
      const bound = { internalDate: Number(date), id: id ?? '' } as StoredMessage;
      start = this.#upperBound(bound);
    }
    const page: GmailMessageRef[] = [];
    let last: StoredMessage | null = null;
    let more = false;
    for (let i = start; i < sorted.length; i += 1) {
      const message = sorted[i] as StoredMessage;
      if (!predicate(message)) continue;
      if (page.length === maxResults) {
        more = true;
        break;
      }
      page.push({ id: message.id, threadId: message.threadId });
      last = message;
    }
    if (/rfc822msgid:/i.test(query.get('q') ?? '')) {
      for (const message of this.#messages.values()) {
        if (message.searchLag) message.searchLag -= 1;
      }
    }
    return json(200, {
      ...(page.length ? { messages: page } : {}),
      ...(more && last
        ? {
            nextPageToken: Buffer.from(`${last.internalDate}:${last.id}`).toString('base64url'),
          }
        : {}),
      resultSizeEstimate: page.length,
    });
  }

  #getMessage(id: string, query: URLSearchParams): Response {
    const message = this.#messages.get(id);
    if (!message) return gmailError(404, 'notFound', 'Requested entity was not found.');
    return json(
      200,
      this.#format(message, query.get('format') ?? 'full', query.getAll('metadataHeaders')),
    );
  }

  #getThread(id: string, query: URLSearchParams): Response {
    const messages = [...this.#messages.values()]
      .filter((message) => message.threadId === id)
      .sort((a, b) => a.internalDate - b.internalDate);
    if (messages.length === 0)
      return gmailError(404, 'notFound', 'Requested entity was not found.');
    const format = query.get('format') ?? 'full';
    const headers = query.getAll('metadataHeaders');
    return json(200, {
      id,
      historyId: String(Math.max(...messages.map((message) => message.historyId))),
      messages: messages.map((message) => this.#format(message, format, headers)),
    });
  }

  #getAttachment(messageId: string, attachmentId: string): Response {
    const message = this.#messages.get(messageId);
    const [owner, partId] = Buffer.from(attachmentId.replace(/^ANG/, ''), 'base64url')
      .toString('utf8')
      .split('/');
    const node =
      message && owner === messageId ? findNode(this.#tree(message), partId ?? '') : null;
    if (!node || !attachmentId.startsWith('ANG')) {
      return gmailError(400, 'invalidArgument', 'Invalid attachment token');
    }
    return json(200, {
      size: node.content.byteLength,
      data: Buffer.from(node.content).toString('base64url'),
    });
  }

  #listHistory(query: URLSearchParams): Response {
    const startParam = query.get('startHistoryId');
    if (!startParam || !/^\d+$/.test(startParam)) {
      return gmailError(400, 'invalidArgument', 'Invalid startHistoryId');
    }
    const start = Number(startParam);
    if (start < this.#minHistoryId) {
      return gmailError(404, 'notFound', 'Requested entity was not found.');
    }
    const maxResults = Math.min(500, Math.max(1, Number(query.get('maxResults') ?? 100) || 100));
    const types = query.getAll('historyTypes') as HistoryType[];
    const labelId = query.get('labelId');
    const after = Math.max(start, Number(query.get('pageToken') ?? 0));
    const page: GmailHistoryRecord[] = [];
    let more = false;
    let lastId = after;
    for (const stored of this.#history) {
      if (stored.id <= after) continue;
      const record = this.#historyRecord(stored, types, labelId);
      if (!record) continue;
      if (page.length === maxResults) {
        more = true;
        break;
      }
      page.push(record);
      lastId = stored.id;
    }
    return json(200, {
      ...(page.length ? { history: page } : {}),
      ...(more ? { nextPageToken: String(lastId) } : {}),
      historyId: String(this.#historyId),
    });
  }

  #historyRecord(
    stored: StoredHistory,
    types: HistoryType[],
    labelId: string | null,
  ): GmailHistoryRecord | null {
    if (
      labelId &&
      !stored.labelIds.includes(labelId) &&
      !stored.labelsAdded?.includes(labelId) &&
      !stored.labelsRemoved?.includes(labelId)
    ) {
      return null;
    }
    const message = { id: stored.messageId, threadId: stored.threadId, labelIds: stored.labelIds };
    const wanted = (type: HistoryType) => types.length === 0 || types.includes(type);
    const record: GmailHistoryRecord = {
      id: String(stored.id),
      messages: [{ id: stored.messageId, threadId: stored.threadId }],
    };
    let any = false;
    if (stored.added && wanted('messageAdded')) {
      record.messagesAdded = [{ message }];
      any = true;
    }
    if (stored.deleted && wanted('messageDeleted')) {
      record.messagesDeleted = [{ message }];
      any = true;
    }
    if (stored.labelsAdded && wanted('labelAdded')) {
      record.labelsAdded = [{ message, labelIds: stored.labelsAdded }];
      any = true;
    }
    if (stored.labelsRemoved && wanted('labelRemoved')) {
      record.labelsRemoved = [{ message, labelIds: stored.labelsRemoved }];
      any = true;
    }
    return any ? record : null;
  }

  // ---- Internals -------------------------------------------------------------------------

  #allocateId(): string {
    this.#nextMessage += 1;
    // Gmail IDs are 16 hex digits; a fixed width keeps string order equal to insertion order.
    return (0x18c0000000000000n + BigInt(this.#nextMessage)).toString(16);
  }

  #require(id: string): StoredMessage {
    const message = this.#messages.get(id);
    if (!message) throw new Error(`No such message: ${id}`);
    return message;
  }

  #requireLabel(id: string): void {
    if (!this.#labels.has(id)) throw new Error(`No such label: ${id}`);
  }

  #insert(
    id: string,
    input: TestMessageInput | null,
    raw: string | null,
    options: InsertOptions,
    cache: boolean,
    recordHistory: boolean,
  ): string {
    const labelIds = new Set(options.labelIds ?? ['INBOX', 'UNREAD']);
    for (const label of labelIds) this.#requireLabel(label);
    let rfcMessageId: string | null;
    let parents: string[];
    let date: number;
    let tree: MimeNode | undefined;
    if (input) {
      rfcMessageId = input.messageId ?? null;
      parents = [...(input.references ?? []), ...(input.inReplyTo ? [input.inReplyTo] : [])];
      date = input.date.getTime();
    } else {
      tree = parseMimeTree(raw ?? '');
      rfcMessageId = headerValue(tree.headers, 'Message-ID');
      parents = [
        ...(headerValue(tree.headers, 'References')?.match(/<[^<>]+>/g) ?? []),
        ...(headerValue(tree.headers, 'In-Reply-To')?.match(/<[^<>]+>/g) ?? []),
      ];
      date = Date.parse(headerValue(tree.headers, 'Date') ?? '') || Date.now();
    }
    const internalDate =
      options.internalDate === undefined ? date : new Date(options.internalDate).getTime();
    const threadId =
      options.threadId ??
      parents.map((parent) => this.#threadByRfcId.get(parent)).find(Boolean) ??
      id;
    const message: StoredMessage = {
      id,
      threadId,
      labelIds,
      internalDate,
      historyId: this.#historyId,
      rfcMessageId,
      input,
      raw,
      cache,
      ...(tree ? { tree } : {}),
    };
    this.#messages.set(id, message);
    if (rfcMessageId && !this.#threadByRfcId.has(rfcMessageId)) {
      this.#threadByRfcId.set(rfcMessageId, threadId);
    }
    // Bulk loads rebuild the index once (in `finishLoad` or the next list) instead of splicing.
    if (!recordHistory) this.#sorted = null;
    else if (this.#sorted) this.#sorted.splice(this.#sortedIndex(message), 0, message);
    if (recordHistory) this.#record(message, { added: true });
    return id;
  }

  #record(
    message: StoredMessage,
    change: Pick<StoredHistory, 'added' | 'deleted' | 'labelsAdded' | 'labelsRemoved'>,
  ): void {
    this.#historyId += 1;
    message.historyId = this.#historyId;
    this.#history.push({
      id: this.#historyId,
      messageId: message.id,
      threadId: message.threadId,
      labelIds: [...message.labelIds],
      ...change,
    });
    if (this.#history.length > this.#options.historyLimit) {
      const dropped = this.#history.splice(0, Math.ceil(this.#options.historyLimit / 2));
      this.#minHistoryId = dropped.at(-1)?.id ?? this.#minHistoryId;
    }
  }

  #sortedMessages(): StoredMessage[] {
    if (!this.#sorted) this.#sorted = [...this.#messages.values()].sort(compareMessages);
    return this.#sorted;
  }

  /** First index whose message sorts at or after `message`. */
  #sortedIndex(message: StoredMessage): number {
    const sorted = this.#sortedMessages();
    let low = 0;
    let high = sorted.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (compareMessages(sorted[mid] as StoredMessage, message) < 0) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  /** First index whose message sorts strictly after `bound`. */
  #upperBound(bound: StoredMessage): number {
    const sorted = this.#sortedMessages();
    let low = 0;
    let high = sorted.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (compareMessages(sorted[mid] as StoredMessage, bound) <= 0) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  #raw(message: StoredMessage): string {
    if (message.raw !== null) return message.raw;
    const raw = buildRawMessage(message.input as TestMessageInput);
    if (message.cache) message.raw = raw;
    return raw;
  }

  #tree(message: StoredMessage): MimeNode {
    if (message.tree) return message.tree;
    const tree = parseMimeTree(this.#raw(message));
    if (message.cache) message.tree = tree;
    return tree;
  }

  #searchFields(message: StoredMessage): NonNullable<StoredMessage['search']> {
    if (message.search) return message.search;
    let fields: NonNullable<StoredMessage['search']>;
    const input = message.input;
    if (input) {
      fields = {
        subject: input.subject,
        from: formatAddress(input.from),
        to: [...input.to, ...(input.cc ?? [])].map(formatAddress).join(', '),
        text: input.text ?? (input.html ?? '').replace(/<[^>]*>/g, ' '),
        hasAttachment: (input.attachments?.length ?? 0) > 0,
      };
    } else {
      const tree = this.#tree(message);
      const headers = tree.headers;
      let hasAttachment = false;
      const walk = (node: MimeNode) => {
        if (node.filename) hasAttachment = true;
        node.children.forEach(walk);
      };
      walk(tree);
      fields = {
        subject: headerValue(headers, 'Subject') ?? '',
        from: headerValue(headers, 'From') ?? '',
        to: [headerValue(headers, 'To'), headerValue(headers, 'Cc')].filter(Boolean).join(', '),
        text: plainText(tree),
        hasAttachment,
      };
    }
    if (message.cache) message.search = fields;
    return fields;
  }

  #snippet(message: StoredMessage): string {
    if (message.snippet !== undefined) return message.snippet;
    const snippet = escapeSnippet(
      this.#searchFields(message).text.replace(/\s+/g, ' ').trim().slice(0, 200),
    );
    if (message.cache) message.snippet = snippet;
    return snippet;
  }

  #format(message: StoredMessage, format: string, metadataHeaders: string[]): GmailMessage {
    const raw = this.#raw(message);
    const base: GmailMessage = {
      id: message.id,
      threadId: message.threadId,
      labelIds: [...message.labelIds],
      snippet: this.#snippet(message),
      historyId: String(message.historyId),
      internalDate: String(message.internalDate),
      sizeEstimate: Buffer.byteLength(raw),
    };
    switch (format) {
      case 'minimal':
        return base;
      case 'raw':
        return { ...base, raw: Buffer.from(raw).toString('base64url') };
      case 'metadata': {
        const headerEnd = raw.search(/\r?\n\r?\n/);
        const headers = parseHeaders(headerEnd === -1 ? raw : raw.slice(0, headerEnd));
        const wanted = new Set(metadataHeaders.map((name) => name.toLowerCase()));
        return {
          ...base,
          payload: {
            partId: '',
            mimeType:
              headerValue(headers, 'Content-Type')?.split(';')[0]?.trim().toLowerCase() ??
              'text/plain',
            filename: '',
            headers: wanted.size
              ? headers.filter((h) => wanted.has(h.name.toLowerCase()))
              : headers,
            body: { size: 0 },
          },
        };
      }
      default:
        return {
          ...base,
          payload: toGmailPayload(
            this.#tree(message),
            (partId) => `ANG${Buffer.from(`${message.id}/${partId}`).toString('base64url')}`,
          ),
        };
    }
  }

  /** Builds the filter for `messages.list`: `labelIds` (all required), `q`, spam/trash rules. */
  #predicate(
    q: string,
    labelIds: string[],
    includeSpamTrash: boolean,
  ): (message: StoredMessage) => boolean {
    const required = [...labelIds];
    const excluded: string[] = [];
    const checks: Array<(message: StoredMessage) => boolean> = [];
    let spamTrashAllowed =
      includeSpamTrash || labelIds.includes('SPAM') || labelIds.includes('TRASH');
    let impossible = false;
    const IN: Record<string, string> = {
      inbox: 'INBOX',
      sent: 'SENT',
      drafts: 'DRAFT',
      draft: 'DRAFT',
      trash: 'TRASH',
      spam: 'SPAM',
      starred: 'STARRED',
      important: 'IMPORTANT',
    };
    for (const rawToken of tokenize(q)) {
      const negate = rawToken.startsWith('-');
      const token = negate ? rawToken.slice(1) : rawToken;
      const colon = token.indexOf(':');
      const key = colon > 0 ? token.slice(0, colon).toLowerCase() : '';
      const value = colon > 0 ? token.slice(colon + 1) : token;
      const lower = value.toLowerCase();
      let check: ((message: StoredMessage) => boolean) | null = null;
      switch (key) {
        case 'after':
        case 'newer': {
          const time = parseDateTerm(value);
          if (time !== null) check = (m) => m.internalDate >= time;
          break;
        }
        case 'before':
        case 'older': {
          const time = parseDateTerm(value);
          if (time !== null) check = (m) => m.internalDate < time;
          break;
        }
        case 'in':
          if (lower === 'anywhere') {
            spamTrashAllowed = true;
            continue;
          }
          if (IN[lower]) {
            const label = IN[lower];
            if (label === 'SPAM' || label === 'TRASH') spamTrashAllowed = true;
            check = (m) => m.labelIds.has(label);
          }
          break;
        case 'label': {
          const label =
            this.labelIdByName(value) ?? this.labelIdByName(value.replace(/-/g, '/')) ?? null;
          if (label === 'SPAM' || label === 'TRASH') spamTrashAllowed = true;
          check = label ? (m) => m.labelIds.has(label) : () => false;
          break;
        }
        case 'category': {
          const label = `CATEGORY_${value.toUpperCase()}`;
          check = (m) => m.labelIds.has(label);
          break;
        }
        case 'is':
          if (lower === 'unread') check = (m) => m.labelIds.has('UNREAD');
          else if (lower === 'read') check = (m) => !m.labelIds.has('UNREAD');
          else if (IN[lower]) {
            const label = IN[lower];
            check = (m) => m.labelIds.has(label);
          }
          break;
        case 'has':
          if (lower === 'attachment') check = (m) => this.#searchFields(m).hasAttachment;
          break;
        case 'from':
          check = (m) => this.#searchFields(m).from.toLowerCase().includes(lower);
          break;
        case 'to':
          check = (m) => this.#searchFields(m).to.toLowerCase().includes(lower);
          break;
        case 'subject':
          check = (m) => this.#searchFields(m).subject.toLowerCase().includes(lower);
          break;
        case 'rfc822msgid':
          // A message still being indexed (`searchLag`) is not found yet.
          check = (m) => !m.searchLag && (m.rfcMessageId?.toLowerCase().includes(lower) ?? false);
          break;
        default: {
          const term = token.toLowerCase();
          check = (m) => {
            const f = this.#searchFields(m);
            return `${f.subject}\n${f.from}\n${f.to}\n${f.text}`.toLowerCase().includes(term);
          };
        }
      }
      if (!check) {
        impossible = !negate;
        continue;
      }
      const positive = check;
      checks.push(negate ? (m) => !positive(m) : positive);
    }
    if (!spamTrashAllowed) excluded.push('SPAM', 'TRASH');
    if (impossible) return () => false;
    return (message) =>
      required.every((label) => message.labelIds.has(label)) &&
      !excluded.some((label) => message.labelIds.has(label)) &&
      checks.every((check) => check(message));
  }
}

export { populateLargeMailbox } from './fake-mailbox.ts';
export type { LargeMailboxOptions, LargeMailboxSummary } from './fake-mailbox.ts';
export { createGmailScenarioDriver } from './driver.ts';
