// SPDX-License-Identifier: AGPL-3.0-only

// The provider adapter interface: one implementation each for Gmail, Microsoft Graph and IMAP.
// Every adapter reads; writes (`applyChanges`, `getWriteState`) and compose (drafts, sending,
// identities) are optional methods, present where the adapter implements them. Adapters never
// touch the database; the sync engine and write-back job in @cophrase/mail map their normalized
// input and output onto mail tables.
import type {
  Address,
  AutoReply,
  AutoReplySupport,
  CalendarMethod,
  ContactFields,
  DraftFailureCode,
  DraftKind,
  MailboxCapabilities,
  MailProvider,
  ProviderContact,
  SystemLabel,
} from '@cophrase/contracts';

/** A provider label (Gmail) or folder (Graph, IMAP), normalized. */
export interface ProviderFolder {
  /** Gmail label ID, Graph folder immutable ID, or IMAP mailbox path. */
  providerId: string;
  name: string;
  /** Provider ID of the parent folder or label, for nesting. */
  parentProviderId: string | null;
  type: 'system' | 'user';
  systemId: SystemLabel | null;
  /** True for exclusive folders (IMAP, Graph); false for Gmail labels. */
  isFolder: boolean;
  /** IMAP only: changes when the folder's UIDs are reset. */
  uidValidity?: string;
  color?: string | null;
  /** Provider-reported counts, when cheap to get (Gmail labels.get). */
  counts?: { total: number; unread: number };
}

/** Where a message sits: one entry per folder or label carrying it. */
export interface ProviderPlacement {
  folderProviderId: string;
  /** IMAP only: the message's UID in this folder. */
  uid?: string;
}

export interface ProviderAttachment {
  /** Opaque provider reference passed back to `getAttachment`. */
  providerRef: string;
  filename: string;
  mimeType: string;
  size: number;
  contentId: string | null;
  inline: boolean;
}

/** A message's metadata, enough to build thread lists without the body. */
export interface ProviderMessage {
  /** Gmail ID, Graph immutable ID, or IMAP Message-ID (or its fallback hash). Unique per mailbox. */
  providerMessageId: string;
  /** Gmail threadId, Graph conversationId, or the IMAP root Message-ID key. */
  providerThreadId: string;
  /** RFC 5322 Message-ID header, when present. */
  rfcMessageId: string | null;
  inReplyTo: string | null;
  references: string[];
  from: Address | null;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  replyTo: Address[];
  subject: string;
  snippet: string;
  internalDate: Date;
  unread: boolean;
  starred: boolean;
  draft: boolean;
  placements: ProviderPlacement[];
  attachments: ProviderAttachment[];
  /**
   * How much `attachments` covers. Omitted: all of them. `files`: inline parts are not known
   * here (Graph reports them only through the body; see `listAttachments`), so stored ones stay.
   * `unread`: the message has attachments the provider refused to list; stored ones stay.
   */
  attachmentCoverage?: 'files' | 'unread';
  sizeEstimate: number | null;
  /** Gmail history ID or other provider version marker, if any. */
  providerVersion: string | null;
  /**
   * The message's `CAPTURED_HEADERS`, top-most first and repeats kept (`Authentication-Results`
   * and `DKIM-Signature` occur more than once). Omitted when the call did not fetch headers
   * (the stored values are then kept).
   */
  capturedHeaders?: CapturedHeader[];
  /**
   * The iTIP method of the message's `text/calendar` part (Graph: from the `eventMessage` type).
   * Omitted by adapters that do not capture invitations yet; null when there is none.
   */
  calendarMethod?: CalendarMethod | null;
  /** Where the invitation is, for the calendar module to fetch it (with `calendarMethod`). */
  calendarPart?: ProviderCalendarPart | null;
}

/**
 * A message's invitation: a MIME part fetched through `getAttachment` (Gmail part, IMAP section),
 * or a Graph `eventMessage` whose event is read through the calendar adapter.
 */
export type ProviderCalendarPart =
  | { kind: 'part'; attachment: ProviderAttachment }
  | {
      kind: 'graph_event_message';
      /** Graph `meetingMessageType`, e.g. `meetingRequest`, `meetingCancelled`. */
      meetingMessageType: string;
    };

/** A raw header line as the provider returned it (name as sent, value unfolded). */
export interface CapturedHeader {
  name: string;
  value: string;
}

/**
 * Headers adapters capture at ingest (lowercase): mailing-list identity and unsubscribe targets,
 * and the evidence a one-click unsubscribe is checked against (receiving authentication results
 * and DKIM signatures).
 */
export const CAPTURED_HEADERS = [
  'list-id',
  'list-unsubscribe',
  'list-unsubscribe-post',
  'authentication-results',
  'dkim-signature',
] as const;

/**
 * The header block of a raw RFC 5322 message (up to the first empty line) as unfolded
 * name/value pairs, in order. Bytes beyond `maxBytes` are ignored.
 */
export function parseHeaderBlock(
  raw: string | Uint8Array,
  maxBytes = 256 * 1024,
): { name: string; value: string }[] {
  const text =
    typeof raw === 'string'
      ? raw.slice(0, maxBytes)
      : new TextDecoder('latin1').decode(raw.subarray(0, maxBytes));
  const end = text.search(/\r?\n\r?\n/);
  const block = end === -1 ? text : text.slice(0, end);
  const out: { name: string; value: string }[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && out.length > 0) {
      out[out.length - 1]!.value += ` ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    out.push({ name: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() });
  }
  return out;
}

/** Keeps the captured headers of a full header list, in order. */
export function captureHeaders(
  headers: readonly { name: string; value: string }[] | undefined,
): CapturedHeader[] {
  const wanted = new Set<string>(CAPTURED_HEADERS);
  return (headers ?? [])
    .filter((header) => wanted.has(header.name.trim().toLowerCase()))
    .map((header) => ({
      name: header.name.trim(),
      value: header.value.replace(/\r?\n[ \t]+/g, ' ').trim(),
    }));
}

export interface ProviderBody {
  html: string | null;
  text: string | null;
  /** Inline parts by Content-ID, when the provider returns them with the body. */
  inlineParts?: Array<{ contentId: string; mimeType: string; data: Uint8Array }>;
}

/**
 * Incremental change from a provider cursor.
 *
 * Placement semantics: for label providers (Gmail) `placements` is the message's complete label set.
 * For folder providers (Graph, IMAP) placements are authoritative only for the folders the call
 * covered (the `folderProviderId` passed to `sync`/`listMessages`); the engine must not drop
 * memberships in other folders based on them.
 */
export type ProviderChange =
  | { type: 'upsert'; message: ProviderMessage }
  /** Flags and placements changed; metadata otherwise unchanged. */
  | {
      type: 'update';
      providerMessageId: string;
      unread?: boolean;
      starred?: boolean;
      placements?: ProviderPlacement[];
    }
  | { type: 'delete'; providerMessageId: string; folderProviderId?: string }
  /** IMAP: a UID vanished from a folder and the adapter cannot name the message; the engine maps it. */
  | { type: 'expunge'; folderProviderId: string; uidValidity: string; uid: string }
  | { type: 'folders_changed' };

export type SyncResult =
  | { status: 'ok'; changes: ProviderChange[]; cursor: string; hasMore: boolean }
  /** The cursor is too old (Gmail historyId 404, Graph 410, IMAP UIDVALIDITY change): full resync. */
  | { status: 'expired'; folderProviderId?: string };

export interface ListWindow {
  /** Only messages received before this time (exclusive); omit for newest. */
  before?: Date;
  /** Only messages received on or after this time. */
  since?: Date;
  /** Opaque provider page token from the previous call. */
  pageToken?: string;
  limit: number;
}

export interface ListResult {
  messages: ProviderMessage[];
  nextPageToken: string | null;
}

/**
 * What the provider said when it refused a request, for logs and pacing: identifiers and numbers
 * only, never the provider's free-text message (it can quote message content).
 */
export interface ProviderRefusal {
  /** HTTP status (of the part, for a call inside a batch). */
  status: number;
  /** The provider's error reason when identifier-shaped (Gmail `error.errors[].reason`). */
  reason?: string;
  /** The provider's status name (Gmail `error.status`, e.g. `RESOURCE_EXHAUSTED`). */
  apiStatus?: string;
  /**
   * When the provider says to retry, in milliseconds: its `Retry-After` header exactly as sent,
   * else a retry time it named in the error message (Gmail: "Retry after <date>").
   */
  retryAfterMs?: number;
  /** Where `retryAfterMs` came from. */
  retryAfterFrom?: 'header' | 'message';
  /**
   * The quota limit the provider says was hit, when identifier-shaped (Gmail `ErrorInfo`
   * `quota_limit`, e.g. a per-user or a per-project per-minute limit).
   */
  quotaLimit?: string;
  /** That limit's value as the provider states it (Gmail `quota_limit_value`). */
  quotaLimitValue?: number;
  /**
   * A throttle's kind: the per-user request rate or quota (`rate`), or too many requests in
   * flight at once (`concurrency`), which calls for fewer parallel requests rather than a wait.
   */
  throttle?: 'rate' | 'concurrency';
}

/** Thrown for provider failures; `code` is safe to store and show. */
export class ProviderError extends Error {
  readonly code:
    | 'auth_expired'
    | 'auth_revoked'
    | 'rate_limited'
    | 'not_found'
    | 'cursor_expired'
    | 'network'
    | 'provider'
    /** The adapter does not implement this call (e.g. writes before they are built). */
    | 'not_supported'
    /** Writes: the provider refused the request as invalid (permanent). */
    | 'invalid_request'
    /** Writes: the target label or folder no longer exists (permanent). */
    | 'missing_target'
    /** `createLabel`: a label with this name exists at the provider (permanent). */
    | 'name_taken';
  readonly retryAfterMs: number | null;
  /** The provider's refusal, when the error is one (adapters that report it). */
  readonly refusal: ProviderRefusal | undefined;

  constructor(
    code: ProviderError['code'],
    message: string,
    retryAfterMs: number | null = null,
    refusal?: ProviderRefusal,
  ) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.retryAfterMs = retryAfterMs;
    this.refusal = refusal;
  }
}

/**
 * `getWriteState` read some messages but not others (a part refused or failed after its
 * retries). `states` holds what was read, omitting gone messages as usual; the messages in
 * `failed` were not read and must not be taken for gone. Code, Retry-After and refusal are the
 * first failure's.
 */
export class WriteStateIncomplete extends ProviderError {
  readonly states: ProviderWriteState[];
  readonly failed: string[];

  constructor(states: ProviderWriteState[], failed: string[], first: ProviderError) {
    super(first.code, first.message, first.retryAfterMs, first.refusal);
    this.name = 'WriteStateIncomplete';
    this.states = states;
    this.failed = failed;
  }
}

/** Supplies a fresh access token (OAuth) or credentials (IMAP); refresh is the broker's job. */
export type CredentialSource =
  | {
      kind: 'oauth';
      getAccessToken: () => Promise<string>;
      /** IMAP over XOAUTH2 only. */
      username?: string;
      imap?: { host: string; port: number; security: 'tls' | 'starttls' };
    }
  | {
      kind: 'password';
      username: string;
      getPassword: () => Promise<string>;
      imap: { host: string; port: number; security: 'tls' | 'starttls' };
    };

// ---------------------------------------------------------------------------------------------
// Writes. The write-back job sends ops in per-mailbox order; every op sets state (never
// toggles), so re-sending one after a crash or a lost lease is safe.

/**
 * IMAP only: where the engine last saw the message. The adapter verifies UIDVALIDITY and the
 * UID's Message-ID before any STORE, COPY, MOVE or EXPUNGE; on mismatch it re-resolves by
 * Message-ID in the folder or reports the message `gone`.
 */
export interface PinnedPlacement {
  folderProviderId: string;
  uidValidity: string;
  uid: string;
  rfcMessageId: string | null;
}

/**
 * IMAP COPY path only: the destination's UIDVALIDITY and UIDNEXT, captured by `prepareWrites`
 * before the first attempt and persisted with the op. On a retry, a copy of the message at or
 * above this UID is the op's own earlier copy (a crash between COPY and EXPUNGE), so it is not
 * copied again. Without it the adapter copies again: a duplicate is possible, a loss is not.
 */
export interface DestinationBound {
  uidValidity: string;
  uidNext: string;
}

export interface WriteTarget {
  providerMessageId: string;
  /** Required for IMAP; ignored by Gmail and Graph. */
  placement?: PinnedPlacement;
}

interface WriteOpBase {
  /** Caller-chosen id echoed in the result. */
  id: string;
  targets: WriteTarget[];
}

export type WriteOp =
  /** Gmail `UNREAD`/`STARRED`, Graph `isRead`/`flag`, IMAP `\Seen`/`\Flagged`. */
  | (WriteOpBase & {
      kind: 'set_flags';
      unread?: boolean;
      starred?: boolean;
      /** IMAP CONDSTORE `UNCHANGEDSINCE` (an optimisation; callers still compare-and-set). */
      unchangedSince?: string;
    })
  /** Label providers (Gmail) only. */
  | (WriteOpBase & { kind: 'add_labels' | 'remove_labels'; labelProviderIds: string[] })
  /**
   * Folder move (Graph, IMAP). On Gmail: add `toFolderProviderId` and remove
   * `fromFolderProviderId` (archive = remove `INBOX` with no target is `remove_labels`).
   */
  | (WriteOpBase & {
      kind: 'move';
      fromFolderProviderId: string;
      toFolderProviderId: string;
      /** IMAP: from `prepareWrites`; send the same value on every attempt. */
      destinationBound?: DestinationBound;
    })
  /** Gmail `messages.trash`/`untrash`; folder providers use `move` to and from Trash. */
  | (WriteOpBase & { kind: 'trash' | 'untrash' });

export type WriteKind = WriteOp['kind'];

/** Provider state of one message after a write or for settle and compare-and-set. */
export interface ProviderWriteState {
  providerMessageId: string;
  flags: { unread: boolean; starred: boolean };
  placements: ProviderPlacement[];
  /**
   * True when `placements` is the message's complete set (Gmail labels). False for folder
   * providers that only looked in some folders: merge with those folders as covered.
   */
  placementsComplete: boolean;
}

export type WriteItemResult =
  | {
      providerMessageId: string;
      status: 'ok';
      /** The provider's state after the write, when the response carried it. */
      state?: ProviderWriteState;
      /** IMAP moves: the message's new location (from COPYUID or a Message-ID search). */
      placement?: PinnedPlacement;
    }
  /** Deleted at the provider (404, UID and Message-ID not found): the op completes as a no-op. */
  | { providerMessageId: string; status: 'gone' }
  | {
      providerMessageId: string;
      status: 'error';
      error: ProviderError;
      /** Not sent at all (an earlier request of the same op was throttled): retry it. */
      notSent?: true;
    };

export interface WriteResult {
  opId: string;
  items: WriteItemResult[];
}

export interface AdapterContext {
  credentials: CredentialSource;
  /** Injected for tests (fake servers); defaults to global fetch. */
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
}

export interface MailAdapter {
  readonly provider: MailProvider;
  readonly capabilities: MailboxCapabilities;

  /**
   * The account's primary address and display name, and the provider's stable account id where
   * the profile has one (Microsoft's object id; Gmail's profile has none).
   */
  getProfile(): Promise<{ address: string; displayName: string | null; accountId?: string }>;

  /**
   * Every attachment of one message, inline parts included, for adapters whose metadata leaves
   * some out (`attachmentCoverage`). Null when the message is gone or the provider refuses to
   * list it; a transient failure throws.
   */
  listAttachments?(providerMessageId: string): Promise<ProviderAttachment[] | null>;

  listFolders(): Promise<ProviderFolder[]>;

  /**
   * Messages newest first. Gmail lists across the mailbox; Graph and IMAP list one folder
   * (pass `folderProviderId`).
   */
  listMessages(window: ListWindow, folderProviderId?: string): Promise<ListResult>;

  /** Full metadata for specific messages (batched where the provider allows). */
  getMessages(providerMessageIds: string[]): Promise<ProviderMessage[]>;

  getBody(providerMessageId: string): Promise<ProviderBody>;

  getAttachment(providerMessageId: string, attachment: ProviderAttachment): Promise<Uint8Array>;

  /**
   * A cursor for "changes from now on". Gmail: historyId; Graph: per-folder delta link (pass the
   * folder); IMAP: per-folder `uidvalidity:modseq` or `uidvalidity:uidnext`.
   */
  getStartCursor(folderProviderId?: string): Promise<string>;

  /** Changes since `cursor`. Returns `expired` instead of throwing when the cursor is too old. */
  sync(cursor: string, folderProviderId?: string): Promise<SyncResult>;

  /** Provider-side search for messages outside local coverage. Query is the user's raw string. */
  search(query: string, window: ListWindow): Promise<ListResult>;

  /**
   * Applies ops in order, batching where the provider allows. Per-item failures are reported in
   * the results; a call-level failure (auth, network, rate limit) throws `ProviderError`.
   */
  applyChanges(ops: WriteOp[]): Promise<WriteResult[]>;

  /**
   * Optional (IMAP): returns the ops with provider state they need across attempts filled in
   * (`destinationBound` on moves). Call it once before an op's first attempt, persist the
   * result, and send the persisted op on every attempt. Ops that need nothing come back as is.
   */
  prepareWrites?(ops: WriteOp[]): Promise<WriteOp[]>;

  /**
   * Optional: the message's full header list in order (top-most first), read on demand from
   * its raw source where the provider has one. An unsubscribe click verifies DKIM over it.
   * Null when the message is gone.
   */
  getHeaders?(providerMessageId: string): Promise<CapturedHeader[] | null>;

  /**
   * Optional: the message's raw RFC 5322 source, exactly as the server stores it, for checks
   * over its bytes (a DKIM body hash). Null when it is larger than `maxBytes`.
   */
  getRawMessage?(
    providerMessageId: string,
    options: { maxBytes: number },
  ): Promise<Uint8Array | null>;

  /** Current flags and placements, for settle and compare-and-set. Missing messages are omitted. */
  getWriteState(targets: WriteTarget[]): Promise<ProviderWriteState[]>;

  /**
   * Optional: seeds identities the engine already knows (e.g. IMAP Message-ID suffixes and
   * folder/UID locations) so identity assignment is stable across restarts.
   */
  seedIdentities?(
    entries: Array<{
      providerMessageId: string;
      folderProviderId: string;
      uidValidity?: string;
      uid?: string;
    }>,
  ): void;

  // Compose. Optional: an adapter without them cannot keep provider drafts or send.
  // `capabilities.send` and `capabilities.draftSync` say whether the mailbox may use them.

  /**
   * Creates the provider draft (no `ref`) or replaces it with `message` (Gmail `drafts.update`,
   * Graph `PATCH`, IMAP `APPEND` then removal of the previous UID). Returns the draft's current
   * reference and version (Gmail message ID, Graph `changeKey`, IMAP UID), and the Message-ID
   * the provider keeps when it reports one (Graph may assign its own instead of ours).
   */
  saveDraft?(
    message: OutgoingMessage,
    ref?: ProviderDraftRef,
  ): Promise<{ ref: ProviderDraftRef; version: string; rfcMessageId?: string }>;

  /**
   * The draft as the provider holds it now, or null after a verified absence (Gmail
   * `drafts.get` 404, Graph 404, IMAP Message-ID gone from Drafts). Only a null here may delete
   * a local draft.
   */
  getDraft?(ref: ProviderDraftRef): Promise<ProviderDraftState | null>;

  /** Deletes the provider draft; resolves when it is already gone. */
  deleteDraft?(ref: ProviderDraftRef): Promise<void>;

  /**
   * One page of the account's drafts with the message each currently holds (Gmail
   * `drafts.list`). Synced draft messages carry no draft ID, so adoption reconciles unlinked
   * draft messages against this list. Pass the previous page's `nextPageToken`.
   */
  listDrafts?(pageToken?: string): Promise<{
    drafts: Array<{ ref: ProviderDraftRef; messageId: string }>;
    nextPageToken: string | null;
  }>;

  /**
   * Sends `message`. Gmail and Graph send the provider draft (its ID is the recovery key), so
   * the caller saves the draft and commits its ref before calling `send`; Graph requires
   * `draft`, Gmail without one (a grant with no draft scope) sends the raw message through
   * `messages.send`, recoverable only by Message-ID. They update the draft with `message` first
   * unless `upToDate` says the draft already holds exactly this content (skipping a
   * `drafts.update` or `PATCH`). IMAP submits
   * `message.raw.dropBcc` over SMTP and stores the Sent copy once; it ignores `draft`.
   * Permanent refusals throw `SendRefusedError` (a Gmail daily sending limit is
   * `sending_limit`, never a rate limit); others throw `ProviderError`.
   */
  send?(
    message: OutgoingMessage,
    options?: { draft?: ProviderDraftRef; upToDate?: boolean },
  ): Promise<SendReceipt>;

  /**
   * Recovery after a send whose outcome was lost: `not_sent` (the draft still exists unsent:
   * send again), the receipt (found in Sent by Message-ID), or `unknown` (not found yet, never
   * read as sent). One call looks once; the caller owns the retry window (the send pipeline
   * keeps asking for 10 minutes from `send_started_at`, then marks `outcome_unknown`).
   */
  findSent?(query: {
    rfcMessageId: string;
    draft?: ProviderDraftRef;
  }): Promise<'not_sent' | SendReceipt | 'unknown'>;

  /** Addresses the account may send as (Gmail verified send-as, the Graph primary address). */
  listIdentities?(): Promise<ProviderIdentity[]>;

  /**
   * Optional (Gmail): creates a user label named `name` (nested labels use `/`, e.g. `AI/Receipts`;
   * the parent must exist first) and returns its provider id. Throws `ProviderError` with code
   * `name_taken` when the provider reports a label with this name exists. Folder providers
   * (Graph, IMAP) have no labels and leave it out.
   */
  createLabel?(name: string): Promise<{ providerId: string }>;

  /**
   * Optional (Gmail, with `createLabel`): renames the user label `providerId` to `name` (the full
   * nested name). Throws `name_taken` when another label has that name and `not_found` when the
   * label no longer exists.
   */
  renameLabel?(providerId: string, name: string): Promise<void>;

  /**
   * Optional (Gmail and Graph): one page of the contact photo index, covering every source the
   * grant allows (contacts, Google other contacts, the organization directory) in one listing.
   *
   * - `cursor` null starts a **full listing**; pass each page's `nextCursor` until it is null.
   *   A full listing holds only entries with a real photo (no-photo contacts and placeholders
   *   such as Google's `default: true` are left out) and is complete: an entry id it did not
   *   return has no photo any more.
   * - The last page's `syncCursor` starts a **changes listing** next time (Google sync tokens,
   *   a Graph contacts delta link). It returns only entries that changed, an entry with `photo`
   *   null meaning the photo was removed or the contact deleted (match it by `id`; deleted
   *   contacts carry no addresses). Its own last page has the next `syncCursor`.
   * - A page may be empty while `nextCursor` is set. Cursors are opaque and only valid for the
   *   same account and adapter.
   *
   * Throws `ProviderError` `cursor_expired` when a sync cursor is no longer valid (Google sync
   * tokens expire after 7 days; Graph answers 410) or unreadable: list again from null. Throws
   * `rate_limited` with `retryAfterMs` (the provider's `Retry-After`, or null) at once, without
   * waiting inside the call: back the provider's queue off and retry the same cursor.
   */
  listContactPhotos?(cursor: string | null): Promise<ContactPhotoPage>;

  /**
   * Optional: the photo bytes for a `ContactPhotoRef` from `listContactPhotos` or `getOwnPhoto`,
   * requested at about 96 px. Null when the photo is gone, or refused: over 256 KB, or not a
   * static PNG, JPEG, GIF or WebP by its bytes (animated images are refused). Throws
   * `rate_limited` (with `retryAfterMs`) when throttled.
   */
  getContactPhoto?(photo: ContactPhotoRef): Promise<ContactPhotoBytes | null>;

  /**
   * Optional: the account owner's own photo reference (Google `people/me`, Graph `/me/photo`),
   * or null when there is none or only a placeholder.
   */
  getOwnPhoto?(): Promise<ContactPhotoRef | null>;

  // Account features the provider holds (`capabilities.autoReplies`, `contactsWrite`). Optional:
  // IMAP has neither. A 403 (the grant lacks the scope) throws `not_supported`, never
  // `auth_revoked`, so a refused feature never stops the mailbox.

  /** Optional (Gmail, Graph): the account's automatic replies as the provider holds them. */
  getAutoReply?(): Promise<ProviderAutoReply>;

  /**
   * Optional (Gmail, Graph): replaces the automatic replies and returns them as stored. Fields the
   * provider lacks are ignored (Graph: `subject`). Graph refuses a schedule with one bound
   * (`invalid_request`); see `autoReplySupport`.
   */
  setAutoReply?(settings: ProviderAutoReply): Promise<ProviderAutoReply>;

  /** What the provider's automatic replies support. Present with `getAutoReply`. */
  readonly autoReplySupport?: AutoReplySupport;

  /**
   * Optional (Gmail, Graph): the user's own contact with this address (Google People
   * `searchContacts`, Graph `/me/contacts` filtered by address), or null. Other contacts and the
   * directory do not count.
   */
  findContact?(address: string): Promise<ProviderContact | null>;

  /** Optional (Gmail, Graph): creates a contact; returns it as stored. */
  createContact?(contact: ContactFields): Promise<ProviderContact>;

  /**
   * Optional (Gmail, Graph): replaces the contact's name, addresses, phones, company and note.
   * Throws `not_found` when it no longer exists.
   */
  updateContact?(id: string, contact: ContactFields): Promise<ProviderContact>;

  close(): Promise<void>;
}

/** Where to fetch one photo; `version` changes when the picture changes (etag or photo URL). */
export interface ContactPhotoRef {
  /** Provider-specific locator (a Google photo URL; Graph `contact:<id>`, `user:<id>`, `me`). */
  ref: string;
  version: string;
}

export interface ContactPhotoEntry {
  /**
   * The provider's stable id for the person in this source (`contact:people/c12`,
   * `other_contact:otherContacts/c34`, `directory:<user id>`), so a changes listing can name a
   * deleted contact, which comes without addresses. Every Gmail and Graph entry has one.
   */
  id?: string;
  /** Lowercased addresses the photo belongs to (empty for a deleted contact). */
  addresses: string[];
  /** Null when the entry's photo was removed (or the contact deleted, in a changes page). */
  photo: ContactPhotoRef | null;
  source: 'contact' | 'other_contact' | 'directory';
}

export interface ContactPhotoPage {
  entries: ContactPhotoEntry[];
  /** Next page of this listing, or null at the end. */
  nextCursor: string | null;
  /** On the last page: the cursor for the next changes-only listing. */
  syncCursor: string | null;
}

export interface ContactPhotoBytes {
  mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  bytes: Uint8Array;
}

/** Automatic replies as an adapter reads and writes them (the `AutoReply` contract). */
export type ProviderAutoReply = AutoReply;

export type AdapterFactory = (context: AdapterContext) => MailAdapter;

/** For an adapter that does not support writes. */
export function writesNotSupported(
  provider: MailProvider,
): Pick<MailAdapter, 'applyChanges' | 'getWriteState'> {
  const fail = () =>
    Promise.reject(
      new ProviderError('not_supported', `${provider} adapter does not support writes yet`),
    );
  return { applyChanges: fail, getWriteState: fail };
}

// ---------------------------------------------------------------------------------------------
// Compose.

/** One attachment of an outgoing message; bytes are read on demand (possibly more than once). */
export interface OutgoingAttachment {
  filename: string;
  mimeType: string;
  size: number;
  /** Referenced from the HTML as `cid:<contentId>`. */
  inline: boolean;
  contentId: string | null;
  /** Opens the bytes as a stream; each call starts from the beginning. */
  open(): AsyncIterable<Uint8Array>;
}

/**
 * A message to save as a draft or send. Header values are already validated (no CR/LF, parsed
 * addresses, at most 500 recipients) and the HTML is the outgoing-sanitized form.
 */
export interface OutgoingMessage {
  kind: DraftKind;
  /** `<uuidv7@from-domain>`, generated when the draft is created and kept across pushes. */
  rfcMessageId: string;
  from: Address;
  replyTo: Address[];
  to: Address[];
  cc: Address[];
  bcc: Address[];
  subject: string;
  html: string;
  text: string;
  inReplyTo: string | null;
  /** The parent's References plus its Message-ID (first and last 20 kept). */
  references: string[];
  /** Replies and forwards: the parent's provider IDs (Gmail `threadId`, Graph `createReply`). */
  parent: { providerMessageId: string; providerThreadId: string } | null;
  attachments: OutgoingAttachment[];
  /**
   * The RFC 5322 message in both forms, from the shared MIME builder: `keepBcc` (Gmail raw,
   * which strips Bcc on delivery; Sent copies; Drafts) and `dropBcc` (SMTP DATA). Null for
   * adapters that send structured requests instead (Graph).
   */
  raw: {
    keepBcc(): AsyncIterable<Uint8Array>;
    dropBcc(): AsyncIterable<Uint8Array>;
  } | null;
  /**
   * An iMIP part (RFC 6047), e.g. a `METHOD:REPLY` to an invitation. Only raw-MIME providers
   * (Gmail, SMTP) send it, as a `text/calendar` alternative built by the MIME builder.
   */
  icalEvent?: { method: CalendarMethod; content: string };
}

/** How the provider names a draft. */
export type ProviderDraftRef =
  | { provider: 'gmail'; draftId: string; messageId: string }
  | { provider: 'microsoft'; id: string; changeKey: string }
  | { provider: 'imap'; folder: string; uidValidity: string; uid: string; rfcMessageId: string };

/** A provider draft as it is now: its current reference and version (changed when edited elsewhere). */
export interface ProviderDraftState {
  ref: ProviderDraftRef;
  /** Gmail message ID, Graph `changeKey`, IMAP UID. */
  version: string;
  /** The draft's Message-ID as the provider keeps it, when the provider reports one. */
  rfcMessageId?: string;
  /**
   * When this version was made (ISO 8601), when the provider reports it (Graph
   * `lastModifiedDateTime`): tells a lost save of our own from an edit made elsewhere.
   */
  modifiedAt?: string;
}

/** Where the provider put a sent message. */
export interface SendReceipt {
  providerMessageId: string;
  providerThreadId: string;
  /** The Message-ID as the provider stored it (it may have rewritten ours); null when unread. */
  rfcMessageId: string | null;
  sentAt: Date;
}

export interface ProviderIdentity {
  address: string;
  displayName: string | null;
  replyTo: string | null;
  isPrimary: boolean;
  isDefault: boolean;
  verified: boolean;
  /** Provider-held signature HTML, unsanitized (the caller sanitizes it before storing). */
  signatureHtml?: string;
}

/** Why a send was refused permanently: the draft is kept for editing with this code. */
export type SendRefusal = Extract<
  DraftFailureCode,
  'invalid_recipient' | 'too_large' | 'sending_limit' | 'send_not_allowed' | 'identity_refused'
>;

/**
 * A permanent send refusal (invalid recipient, size, daily sending limit, no send permission,
 * an identity the SMTP server rejects). Retrying will not help; transient failures throw a plain
 * `ProviderError` instead.
 */
export class SendRefusedError extends ProviderError {
  readonly reason: SendRefusal;

  constructor(reason: SendRefusal, message: string) {
    super('invalid_request', message);
    this.name = 'SendRefusedError';
    this.reason = reason;
  }
}

/**
 * The SMTP server rejected the stored login, before any message was offered, so nothing was sent.
 * Permanent for this attempt but repairable: receiving may still work, and the send queue waits
 * for a corrected login instead of failing its drafts.
 */
export class SmtpLoginRejectedError extends SendRefusedError {
  constructor(message: string) {
    super('send_not_allowed', message);
    this.name = 'SmtpLoginRejectedError';
  }
}

/** The compose methods of `MailAdapter`. */
export const COMPOSE_METHODS = [
  'saveDraft',
  'getDraft',
  'deleteDraft',
  'listDrafts',
  'send',
  'findSent',
  'listIdentities',
] as const satisfies readonly (keyof MailAdapter)[];
export type ComposeMethod = (typeof COMPOSE_METHODS)[number];
