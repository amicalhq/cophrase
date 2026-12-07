// SPDX-License-Identifier: AGPL-3.0-only

// IMAP adapter on ImapFlow. Folders are exclusive; every message is identified by its
// Message-ID (or a content hash) and located through an in-adapter index of (folder, UID)
// placements, with a SEARCH HEADER fallback across folders. Reads use one connection; writes
// (writes.ts) use a second one that shares the index.
import type {
  FetchMessageObject,
  ImapFlow,
  ListResponse,
  MailboxObject,
  MessageStructureObject,
  SearchObject,
} from 'imapflow';
import type { MailboxCapabilities, SystemLabel } from '@cophrase/contracts';
import { ProviderError } from '../adapter.ts';
import type {
  AdapterContext,
  ListResult,
  ListWindow,
  MailAdapter,
  ProviderAttachment,
  ProviderBody,
  ProviderChange,
  ProviderFolder,
  ProviderMessage,
  ProviderPlacement,
  SyncResult,
} from '../adapter.ts';
import { parseMime, rootThreadKey } from '../mime.ts';
import { ImapConnection } from './connection.ts';
import type { ImapConnectionOptions, ImapServerFeatures } from './connection.ts';
import { decodeCursor, encodeCursor, encodeUidSet } from './cursor.ts';
import { createImapCompose } from './compose.ts';
import type { ImapComposeHooks, ImapSmtpOptions } from './compose.ts';
import type { SmtpTransportOptions } from './smtp.ts';
import {
  METADATA_QUERY,
  SNIPPET_FETCH_BYTES,
  base64Parts,
  contentHash,
  decodeAttachmentRef,
  EXACT_SIZE_HEAD_BYTES,
  exactBase64Size,
  decodeSnippet,
  draftMessageId,
  duplicateMessageId,
  hashMessageId,
  normalizeFields,
  searchableMessageId,
  snippetPart,
  structureAttachments,
  structureInvite,
} from './message.ts';
import type { NormalizedFields, TextPart } from './message.ts';
import { toSearchObject } from './search.ts';

export { isBlockedAddress, type ImapHostPolicy } from './host-policy.ts';
export {
  MAX_ATTACHMENT_BYTES,
  SmtpNotSentError,
  attachmentLimitFromSize,
  isNotSent,
  verifySmtp,
} from './smtp.ts';
export type { SmtpCheckStatus, SmtpLogin, SmtpServer, SmtpTransportOptions } from './smtp.ts';
export type {
  ImapComposeHooks,
  ImapSendReceipt,
  ImapSmtpOptions,
  SmtpCredentials,
} from './compose.ts';
export { draftMessageId, isDraftCopyId } from './message.ts';
import { createImapWrites } from './writes.ts';
import type { ImapWriteHooks } from './writes.ts';

export interface ImapAdapterOptions extends ImapConnectionOptions {
  /** The account address when the login name is not one (defaults to the username). */
  address?: string;
  displayName?: string | null;
  /** New messages fetched per `sync` call before `hasMore` is set. */
  syncBatchSize?: number;
  /**
   * The user's choice of Archive, Trash and Junk folders (folder paths), used when the server
   * marks none with SPECIAL-USE and no top-level folder has a well-known name.
   */
  systemFolders?: Partial<Record<'archive' | 'trash' | 'spam' | 'sent' | 'draft', string>>;
  /** Tests only: fault injection in the write path. */
  writeHooks?: ImapWriteHooks;
  /** SMTP for sending (read at every use); without it `capabilities.send` is false. */
  smtp?: ImapSmtpOptions;
  /** SMTP connection options besides the host policy, which is `hostPolicy` above. */
  smtpTransport?: Omit<SmtpTransportOptions, 'hostPolicy' | 'resolveHost'>;
  /** Tests only: fault injection in the compose path. */
  composeHooks?: ImapComposeHooks;
}

export interface ImapMailAdapter extends MailAdapter {
  /** Connects if needed and reports the server's extensions. */
  serverFeatures(): Promise<ImapServerFeatures>;
}

const INBOX = 'INBOX';
/** System roles that name matching may assign only to a top-level folder. */
const NAMED_ROLES = new Set<SystemLabel>(['archive', 'trash', 'spam', 'sent', 'draft']);
const DAY_MS = 86_400_000;
/** Attachments given exact sizes per message, and per `getMessages` call (see exactAttachmentSizes). */
const EXACT_SIZE_PARTS_PER_MESSAGE = 10;
const EXACT_SIZE_PARTS_PER_CALL = 50;

const SPECIAL_USE: Record<string, SystemLabel> = {
  '\\Inbox': 'inbox',
  '\\Sent': 'sent',
  '\\Drafts': 'draft',
  '\\Trash': 'trash',
  '\\Junk': 'spam',
  '\\Archive': 'archive',
  '\\All': 'all',
  '\\Flagged': 'starred',
  '\\Important': 'important',
};

interface Placement {
  uid: number;
  uidValidity: string;
}

/** What is known about one Message-ID: the content hashes seen and who holds the plain ID. */
interface IdentityEntry {
  /** First 8 hex digits of every distinct content hash seen or seeded. */
  prefixes: Set<string>;
  /** The content hash bound to the plain Message-ID (from a seeded location). */
  plainHash?: string;
  /** A seed says the plain ID exists, at a location not fetched yet. */
  plainReserved: boolean;
}

function locationKey(path: string, uidValidity: string, uid: number): string {
  return `${uidValidity}:${uid}:${path}`;
}

/**
 * What the adapter has learned about messages: identities and their (folder, UID) placements.
 *
 * Identity rule, independent of discovery order: a Message-ID is used as is only while exactly
 * one distinct content hash has been seen for it; once copies with different content exist,
 * every copy is `<message-id>#hash8`. The one exception is a plain ID the engine already holds:
 * `seed` binds it to its (folder, UIDVALIDITY, UID), and the content found there keeps it.
 */
class MessageIndex {
  readonly #folders = new Map<string, { uidValidity: string; uids: Map<number, string> }>();
  /**
   * ID → folder → the UIDs holding it there. Usually one; a draft has two between a replace's
   * APPEND and the old version's removal. Its placement is the highest (newest) UID.
   */
  readonly #placements = new Map<string, Map<string, { uidValidity: string; uids: Set<number> }>>();
  readonly #identities = new Map<string, IdentityEntry>();
  /** Provider message ID → full content hash it was assigned for. */
  readonly #hashes = new Map<string, string>();
  /** Seeded (folder, UIDVALIDITY, UID) → provider message ID. */
  readonly #seeded = new Map<string, string>();

  #entry(rfcMessageId: string): IdentityEntry {
    let entry = this.#identities.get(rfcMessageId);
    if (!entry) {
      entry = { prefixes: new Set(), plainReserved: false };
      this.#identities.set(rfcMessageId, entry);
    }
    return entry;
  }

  /** Registers a content hash before identities are assigned, so a batch is order-independent. */
  observe(rfcMessageId: string | null, hash: string): void {
    if (rfcMessageId) this.#entry(rfcMessageId).prefixes.add(hash.slice(0, 8));
  }

  identify(
    rfcMessageId: string | null,
    hash: string,
    location?: { path: string; uidValidity: string; uid: number },
    inDrafts = false,
  ): string {
    if (!rfcMessageId) return hashMessageId(hash);
    if (inDrafts) {
      // Drafts-folder copies of one Message-ID are one draft, whatever their content (a replace
      // leaves two until the old one goes): `<id>#draft`, never `#hash8`. They take no part in
      // the identities of copies elsewhere (the sent copy keeps the plain Message-ID). A
      // location the engine already holds keeps its identity.
      const seeded = location
        ? this.#seeded.get(locationKey(location.path, location.uidValidity, location.uid))
        : undefined;
      return seeded ?? draftMessageId(rfcMessageId);
    }
    const entry = this.#entry(rfcMessageId);
    const suffixed = duplicateMessageId(rfcMessageId, hash);
    entry.prefixes.add(hash.slice(0, 8));
    const seeded = location
      ? this.#seeded.get(locationKey(location.path, location.uidValidity, location.uid))
      : undefined;
    let id: string;
    if (seeded === rfcMessageId && (entry.plainHash === undefined || entry.plainHash === hash)) {
      entry.plainHash = hash;
      id = rfcMessageId;
    } else if (seeded === suffixed) {
      id = suffixed;
    } else if (entry.plainHash !== undefined) {
      id = entry.plainHash === hash ? rfcMessageId : suffixed;
    } else if (entry.plainReserved) {
      id = suffixed;
    } else {
      id = entry.prefixes.size === 1 ? rfcMessageId : suffixed;
    }
    // An ID never names two different contents in one process.
    const known = this.#hashes.get(id);
    if (known !== undefined && known !== hash) id = suffixed;
    if (!this.#hashes.has(id)) this.#hashes.set(id, hash);
    return id;
  }

  /** The content hash an ID was assigned for in this process, if any. */
  hashOf(id: string): string | undefined {
    return this.#hashes.get(id);
  }

  /** Restores an identity the engine already holds at a known location. */
  seed(path: string, uidValidity: string, uid: number, id: string): void {
    this.#seeded.set(locationKey(path, uidValidity, uid), id);
    const rfcMessageId = searchableMessageId(id);
    if (rfcMessageId) {
      const entry = this.#entry(rfcMessageId);
      if (id === rfcMessageId) entry.plainReserved = true;
      else entry.prefixes.add(id.slice(id.lastIndexOf('#') + 1));
    }
    this.record(path, uidValidity, uid, id);
  }

  #folder(path: string, uidValidity: string) {
    let folder = this.#folders.get(path);
    if (folder && folder.uidValidity !== uidValidity) {
      this.dropFolder(path);
      folder = undefined;
    }
    if (!folder) {
      folder = { uidValidity, uids: new Map() };
      this.#folders.set(path, folder);
    }
    return folder;
  }

  #unplace(id: string, path: string, uid: number): void {
    const placements = this.#placements.get(id);
    const entry = placements?.get(path);
    if (!placements || !entry) return;
    entry.uids.delete(uid);
    if (entry.uids.size === 0) placements.delete(path);
  }

  record(path: string, uidValidity: string, uid: number, id: string): void {
    const folder = this.#folder(path, uidValidity);
    const previous = folder.uids.get(uid);
    if (previous !== undefined && previous !== id) this.#unplace(previous, path, uid);
    folder.uids.set(uid, id);
    let placements = this.#placements.get(id);
    if (!placements) {
      placements = new Map();
      this.#placements.set(id, placements);
    }
    let entry = placements.get(path);
    if (!entry || entry.uidValidity !== uidValidity) {
      entry = { uidValidity, uids: new Set() };
      placements.set(path, entry);
    }
    entry.uids.add(uid);
  }

  idAt(path: string, uidValidity: string, uid: number): string | undefined {
    const folder = this.#folders.get(path);
    return folder?.uidValidity === uidValidity ? folder.uids.get(uid) : undefined;
  }

  /** The UID holding `id` in `path` (the newest when several do), if any. */
  uidOf(id: string, path: string): number | undefined {
    const entry = this.#placements.get(id)?.get(path);
    return entry ? Math.max(...entry.uids) : undefined;
  }

  forget(path: string, uid: number): void {
    const folder = this.#folders.get(path);
    const id = folder?.uids.get(uid);
    if (!folder || id === undefined) return;
    folder.uids.delete(uid);
    this.#unplace(id, path, uid);
  }

  dropFolder(path: string): void {
    const folder = this.#folders.get(path);
    if (!folder) return;
    for (const id of folder.uids.values()) this.#placements.get(id)?.delete(path);
    this.#folders.delete(path);
    for (const key of [...this.#seeded.keys()])
      if (key.slice(key.indexOf(':', key.indexOf(':') + 1) + 1) === path) this.#seeded.delete(key);
  }

  placementsOf(id: string): ProviderPlacement[] {
    return this.locate(id).map((p) => ({ folderProviderId: p.folder, uid: String(p.uid) }));
  }

  locate(id: string): Array<{ folder: string } & Placement> {
    return [
      ...(this.#placements.get(id) ??
        new Map<string, { uidValidity: string; uids: Set<number> }>()),
    ].map(([folder, entry]) => ({
      folder,
      uid: Math.max(...entry.uids),
      uidValidity: entry.uidValidity,
    }));
  }
}

/** Runs a per-message decoding step; a malformed message must not fail its whole batch. */
function safely<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function inWindow(date: Date, window: Pick<ListWindow, 'since' | 'before'>): boolean {
  if (window.since && date < window.since) return false;
  if (window.before && date >= window.before) return false;
  return true;
}

function windowCriteria(window: Pick<ListWindow, 'since' | 'before'>): SearchObject {
  // IMAP SINCE/BEFORE compare dates only, in the server's time zone: widen by a day and filter
  // exactly on INTERNALDATE afterwards.
  const criteria: SearchObject = {};
  if (window.since) criteria.since = new Date(window.since.getTime() - DAY_MS);
  if (window.before) criteria.before = new Date(window.before.getTime() + DAY_MS);
  return criteria;
}

/** ANDs the window into a query; on a shared key (`after:` vs. `since`) the narrower bound wins. */
function withWindow(query: SearchObject, window: SearchObject): SearchObject {
  const merged: SearchObject = { ...query };
  if (window.since)
    merged.since =
      query.since instanceof Date && query.since > window.since ? query.since : window.since;
  if (window.before)
    merged.before =
      query.before instanceof Date && query.before < window.before ? query.before : window.before;
  if (merged.all && (merged.since || merged.before)) delete merged.all;
  return merged;
}

async function searchUids(client: ImapFlow, criteria: SearchObject): Promise<number[]> {
  const result = await client.search(Object.keys(criteria).length > 0 ? criteria : { all: true }, {
    uid: true,
  });
  return result ? [...result] : [];
}

/** The UID of `message` in `folder`, from its placements. */
function uidIn(message: ProviderMessage, folder: string): number {
  return Number(message.placements.find((p) => p.folderProviderId === folder)?.uid);
}

function encodePageToken(token: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(token)).toString('base64url');
}

function decodePageToken<T>(token: string | undefined): T | null {
  if (!token) return null;
  try {
    return JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as T;
  } catch {
    throw new ProviderError('provider', 'Malformed IMAP page token');
  }
}

async function readStream(stream: NodeJS.ReadableStream): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream)
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return new Uint8Array(Buffer.concat(chunks));
}

export function createImapAdapter(
  context: AdapterContext,
  options: ImapAdapterOptions = {},
): ImapMailAdapter {
  const connection = new ImapConnection(context.credentials, options);
  /** Writes run on their own connection, so a keypress never waits behind a sync FETCH. */
  const writeConnection = new ImapConnection(context.credentials, options);
  const index = new MessageIndex();
  /** The content hash each normalized message was identified by. */
  const contentHashes = new WeakMap<ProviderMessage, string>();
  /** The BODYSTRUCTURE each normalized message came from (for exact attachment sizes). */
  const structures = new WeakMap<ProviderMessage, MessageStructureObject>();
  const syncBatchSize = options.syncBatchSize ?? 200;
  let folderCache: ProviderFolder[] | null = null;

  const checkAborted = () => {
    if (context.signal?.aborted) throw new ProviderError('network', 'IMAP operation aborted');
  };

  /** FETCHes metadata for `uids` in the selected folder; returns messages in ascending UID order. */
  async function fetchMetadata(
    client: ImapFlow,
    folder: string,
    mailbox: MailboxObject,
    uids: number[],
  ): Promise<ProviderMessage[]> {
    if (uids.length === 0) return [];
    checkAborted();
    const uidValidity = String(mailbox.uidValidity);
    const fetched = (await client.fetchAll(encodeUidSet(uids), METADATA_QUERY, { uid: true })).sort(
      (a, b) => a.uid - b.uid,
    );

    // Snippets: one partial FETCH per distinct text-part number. A part that fails to decode
    // only loses its snippet.
    const textParts = new Map<number, TextPart>();
    const byPart = new Map<string, number[]>();
    for (const message of fetched) {
      const part = safely(() => snippetPart(message.bodyStructure), null);
      if (!part) continue;
      textParts.set(message.uid, part);
      const list = byPart.get(part.part);
      if (list) list.push(message.uid);
      else byPart.set(part.part, [message.uid]);
    }
    const snippets = new Map<number, string>();
    for (const [part, partUids] of byPart) {
      for await (const message of client.fetch(
        encodeUidSet(partUids),
        { uid: true, bodyParts: [{ key: part, start: 0, maxLength: SNIPPET_FETCH_BYTES }] },
        { uid: true },
      )) {
        const raw = message.bodyParts?.get(part) ?? message.bodyParts?.get(part.toLowerCase());
        const textPart = textParts.get(message.uid);
        if (raw && textPart)
          snippets.set(
            message.uid,
            safely(() => decodeSnippet(raw, textPart), ''),
          );
      }
    }

    // Identities: register every content hash of the batch first, so which copy of a reused
    // Message-ID comes first in the batch does not matter.
    const inDrafts = isDraftsFolder(folder);
    const prepared: Array<{ message: FetchMessageObject; fields: NormalizedFields; hash: string }> =
      [];
    for (const message of fetched) {
      // In Drafts a `\Deleted` copy is a removed version (no UIDPLUS and no MOVE: hidden, not
      // expunged), not a draft: other clients hide it, and so does sync.
      if (inDrafts && message.flags?.has('\\Deleted')) continue;
      const parsed = safely(
        () => ({ fields: normalizeFields(message), hash: contentHash(message) }),
        null,
      );
      if (!parsed) continue; // unreadable metadata: skipped, the rest of the batch survives
      const { fields, hash } = parsed;
      if (!inDrafts) index.observe(fields.headers.messageId, hash);
      prepared.push({ message, fields, hash });
    }
    const messages = prepared.map(({ message, fields, hash }) => ({
      uid: message.uid,
      message: toProviderMessage(message, fields, hash, folder, uidValidity, snippets, inDrafts),
    }));
    // One message per draft: an older copy of a draft (a replaced version not removed yet) is
    // recorded, so its removal is not taken for the draft's deletion, but not reported.
    return messages
      .filter(
        ({ uid, message }) => !inDrafts || index.uidOf(message.providerMessageId, folder) === uid,
      )
      .map(({ message }) => message);
  }

  /** The folder sync treats as Drafts (its role from the last folder listing). */
  function isDraftsFolder(folder: string): boolean {
    return (folderCache ?? []).some((f) => f.providerId === folder && f.systemId === 'draft');
  }

  function toProviderMessage(
    message: FetchMessageObject,
    fields: NormalizedFields,
    hash: string,
    folder: string,
    uidValidity: string,
    snippets: Map<number, string>,
    inDrafts: boolean,
  ): ProviderMessage {
    const id = index.identify(
      fields.headers.messageId,
      hash,
      { path: folder, uidValidity, uid: message.uid },
      inDrafts,
    );
    index.record(folder, uidValidity, message.uid, id);
    const normalized: ProviderMessage = {
      providerMessageId: id,
      providerThreadId:
        rootThreadKey({
          references: fields.headers.references,
          inReplyTo: fields.headers.inReplyTo,
          rfcMessageId: fields.headers.messageId,
        }) ?? id,
      rfcMessageId: fields.headers.messageId,
      inReplyTo: fields.headers.inReplyTo,
      references: fields.headers.references,
      from: fields.from,
      to: fields.to,
      cc: fields.cc,
      bcc: fields.bcc,
      replyTo: fields.replyTo,
      subject: fields.subject,
      snippet: snippets.get(message.uid) ?? '',
      internalDate: fields.internalDate,
      unread: fields.unread,
      starred: fields.starred,
      draft: fields.draft,
      placements: index.placementsOf(id),
      attachments: safely(
        () =>
          structureAttachments(message.bodyStructure, {
            f: folder,
            v: uidValidity,
            u: message.uid,
          }),
        [],
      ),
      sizeEstimate: message.size ?? null,
      providerVersion: message.modseq !== undefined ? String(message.modseq) : null,
      ...(message.headers ? { capturedHeaders: fields.captured } : {}),
      ...safely(
        () => structureInvite(message.bodyStructure, { f: folder, v: uidValidity, u: message.uid }),
        {},
      ),
    };
    contentHashes.set(normalized, hash);
    if (message.bodyStructure) structures.set(normalized, message.bodyStructure);
    return normalized;
  }

  async function listFolders(): Promise<ProviderFolder[]> {
    // The folder refresh precedes the capability refresh: SMTP set up or removed meanwhile.
    await compose.refreshSmtp();
    const listed = await connection.run('LIST', (client) =>
      client.list({ statusQuery: { uidValidity: true } }),
    );
    const selectable = listed.filter(
      (f) => !f.flags.has('\\Noselect') && !f.flags.has('\\NonExistent'),
    );
    const paths = new Set(selectable.map((f) => f.path));
    // One folder per system role: SPECIAL-USE attributes win over name heuristics.
    const rank = (f: ListResponse) =>
      f.specialUseSource === 'user' ? 0 : f.specialUseSource === 'extension' ? 1 : 2;
    const roles = new Map<SystemLabel, ListResponse>();
    // A name match counts only at the top level (or directly under INBOX, the namespace on
    // some servers): `Projects/Archive` is a user folder.
    const topLevel = (f: ListResponse) => !f.parentPath || f.parentPath.toUpperCase() === INBOX;
    for (const folder of [...selectable].sort((a, b) => rank(a) - rank(b))) {
      const role =
        folder.path.toUpperCase() === INBOX ? 'inbox' : SPECIAL_USE[folder.specialUse ?? ''];
      if (!role || roles.has(role)) continue;
      if (NAMED_ROLES.has(role) && rank(folder) === 2 && !topLevel(folder)) continue;
      roles.set(role, folder);
    }
    // Then the user's preference for Archive, Trash, Junk, Sent and Drafts.
    for (const [role, path] of Object.entries(options.systemFolders ?? {}) as Array<
      [SystemLabel, string]
    >) {
      const folder = selectable.find((f) => f.path === path);
      if (folder && !roles.has(role) && ![...roles.values()].includes(folder))
        roles.set(role, folder);
    }
    const roleOf = new Map([...roles].map(([role, folder]) => [folder.path, role]));
    folderCache = selectable.map((folder) => {
      const systemId = roleOf.get(folder.path) ?? null;
      return {
        providerId: folder.path,
        name: folder.path.toUpperCase() === INBOX ? 'Inbox' : folder.name,
        parentProviderId:
          folder.parentPath && paths.has(folder.parentPath) ? folder.parentPath : null,
        type: systemId ? 'system' : 'user',
        systemId,
        isFolder: true,
        ...(folder.status?.uidValidity !== undefined
          ? { uidValidity: String(folder.status.uidValidity) }
          : {}),
      };
    });
    return folderCache;
  }

  async function folders(): Promise<ProviderFolder[]> {
    return folderCache ?? listFolders();
  }

  /** Finds a message by searching its Message-ID header in every folder (Inbox first). */
  async function searchForMessage(id: string): Promise<boolean> {
    const messageId = searchableMessageId(id);
    if (!messageId) return false;
    const all = await folders();
    const ordered = [...all].sort(
      (a, b) => Number(b.systemId === 'inbox') - Number(a.systemId === 'inbox'),
    );
    // The content hash this process assigned the ID for, if any: a search hit with the same
    // Message-ID but other content is a different message, not this one.
    const expectedHash = index.hashOf(id);
    let found = false;
    for (const folder of ordered) {
      await connection.withFolder('SEARCH', folder.providerId, async (client, mailbox) => {
        const uids = await searchUids(client, { header: { 'message-id': messageId } });
        const messages = await fetchMetadata(client, folder.providerId, mailbox, uids);
        for (const message of messages) {
          if (message.providerMessageId !== id) continue;
          if (expectedHash !== undefined && contentHashes.get(message) !== expectedHash) continue;
          found = true;
        }
      });
    }
    return found;
  }

  /**
   * `getMessages` only: base64 attachment sizes made exact from the part's first and last bytes
   * (a few small partial FETCHes per attachment), where BODYSTRUCTURE gives only the encoded
   * size. Bounded per message and per call (`budget`, shared across folders) so a message with
   * many parts cannot multiply the requests; the rest, and listing and sync, keep the estimate.
   */
  async function exactAttachmentSizes(
    client: ImapFlow,
    folder: string,
    messages: ProviderMessage[],
    budget: { parts: number },
  ): Promise<void> {
    for (const message of messages) {
      if (budget.parts <= 0) return;
      const parts = base64Parts(structures.get(message)).slice(0, EXACT_SIZE_PARTS_PER_MESSAGE);
      if (parts.length === 0) continue;
      const byPart = new Map(
        message.attachments.map((a) => [decodeAttachmentRef(a.providerRef)?.p, a] as const),
      );
      const uid = String(uidIn(message, folder));
      const read = async (part: string, start: number, maxLength: number) => {
        const fetched = await client.fetchOne(
          uid,
          { uid: true, bodyParts: [{ key: part, start, maxLength }] },
          { uid: true },
        );
        return fetched ? (fetched.bodyParts?.get(part) ?? null) : null;
      };
      /**
       * The part's real encoded length and last bytes. Servers' BODYSTRUCTURE sizes are not
       * always exact (some count more than the part holds), so the last bytes are found by
       * reading past the reported end: a short read ends at the real end; an empty one moves
       * the window back.
       */
      const realEnd = async (
        part: string,
        reported: number,
      ): Promise<{ size: number; tail: Buffer } | null> => {
        let window = 64;
        for (let attempt = 0; attempt < 4; attempt += 1) {
          const start = Math.max(0, reported - window);
          const requested = reported - start + 256;
          const bytes = await read(part, start, requested);
          if (bytes && bytes.length > 0 && bytes.length < requested)
            return { size: start + bytes.length, tail: bytes.subarray(-8) };
          // A full read: the part is longer than reported; no exact size from here.
          if (bytes && bytes.length >= requested) return null;
          if (start === 0) return null;
          window *= 8;
        }
        return null;
      };
      for (const { part, size } of parts) {
        const attachment = byPart.get(part);
        if (!attachment) continue;
        if (budget.parts <= 0) return;
        budget.parts -= 1;
        const head = await read(part, 0, EXACT_SIZE_HEAD_BYTES);
        const end = head ? await realEnd(part, size) : null;
        if (!head || !end) continue;
        const exact = safely(() => exactBase64Size(end.size, head, end.tail), null);
        if (exact !== null && exact >= 0) attachment.size = exact;
      }
    }
  }

  /** Fetches metadata for ids at their indexed placements; returns what was found. */
  async function fetchIndexed(ids: string[]): Promise<Map<string, ProviderMessage>> {
    const found = new Map<string, ProviderMessage>();
    const budget = { parts: EXACT_SIZE_PARTS_PER_CALL };
    const byFolder = new Map<string, Array<{ id: string; uid: number; uidValidity: string }>>();
    for (const id of ids) {
      const placement = index.locate(id)[0];
      if (!placement) continue;
      byFolder.set(placement.folder, [
        ...(byFolder.get(placement.folder) ?? []),
        { id, uid: placement.uid, uidValidity: placement.uidValidity },
      ]);
    }
    for (const [folder, entries] of byFolder) {
      await connection.withFolder('FETCH', folder, async (client, mailbox) => {
        const uidValidity = String(mailbox.uidValidity);
        const current = entries.filter((e) => e.uidValidity === uidValidity);
        for (const stale of entries.filter((e) => e.uidValidity !== uidValidity))
          index.forget(folder, stale.uid);
        const messages = await fetchMetadata(
          client,
          folder,
          mailbox,
          current.map((e) => e.uid),
        );
        await exactAttachmentSizes(client, folder, messages, budget);
        const fetchedUids = new Set<number>();
        for (const message of messages) {
          found.set(message.providerMessageId, message);
          fetchedUids.add(uidIn(message, folder));
        }
        for (const entry of current)
          if (!fetchedUids.has(entry.uid)) index.forget(folder, entry.uid);
      });
    }
    return found;
  }

  async function getMessages(ids: string[]): Promise<ProviderMessage[]> {
    await folders();
    const found = await fetchIndexed(ids);
    for (const id of ids) {
      if (found.has(id)) continue;
      if (await searchForMessage(id)) {
        const again = await fetchIndexed([id]);
        const message = again.get(id);
        if (message) found.set(id, message);
      }
    }
    return ids.flatMap((id) => {
      const message = found.get(id);
      return message ? [{ ...message, placements: index.placementsOf(id) }] : [];
    });
  }

  /** Runs `fn` against the message's current (folder, UID), searching for it if needed. */
  async function withMessage<T>(
    operation: string,
    id: string,
    fn: (client: ImapFlow, folder: string, uid: number, uidValidity: string) => Promise<T | null>,
  ): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      for (const placement of index.locate(id)) {
        const result = await connection.withFolder(
          operation,
          placement.folder,
          async (client, mailbox) => {
            if (String(mailbox.uidValidity) !== placement.uidValidity) return null;
            return fn(client, placement.folder, placement.uid, placement.uidValidity);
          },
        );
        if (result !== null) return result;
        index.forget(placement.folder, placement.uid);
      }
      if (attempt === 0 && !(await searchForMessage(id))) break;
    }
    throw new ProviderError('not_found', 'IMAP message not found');
  }

  async function getBody(id: string): Promise<ProviderBody> {
    const source = await withMessage('FETCH BODY', id, async (client, _folder, uid) => {
      const message = await client.fetchOne(
        String(uid),
        { uid: true, source: true },
        { uid: true },
      );
      return message && message.source ? message.source : null;
    });
    return (await parseMime(source)).body;
  }

  async function getRawMessage(
    id: string,
    options: { maxBytes: number },
  ): Promise<Uint8Array | null> {
    const found = await withMessage('FETCH SOURCE', id, async (client, _folder, uid) => {
      const message = await client.fetchOne(
        String(uid),
        { uid: true, size: true, source: { maxLength: options.maxBytes } },
        { uid: true },
      );
      if (!message) return null;
      // Larger than asked for: the source would be cut short, so none is returned.
      if (typeof message.size !== 'number' || message.size > options.maxBytes) return { raw: null };
      return message.source ? { raw: new Uint8Array(message.source) } : null;
    });
    return found.raw;
  }

  async function getAttachment(id: string, attachment: ProviderAttachment): Promise<Uint8Array> {
    const ref = decodeAttachmentRef(attachment.providerRef);
    if (!ref) throw new ProviderError('not_found', 'Malformed IMAP attachment reference');
    const download = async (client: ImapFlow, uid: number) => {
      const result = await client.download(String(uid), ref.p, { uid: true });
      return result.content ? readStream(result.content) : null;
    };
    // Fast path: the reference's own placement, when it is still valid.
    const direct = await connection
      .withFolder('FETCH PART', ref.f, async (client, mailbox) =>
        String(mailbox.uidValidity) === ref.v ? download(client, ref.u) : null,
      )
      .catch((error: unknown) => {
        if (error instanceof ProviderError && error.code === 'not_found') return null;
        throw error;
      });
    if (direct) return direct;
    // The message moved or the folder was reset: the part number is unchanged, find the message.
    return withMessage('FETCH PART', id, (client, _folder, uid) => download(client, uid));
  }

  async function getStartCursor(folderProviderId?: string): Promise<string> {
    const folder = folderProviderId ?? INBOX;
    const features = await connection.detectFeatures();
    await folders();
    // Hidden (`\Deleted`) drafts are not part of Drafts (see fetchMetadata).
    const all: SearchObject = isDraftsFolder(folder) ? { deleted: false } : { all: true };
    return connection.withFolder('SELECT', folder, async (client, mailbox) => {
      const uidNext = mailbox.uidNext;
      const state = {
        uidValidity: String(mailbox.uidValidity),
        uidNext,
        modseq: features.condstore && mailbox.highestModseq ? String(mailbox.highestModseq) : '0',
      };
      if (features.qresync) return encodeCursor(state);
      const below = (uids: number[]) => uids.filter((uid) => uid < uidNext);
      const uids = below(await searchUids(client, all));
      if (features.condstore) return encodeCursor({ ...state, uids });
      return encodeCursor({
        ...state,
        uids,
        unseen: below(await searchUids(client, { seen: false })),
        flagged: below(await searchUids(client, { flagged: true })),
      });
    });
  }

  async function sync(cursor: string, folderProviderId?: string): Promise<SyncResult> {
    const folder = folderProviderId ?? INBOX;
    const state = decodeCursor(cursor);
    const expired: SyncResult = { status: 'expired', folderProviderId: folder };
    if (!state) return expired;
    await folders(); // identities depend on which folder is Drafts
    const features = await connection.detectFeatures();
    if (!features.qresync && !state.uids) return expired; // taken on a server that had QRESYNC

    const status = await connection
      .run('STATUS', (client) =>
        client.status(folder, {
          uidValidity: true,
          uidNext: true,
          messages: true,
          highestModseq: features.condstore,
        }),
      )
      .catch((error: unknown) => {
        if (error instanceof ProviderError && error.code === 'not_found') return false as const;
        throw error;
      });
    if (!status || String(status.uidValidity) !== state.uidValidity) {
      index.dropFolder(folder);
      return expired;
    }
    // Nothing changed: no new UIDs, same message count, and (with CONDSTORE) the same modseq.
    if (
      features.condstore &&
      status.uidNext === state.uidNext &&
      status.highestModseq !== undefined &&
      String(status.highestModseq) === state.modseq &&
      (features.qresync || status.messages === state.uids?.length)
    )
      return { status: 'ok', changes: [], cursor, hasMore: false };

    const inDrafts = isDraftsFolder(folder);
    return connection.withFolder('SYNC', folder, async (client, mailbox): Promise<SyncResult> => {
      const uidValidity = String(mailbox.uidValidity);
      if (uidValidity !== state.uidValidity) {
        index.dropFolder(folder);
        return expired;
      }
      const changes: ProviderChange[] = [];
      const modseq =
        features.condstore && mailbox.highestModseq ? String(mailbox.highestModseq) : '0';

      // 1. New messages: every UID at or above the stored UIDNEXT, in batches.
      const newUids = (await searchUids(client, { uid: `${state.uidNext}:*` }))
        .filter((uid) => uid >= state.uidNext)
        .sort((a, b) => a - b);
      const batch = newUids.slice(0, syncBatchSize);
      const hasMore = batch.length < newUids.length;
      const added = await fetchMetadata(client, folder, mailbox, batch);
      for (const message of added) changes.push({ type: 'upsert', message });
      const addedUids = added.map((m) => uidIn(m, folder));
      const uidNext = hasMore ? batch.at(-1)! + 1 : Math.max(mailbox.uidNext, state.uidNext);

      // 2. Expunges, and 3. flag changes on messages that existed at the cursor.
      const vanished: number[] = [];
      let changedFlags: Array<{ uid: number; unread: boolean; starred: boolean }> = [];
      let remaining: number[] = [];
      let unseen: number[] | undefined;
      let flagged: number[] | undefined;

      if (features.condstore && state.uidNext > 1) {
        const onExpunge = (event: { path: string; uid?: number }) => {
          if (event.path === folder && event.uid !== undefined) vanished.push(event.uid);
        };
        client.on('expunge', onExpunge);
        try {
          for await (const message of client.fetch(
            `1:${state.uidNext - 1}`,
            { uid: true, flags: true },
            { uid: true, changedSince: BigInt(state.modseq) },
          )) {
            if (message.uid >= state.uidNext) continue;
            const flags = message.flags ?? new Set<string>();
            // A draft hidden with `\Deleted` is gone from Drafts (see fetchMetadata).
            if (inDrafts && flags.has('\\Deleted')) {
              vanished.push(message.uid);
              continue;
            }
            changedFlags.push({
              uid: message.uid,
              unread: !flags.has('\\Seen'),
              starred: flags.has('\\Flagged'),
            });
          }
        } finally {
          client.off('expunge', onExpunge);
        }
      }

      if (!features.qresync) {
        // Without QRESYNC, diff the UID set only when the count shows something disappeared.
        const known = state.uids ?? [];
        const expected = known.length + newUids.length;
        // Drafts: always diff against the undeleted set, since hiding a draft with `\Deleted`
        // does not change the message count.
        const present = inDrafts
          ? new Set(await searchUids(client, { deleted: false }))
          : mailbox.exists === expected
            ? null
            : new Set(await searchUids(client, { all: true }));
        for (const uid of known) if (present && !present.has(uid)) vanished.push(uid);
        const gone = new Set(vanished);
        remaining = known.filter((uid) => !gone.has(uid));
      }
      if (!features.condstore) {
        const tracked = new Set([...remaining, ...addedUids]);
        unseen = (await searchUids(client, { seen: false })).filter((uid) => tracked.has(uid));
        flagged = (await searchUids(client, { flagged: true })).filter((uid) => tracked.has(uid));
        const wasUnseen = new Set(state.unseen);
        const wasFlagged = new Set(state.flagged);
        const isUnseen = new Set(unseen);
        const isFlagged = new Set(flagged);
        changedFlags = remaining
          .filter(
            (uid) =>
              wasUnseen.has(uid) !== isUnseen.has(uid) ||
              wasFlagged.has(uid) !== isFlagged.has(uid),
          )
          .map((uid) => ({ uid, unread: isUnseen.has(uid), starred: isFlagged.has(uid) }));
      }

      // Deletions: named when the index (or a seed) knows the UID; otherwise reported by location
      // and the engine maps (folder, UIDVALIDITY, UID) to its message. VANISHED (EARLIER) may also
      // name UIDs nobody ever had; the engine ignores those.
      for (const uid of [...new Set(vanished)].sort((a, b) => a - b)) {
        if (uid >= state.uidNext) continue;
        const id = index.idAt(folder, uidValidity, uid);
        if (id === undefined) {
          changes.push({
            type: 'expunge',
            folderProviderId: folder,
            uidValidity,
            uid: String(uid),
          });
          continue;
        }
        index.forget(folder, uid);
        // Another UID still holds it here (a draft's other copy): its placement moved.
        if (index.uidOf(id, folder) !== undefined)
          changes.push({
            type: 'update',
            providerMessageId: id,
            placements: index.placementsOf(id),
          });
        else changes.push({ type: 'delete', providerMessageId: id, folderProviderId: folder });
      }

      // Flag updates: resolve identities from the index, fetching headers for unknown UIDs.
      const unknown = changedFlags.filter(
        (c) => index.idAt(folder, uidValidity, c.uid) === undefined,
      );
      if (unknown.length > 0)
        await fetchMetadata(
          client,
          folder,
          mailbox,
          unknown.map((c) => c.uid),
        );
      for (const change of changedFlags) {
        const id = index.idAt(folder, uidValidity, change.uid);
        if (id === undefined) continue; // expunged meanwhile; the next round reports it
        changes.push({
          type: 'update',
          providerMessageId: id,
          unread: change.unread,
          starred: change.starred,
          placements: index.placementsOf(id),
        });
      }

      const next = { uidValidity, uidNext, modseq };
      if (features.qresync) return { status: 'ok', changes, cursor: encodeCursor(next), hasMore };
      const uids = [...remaining, ...addedUids];
      return {
        status: 'ok',
        changes,
        cursor: encodeCursor(
          features.condstore ? { ...next, uids } : { ...next, uids, unseen, flagged },
        ),
        hasMore,
      };
    });
  }

  async function listMessages(window: ListWindow, folderProviderId?: string): Promise<ListResult> {
    const folder = folderProviderId ?? INBOX;
    if (window.limit <= 0) return { messages: [], nextPageToken: null };
    const token = decodePageToken<{ v: string; b: number }>(window.pageToken);
    await folders();
    return connection.withFolder('LIST MESSAGES', folder, async (client, mailbox) => {
      const uidValidity = String(mailbox.uidValidity);
      if (token && token.v !== uidValidity)
        throw new ProviderError('cursor_expired', 'IMAP folder was reset while listing');
      // `mailbox.uidNext` is from when the folder was selected, and a folder can stay selected
      // across calls: a first page asks the server up to `*` so newer messages are not missed.
      const below = token?.b ?? Number.POSITIVE_INFINITY;
      if (below <= 1) return { messages: [], nextPageToken: null };
      const range = token ? `1:${token.b - 1}` : '1:*';
      const candidates = (await searchUids(client, { uid: range, ...windowCriteria(window) }))
        .filter((uid) => uid < below)
        .sort((a, b) => b - a);
      const messages: ProviderMessage[] = [];
      let consumed = 0;
      let last = candidates[0] ?? 0;
      while (messages.length < window.limit && consumed < candidates.length) {
        const chunk = candidates.slice(consumed, consumed + window.limit);
        const fetched = new Map(
          (await fetchMetadata(client, folder, mailbox, chunk)).map((m) => [uidIn(m, folder), m]),
        );
        for (const uid of chunk) {
          consumed += 1;
          last = uid;
          const message = fetched.get(uid);
          if (message && inWindow(message.internalDate, window)) messages.push(message);
          if (messages.length === window.limit) break;
        }
      }
      return {
        messages,
        nextPageToken:
          consumed < candidates.length ? encodePageToken({ v: uidValidity, b: last }) : null,
      };
    });
  }

  async function search(query: string, window: ListWindow): Promise<ListResult> {
    if (window.limit <= 0) return { messages: [], nextPageToken: null };
    const criteria = withWindow(toSearchObject(query), windowCriteria(window));
    const all = await folders();
    // Gmail-style servers keep every message in the All folder; elsewhere search every folder
    // except Trash and Spam.
    const allMail = all.find((f) => f.systemId === 'all');
    const scope = allMail
      ? [allMail]
      : all.filter((f) => f.systemId !== 'trash' && f.systemId !== 'spam');
    const token =
      decodePageToken<Record<string, { v: string; b: number | null }>>(window.pageToken) ?? {};

    // Per folder: matching UIDs newest first, with the first `limit` fetched.
    interface Stream {
      folder: string;
      uidValidity: string;
      below: number;
      uids: number[];
      messages: Map<number, ProviderMessage>;
      position: number;
    }
    const streams: Stream[] = [];
    for (const folder of scope) {
      const previous = token[folder.providerId];
      if (previous && previous.b === null) continue; // exhausted on an earlier page
      await connection.withFolder('SEARCH', folder.providerId, async (client, mailbox) => {
        const uidValidity = String(mailbox.uidValidity);
        const below =
          previous && previous.v === uidValidity && previous.b ? previous.b : mailbox.uidNext;
        if (below <= 1) return;
        const uids = (await searchUids(client, { ...criteria, uid: `1:${below - 1}` }))
          .filter((uid) => uid < below)
          .sort((a, b) => b - a);
        const fetched = await fetchMetadata(
          client,
          folder.providerId,
          mailbox,
          uids.slice(0, window.limit),
        );
        const messages = new Map(fetched.map((m) => [uidIn(m, folder.providerId), m]));
        streams.push({
          folder: folder.providerId,
          uidValidity,
          below,
          uids,
          messages,
          position: 0,
        });
      });
    }

    // K-way merge by INTERNALDATE so each folder is consumed as a newest-first prefix of what
    // was fetched.
    const results = new Map<string, ProviderMessage>();
    const fetchedCount = (s: Stream) => Math.min(s.uids.length, window.limit);
    const consume = (s: Stream) => {
      s.below = s.uids[s.position]!;
      s.position += 1;
    };
    merge: while (results.size < window.limit) {
      let best: Stream | null = null;
      let bestMessage: ProviderMessage | undefined;
      for (const stream of streams) {
        if (stream.position >= fetchedCount(stream)) continue;
        const message = stream.messages.get(stream.uids[stream.position]!);
        if (!message) {
          consume(stream); // expunged between SEARCH and FETCH
          continue merge;
        }
        if (!bestMessage || message.internalDate > bestMessage.internalDate) {
          best = stream;
          bestMessage = message;
        }
      }
      if (!best || !bestMessage) break;
      consume(best);
      if (inWindow(bestMessage.internalDate, window))
        results.set(bestMessage.providerMessageId, bestMessage);
    }

    const nextToken: Record<string, { v: string; b: number | null }> = { ...token };
    let more = false;
    for (const stream of streams) {
      const exhausted = stream.position >= stream.uids.length;
      if (!exhausted) more = true;
      nextToken[stream.folder] = { v: stream.uidValidity, b: exhausted ? null : stream.below };
    }
    const messages = [...results.values()]
      .map((m) => ({ ...m, placements: index.placementsOf(m.providerMessageId) }))
      .sort((a, b) => b.internalDate.getTime() - a.internalDate.getTime());
    return { messages, nextPageToken: more ? encodePageToken(nextToken) : null };
  }

  /** The metadata FETCH for writes and compose, with the folder roles identities depend on. */
  const writeFetchMetadata: typeof fetchMetadata = async (client, folder, mailbox, uids) => {
    await folders();
    return fetchMetadata(client, folder, mailbox, uids);
  };

  const writes = createImapWrites({
    connection: writeConnection,
    index,
    fetchMetadata: writeFetchMetadata,
    searchForMessage,
    ...(options.writeHooks ? { hooks: options.writeHooks } : {}),
  });

  const compose = createImapCompose({
    connection: writeConnection,
    index,
    fetchMetadata: writeFetchMetadata,
    folders,
    ...(options.smtp ? { smtp: options.smtp } : {}),
    transport: {
      ...options.smtpTransport,
      ...(options.hostPolicy ? { hostPolicy: options.hostPolicy } : {}),
      ...(options.resolveHost ? { resolveHost: options.resolveHost } : {}),
    },
    ...(options.composeHooks ? { hooks: options.composeHooks } : {}),
  });

  return {
    provider: 'imap',
    ...writes,
    ...compose.methods,
    /**
     * Known once a connection has logged in (CAPABILITY after login): writes are off on Gmail's
     * IMAP (X-GM-EXT-1); moves need MOVE or UIDPLUS. Before that, nothing is claimed. Compose:
     * `send` once SMTP is set up, `draftSync` (provider drafts in the Drafts folder, local on
     * Gmail's IMAP, without a Drafts folder, or when replaced drafts cannot be removed), and
     * `maxAttachmentBytes` from the SMTP server's SIZE once a send has seen it.
     */
    get capabilities(): MailboxCapabilities {
      const features = connection.features ?? writeConnection.features;
      const write = features !== null && !features.gmail;
      return {
        multiLabel: false,
        categories: false,
        folders: true,
        serverSearch: true,
        write,
        move: write && (features.move || features.uidplus),
        ...compose.capabilities(features, folderCache),
      };
    },
    getProfile() {
      const username = context.credentials.username ?? '';
      return Promise.resolve({
        address: options.address ?? username,
        displayName: options.displayName ?? null,
      });
    },
    listFolders,
    listMessages,
    getMessages,
    getBody,
    getAttachment,
    getRawMessage,
    getStartCursor,
    sync,
    search,
    seedIdentities(entries) {
      for (const entry of entries) {
        const uid = Number(entry.uid);
        if (!entry.uidValidity || !/^\d+$/.test(entry.uidValidity)) continue;
        if (!Number.isSafeInteger(uid) || uid <= 0) continue;
        index.seed(entry.folderProviderId, entry.uidValidity, uid, entry.providerMessageId);
      }
    },
    serverFeatures: () => connection.detectFeatures(),
    close: async () => {
      await Promise.all([connection.close(), writeConnection.close()]);
    },
  };
}
