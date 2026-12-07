// SPDX-License-Identifier: AGPL-3.0-only

// IMAP compose: provider drafts in the Drafts folder, sending over SMTP and the Sent copy. Runs
// on the adapter's write connection and shares its MessageIndex.
//
// Invariants (named where they are relied on):
//
// C1 Drafts replace in this order: APPEND the new version with `\Draft`, take its UID (APPENDUID,
//    else a Message-ID search above the UIDNEXT captured before the APPEND), record it in the
//    index (the draft's link), and only then remove the previous UID. The previous UID is
//    removed only after its Message-ID header was fetched in the same selected session and
//    matched exactly; nothing else in the folder is touched. While both copies exist they are
//    one draft (the `<id>#draft` identity, see message.ts), so sync shows one draft and never a
//    `#hash8` pair.
// C2 Removal: with UIDPLUS, `UID STORE +FLAGS (\Deleted)` then `UID EXPUNGE` of that UID; with
//    MOVE only, `UID MOVE` to Trash; with neither, `\Deleted` without any expunge (hidden: sync
//    and other clients skip it). A bare `EXPUNGE` is never sent (commands.ts has none). When even
//    `\Deleted` is refused, drafts become local-only (`draftSync: 'local'`).
// C3 Sent copy exactly once: before the APPEND to Sent, `UID SEARCH HEADER Message-ID` (matched
//    exactly) finds a copy the server saved itself; `smtpSavesSent` only says how long to keep
//    looking (up to 30 s), never whether to look. The APPEND carries `\Seen`. A failure to store
//    the copy never fails a send the SMTP server accepted.
// C4 `findSent` reads as sent only a Sent copy with the Message-ID, and otherwise answers
//    `unknown`, never `not_sent`: a provider draft proves nothing over SMTP (submission and
//    Drafts are independent), and adapter memory is no proof either (another runner or a restart
//    may have sent since). A send that provably delivered nothing says so in its own error
//    (`SmtpNotSentError`, `notSent: true`), which the send pipeline requeues as a fresh send.
import type { ImapFlow, MailboxObject } from 'imapflow';
import { ProviderError, SendRefusedError } from '../adapter.ts';
import type {
  OutgoingMessage,
  ProviderDraftRef,
  ProviderDraftState,
  ProviderFolder,
  ProviderMessage,
  SendReceipt,
} from '../adapter.ts';
import { rootThreadKey } from '../mime.ts';
import { collect, envelopeOf } from '../mime-build.ts';
import { uidExpunge, uidMove, uidStore } from './commands.ts';
import { isFolderMissing, toProviderError } from './connection.ts';
import type { ImapConnection, ImapServerFeatures } from './connection.ts';
import { encodeUidSet } from './cursor.ts';
import { parseHeaderFields } from './message.ts';
import { attachmentLimitFromSize, sendSmtp } from './smtp.ts';
import type { SmtpServer, SmtpTransportOptions } from './smtp.ts';

/** The SMTP login a send uses, read fresh at every use. */
export interface SmtpCredentials {
  server: SmtpServer;
  username: string;
  password: string;
  /** The server has stored Sent copies itself before (`providerConfig.smtpSavesSent`). */
  savesSent?: boolean;
}

/** IMAP's receipt: `savedByServer` when the SMTP server stored the Sent copy itself. */
export interface ImapSendReceipt extends SendReceipt {
  savedByServer?: true;
}

export interface ImapSmtpOptions {
  /** The current SMTP login; null when the mailbox has no SMTP server set up. */
  credentials(): Promise<SmtpCredentials | null>;
  /** Whether SMTP was set up when the adapter was built (`capabilities.send` until it reads). */
  configured?: boolean;
}

export interface ImapComposeHooks {
  /** Tests only: after a draft's new version is appended and linked, before the old one goes. */
  afterDraftAppend?: () => void | Promise<void>;
  /** Tests only: after the SMTP server accepted a message, before the Sent copy. */
  afterSmtpAccepted?: () => void | Promise<void>;
}

export interface ImapComposeDeps {
  connection: ImapConnection;
  index: { forget(path: string, uid: number): void };
  fetchMetadata(
    client: ImapFlow,
    folder: string,
    mailbox: MailboxObject,
    uids: number[],
  ): Promise<ProviderMessage[]>;
  folders(): Promise<ProviderFolder[]>;
  smtp?: ImapSmtpOptions;
  transport: SmtpTransportOptions;
  hooks?: ImapComposeHooks;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Longest wait for a copy the SMTP server saves itself (C3). */
const SAVED_COPY_WAIT_MS = 30_000;
const SAVED_COPY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000];
/** Drafts listed per `listDrafts` page. */
const DRAFTS_PAGE = 100;

type RemovalPath = 'expunged' | 'moved' | 'hidden';

function validUid(value: string): number | null {
  const uid = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(uid) && uid > 0 ? uid : null;
}

function encodePageToken(token: { v: string; b: number }): string {
  return Buffer.from(JSON.stringify(token)).toString('base64url');
}

function decodePageToken(token: string | undefined): { v: string; b: number } | null {
  if (!token) return null;
  try {
    const value = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as unknown;
    const { v, b } = value as { v?: unknown; b?: unknown };
    if (typeof v === 'string' && typeof b === 'number') return { v, b };
  } catch {
    // fall through
  }
  throw new ProviderError('provider', 'Malformed IMAP page token');
}

/**
 * Of `uids` in the selected folder, those whose Message-ID header is exactly `messageId` (and,
 * unless `includeDeleted`, not flagged `\Deleted`), ascending.
 */
async function verifiedUids(
  client: ImapFlow,
  uids: number[],
  messageId: string,
  includeDeleted = false,
): Promise<number[]> {
  if (uids.length === 0) return [];
  const fetched = await client.fetchAll(
    encodeUidSet(uids),
    { uid: true, flags: true, headers: ['message-id'] },
    { uid: true },
  );
  return fetched
    .filter((m) => uids.includes(m.uid))
    .filter((m) => parseHeaderFields(m.headers).messageId === messageId)
    .filter((m) => includeDeleted || !(m.flags ?? new Set<string>()).has('\\Deleted'))
    .map((m) => m.uid)
    .sort((a, b) => a - b);
}

/** UIDs in the selected folder carrying exactly `messageId` (optionally only `>= fromUid`). */
async function findMessageId(
  client: ImapFlow,
  messageId: string,
  fromUid?: number,
): Promise<number[]> {
  const result = await client.search(
    {
      header: { 'message-id': messageId },
      ...(fromUid !== undefined ? { uid: `${fromUid}:*` } : {}),
    },
    { uid: true },
  );
  // SEARCH HEADER matches substrings, and `n:*` always matches the highest UID: verify both.
  const uids = (result ? [...result] : []).filter((uid) => fromUid === undefined || uid >= fromUid);
  return verifiedUids(client, uids, messageId);
}

export function createImapCompose(deps: ImapComposeDeps) {
  const { connection, index } = deps;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const state = {
    smtpConfigured: deps.smtp?.configured ?? deps.smtp !== undefined,
    maxMessageBytes: null as number | null,
    /** The SMTP server was seen storing a Sent copy itself (in this process). */
    savesSent: false,
    /** Removing or hiding a replaced draft was refused (C2): drafts stay local. */
    removalRefused: false,
  };

  const features = (): Promise<ImapServerFeatures> => connection.detectFeatures();

  async function roleFolder(role: 'draft' | 'sent' | 'trash'): Promise<string | null> {
    return (await deps.folders()).find((f) => f.systemId === role)?.providerId ?? null;
  }

  async function draftsFolder(serverFeatures: ImapServerFeatures): Promise<string> {
    if (serverFeatures.gmail)
      throw new ProviderError('not_supported', 'IMAP drafts are off for Gmail; link with Google');
    const folder = await roleFolder('draft');
    if (!folder) throw new ProviderError('not_supported', 'IMAP server has no Drafts folder');
    return folder;
  }

  /** The metadata of `uid` in the selected folder (assigns and records its identity). */
  async function metadataOf(
    client: ImapFlow,
    folder: string,
    mailbox: MailboxObject,
    uid: number,
  ): Promise<ProviderMessage | null> {
    const [message] = await deps.fetchMetadata(client, folder, mailbox, [uid]);
    return message ?? null;
  }

  /**
   * APPENDs `raw` to `folder` and finds the new copy's UID (C1): APPENDUID when the server has
   * UIDPLUS, else the highest copy with the Message-ID at or above the UIDNEXT captured first.
   */
  async function append(
    folder: string,
    raw: Buffer,
    flags: string[],
    messageId: string,
    serverFeatures: ImapServerFeatures,
    date?: Date,
  ): Promise<{ uid: number; uidValidity: string; message: ProviderMessage | null }> {
    const status = await connection.run('STATUS', (client) =>
      client.status(folder, { uidNext: true, uidValidity: true }),
    );
    const before = status || { uidNext: undefined, uidValidity: undefined };
    // Errors become ProviderErrors inside, so the connection never re-runs an APPEND that may
    // have landed (a second copy is what C3 exists to avoid).
    const appended = await connection.run('APPEND', async (client) => {
      try {
        return await client.append(folder, raw, flags, date);
      } catch (error) {
        throw toProviderError(error, 'APPEND');
      }
    });
    if (!appended) throw new ProviderError('provider', 'IMAP APPEND failed');
    return connection.withFolder('APPEND', folder, async (client, mailbox) => {
      const uidValidity = String(mailbox.uidValidity);
      // ImapFlow guesses a UID from the sequence number when APPENDUID is missing; only a
      // reported APPENDUID (with its UIDVALIDITY) is taken as is.
      let uid =
        serverFeatures.uidplus &&
        appended.uid !== undefined &&
        appended.uidValidity !== undefined &&
        String(appended.uidValidity) === uidValidity
          ? appended.uid
          : null;
      if (uid === null) {
        const bound =
          before.uidValidity !== undefined && String(before.uidValidity) === uidValidity
            ? before.uidNext
            : undefined;
        const found = await findMessageId(client, messageId, bound);
        uid = found.at(-1) ?? null;
      }
      if (uid === null) throw new ProviderError('provider', 'IMAP appended message not found');
      return { uid, uidValidity, message: await metadataOf(client, folder, mailbox, uid) };
    });
  }

  /** Removes or hides verified `uids` in the selected folder (C2). */
  async function removeUids(
    client: ImapFlow,
    folder: string,
    uids: number[],
    serverFeatures: ImapServerFeatures,
    trash: string | null,
  ): Promise<RemovalPath> {
    let path: RemovalPath;
    if (serverFeatures.uidplus) {
      await uidStore(client, uids, 'add', ['\\Deleted']);
      await uidExpunge(client, uids);
      path = 'expunged';
    } else if (serverFeatures.move && trash && trash !== folder) {
      await uidMove(client, uids, trash);
      path = 'moved';
    } else {
      await uidStore(client, uids, 'add', ['\\Deleted']);
      path = 'hidden';
    }
    for (const uid of uids) index.forget(folder, uid);
    return path;
  }

  /** A removal the server refused (not a network failure): drafts become local-only. */
  function refusedRemoval(error: unknown): boolean {
    return (
      error instanceof ProviderError &&
      ((error.code === 'provider' && / refused$/.test(error.message)) ||
        (error.code === 'invalid_request' && /read-only/.test(error.message)))
    );
  }

  async function saveDraft(
    message: OutgoingMessage,
    ref?: ProviderDraftRef,
  ): Promise<{ ref: ProviderDraftRef; version: string; rfcMessageId: string }> {
    if (ref && ref.provider !== 'imap')
      throw new ProviderError('invalid_request', 'Not an IMAP draft reference');
    if (!message.raw)
      throw new ProviderError('invalid_request', 'IMAP drafts need the raw message');
    const serverFeatures = await features();
    const folder = await draftsFolder(serverFeatures);
    const raw = await collect(message.raw.keepBcc());
    // C1: append, link, then remove the previous version.
    const appended = await append(
      folder,
      raw,
      ['\\Draft', '\\Seen'],
      message.rfcMessageId,
      serverFeatures,
    );
    const next: ProviderDraftRef = {
      provider: 'imap',
      folder,
      uidValidity: appended.uidValidity,
      uid: String(appended.uid),
      rfcMessageId: message.rfcMessageId,
    };
    await deps.hooks?.afterDraftAppend?.();
    if (ref) await removePrevious(ref, next, serverFeatures);
    return { ref: next, version: next.uid, rfcMessageId: message.rfcMessageId };
  }

  /**
   * Removes the replaced version: only the previous UID, only after its Message-ID matched in
   * this session (C1). Its failure never fails the save (the new version is already stored and
   * linked; an old copy left behind is the same draft): a refusal turns drafts local (C2).
   */
  async function removePrevious(
    previous: Extract<ProviderDraftRef, { provider: 'imap' }>,
    current: Extract<ProviderDraftRef, { provider: 'imap' }>,
    serverFeatures: ImapServerFeatures,
  ): Promise<void> {
    const uid = validUid(previous.uid);
    if (uid === null) return;
    if (
      previous.folder === current.folder &&
      previous.uidValidity === current.uidValidity &&
      previous.uid === current.uid
    )
      return;
    const trash = !serverFeatures.uidplus && serverFeatures.move ? await roleFolder('trash') : null;
    try {
      await connection.withFolder(
        'STORE',
        previous.folder,
        async (client, mailbox) => {
          // Another UIDVALIDITY: the previous UID names nothing we can verify; leave it.
          if (String(mailbox.uidValidity) !== previous.uidValidity) return;
          const verified = await verifiedUids(client, [uid], previous.rfcMessageId);
          if (verified.length === 0) return;
          await removeUids(client, previous.folder, verified, serverFeatures, trash);
        },
        'write',
      );
    } catch (error) {
      if (refusedRemoval(error)) state.removalRefused = true;
      else if (!(error instanceof ProviderError)) throw error;
    }
  }

  async function getDraft(ref: ProviderDraftRef): Promise<ProviderDraftState | null> {
    if (ref.provider !== 'imap')
      throw new ProviderError('invalid_request', 'Not an IMAP draft reference');
    const found = await connection
      .withFolder('SEARCH', ref.folder, async (client, mailbox) => {
        // The newest copy with the draft's Message-ID is its current version (an older one may
        // still exist between a replace's APPEND and removal, or hidden with `\Deleted`).
        const uids = await findMessageId(client, ref.rfcMessageId);
        const uid = uids.at(-1);
        return uid === undefined ? null : { uid, uidValidity: String(mailbox.uidValidity) };
      })
      .catch((error: unknown) => {
        // The Drafts folder itself is gone: so is the draft. Anything else is no proof.
        if (isFolderMissing(error)) return null;
        throw error;
      });
    if (!found) return null;
    return {
      ref: { ...ref, uidValidity: found.uidValidity, uid: String(found.uid) },
      version: String(found.uid),
      rfcMessageId: ref.rfcMessageId,
    };
  }

  /**
   * Removes the copies of the draft (its exact Message-ID) up to the version `ref` names: the
   * referenced UID and older ones (a replaced version left behind). A newer copy (another client
   * saved an edit meanwhile, e.g. during a send's undo window) is never removed: its text is not
   * ours to lose. When the folder's UIDVALIDITY changed, versions cannot be told apart and
   * nothing is removed.
   */
  async function deleteDraft(ref: ProviderDraftRef): Promise<void> {
    if (ref.provider !== 'imap')
      throw new ProviderError('invalid_request', 'Not an IMAP draft reference');
    const serverFeatures = await features();
    if (serverFeatures.gmail)
      throw new ProviderError('not_supported', 'IMAP drafts are off for Gmail; link with Google');
    const trash = !serverFeatures.uidplus && serverFeatures.move ? await roleFolder('trash') : null;
    await connection
      .withFolder(
        'STORE',
        ref.folder,
        async (client, mailbox) => {
          const upTo = validUid(ref.uid);
          if (upTo === null || String(mailbox.uidValidity) !== ref.uidValidity) return;
          const uids = (await findMessageId(client, ref.rfcMessageId)).filter((uid) => uid <= upTo);
          if (uids.length > 0) await removeUids(client, ref.folder, uids, serverFeatures, trash);
        },
        'write',
      )
      .catch((error: unknown) => {
        if (isFolderMissing(error)) return;
        throw error;
      });
  }

  async function listDrafts(pageToken?: string): Promise<{
    drafts: Array<{ ref: ProviderDraftRef; messageId: string }>;
    nextPageToken: string | null;
  }> {
    const serverFeatures = await features();
    const folder = await draftsFolder(serverFeatures);
    const token = decodePageToken(pageToken);
    return connection.withFolder('LIST DRAFTS', folder, async (client, mailbox) => {
      const uidValidity = String(mailbox.uidValidity);
      if (token && token.v !== uidValidity)
        throw new ProviderError('cursor_expired', 'IMAP Drafts folder was reset while listing');
      const below = token?.b ?? mailbox.uidNext;
      if (below <= 1) return { drafts: [], nextPageToken: null };
      const result = await client.search({ uid: `1:${below - 1}`, deleted: false }, { uid: true });
      const uids = (result ? [...result] : []).filter((uid) => uid < below).sort((a, b) => b - a);
      const page = uids.slice(0, DRAFTS_PAGE);
      // The adapter's metadata (identities recorded; older copies of a draft left out).
      const messages = await deps.fetchMetadata(client, folder, mailbox, page);
      const drafts = messages.flatMap((message) => {
        const uid = message.placements.find((p) => p.folderProviderId === folder)?.uid;
        if (!message.rfcMessageId || !uid) return [];
        return [
          {
            ref: {
              provider: 'imap' as const,
              folder,
              uidValidity,
              uid,
              rfcMessageId: message.rfcMessageId,
            },
            messageId: message.providerMessageId,
          },
        ];
      });
      return {
        drafts,
        nextPageToken:
          uids.length > page.length ? encodePageToken({ v: uidValidity, b: page.at(-1)! }) : null,
      };
    });
  }

  async function smtpLogin(): Promise<SmtpCredentials | null> {
    if (!deps.smtp) return null;
    const login = await deps.smtp.credentials();
    state.smtpConfigured = login !== null;
    return login;
  }

  /** The Sent copy with `messageId`, when one exists (matched exactly, C3). */
  async function findSentCopy(sent: string, messageId: string): Promise<ProviderMessage | null> {
    return connection
      .withFolder('SEARCH', sent, async (client, mailbox) => {
        const uid = (await findMessageId(client, messageId)).at(0);
        return uid === undefined ? null : metadataOf(client, sent, mailbox, uid);
      })
      .catch((error: unknown) => {
        if (isFolderMissing(error)) return null;
        throw error;
      });
  }

  /** C3: looks for a copy the server saved, then APPENDs ours with `\Seen` when there is none. */
  async function storeSentCopy(
    message: OutgoingMessage,
    ids: string[],
    sentAt: Date,
    savesSentHint: boolean,
  ): Promise<{ copy: ProviderMessage | null; savedByServer: boolean }> {
    const sent = await roleFolder('sent');
    if (!sent) return { copy: null, savedByServer: false };
    const deadline = now() + (savesSentHint || state.savesSent ? SAVED_COPY_WAIT_MS : 0);
    for (let attempt = 0; ; attempt += 1) {
      for (const id of ids) {
        const copy = await findSentCopy(sent, id);
        if (copy) {
          state.savesSent = true;
          return { copy, savedByServer: true };
        }
      }
      const delay = SAVED_COPY_DELAYS_MS[Math.min(attempt, SAVED_COPY_DELAYS_MS.length - 1)]!;
      if (now() + delay > deadline) break;
      await sleep(delay);
    }
    const serverFeatures = await features();
    // Gmail's IMAP is read-only here, and its SMTP stores the copy itself.
    if (serverFeatures.gmail || !message.raw) return { copy: null, savedByServer: false };
    const raw = await collect(message.raw.keepBcc());
    const appended = await append(
      sent,
      raw,
      ['\\Seen'],
      message.rfcMessageId,
      serverFeatures,
      sentAt,
    );
    return { copy: appended.message, savedByServer: false };
  }

  function receiptOf(
    message: Pick<OutgoingMessage, 'references' | 'inReplyTo'>,
    copy: ProviderMessage | null,
    storedId: string,
    sentAt: Date,
  ): SendReceipt {
    return {
      providerMessageId: copy?.providerMessageId ?? storedId,
      providerThreadId:
        copy?.providerThreadId ??
        rootThreadKey({
          references: message.references,
          inReplyTo: message.inReplyTo,
          rfcMessageId: storedId,
        }) ??
        storedId,
      rfcMessageId: copy?.rfcMessageId ?? storedId,
      sentAt,
    };
  }

  /**
   * Submits `message.raw.dropBcc` over SMTP to every recipient (Bcc in the envelope only), then
   * stores the Sent copy once (C3). `draft` is not used: the Drafts copy is the caller's to
   * delete once the send is recorded.
   */
  async function send(message: OutgoingMessage): Promise<SendReceipt> {
    const login = await smtpLogin();
    if (!login)
      throw new SendRefusedError('send_not_allowed', 'IMAP mailbox has no SMTP server set up');
    if (!message.raw) throw new ProviderError('invalid_request', 'IMAP sends need the raw message');
    const envelope = envelopeOf(message);
    const data = await collect(message.raw.dropBcc());
    // C4: a failure proving nothing was delivered throws `SmtpNotSentError` (`notSent`), which
    // the caller requeues; everything else after this point may have been sent.
    const result = await sendSmtp(login, envelope, data, deps.transport);
    const serverMessageId = result.serverMessageId;
    state.maxMessageBytes = result.maxMessageBytes;
    const sentAt = new Date(now());
    await deps.hooks?.afterSmtpAccepted?.();
    // A server that rewrites the Message-ID says so in its reply; its copies carry that one.
    const storedId = serverMessageId ?? message.rfcMessageId;
    let stored: { copy: ProviderMessage | null; savedByServer: boolean } = {
      copy: null,
      savedByServer: false,
    };
    try {
      stored = await storeSentCopy(
        message,
        [...new Set([storedId, message.rfcMessageId])],
        sentAt,
        login.savesSent === true,
      );
    } catch {
      // The message went out: a missing Sent copy must not turn into a failed (resent) send.
    }
    const receipt: ImapSendReceipt = receiptOf(message, stored.copy, storedId, sentAt);
    // Tells the send pipeline to remember `smtpSavesSent` (how long to look next time).
    if (stored.savedByServer) receipt.savedByServer = true;
    return receipt;
  }

  async function findSent(query: {
    rfcMessageId: string;
    draft?: ProviderDraftRef;
  }): Promise<'not_sent' | SendReceipt | 'unknown'> {
    const sent = await roleFolder('sent');
    const copy = sent ? await findSentCopy(sent, query.rfcMessageId) : null;
    if (copy)
      return receiptOf(
        { references: copy.references, inReplyTo: copy.inReplyTo },
        copy,
        query.rfcMessageId,
        copy.internalDate,
      );
    return 'unknown';
  }

  /** Compose capabilities, once the server's extensions are known. */
  function capabilities(
    serverFeatures: ImapServerFeatures | null,
    folders: ProviderFolder[] | null,
  ) {
    const hasDrafts = folders === null || folders.some((f) => f.systemId === 'draft');
    const draftSync: 'provider' | 'local' | undefined =
      serverFeatures === null
        ? undefined
        : serverFeatures.gmail || !hasDrafts || state.removalRefused
          ? 'local'
          : 'provider';
    return {
      send: state.smtpConfigured,
      ...(draftSync ? { draftSync } : {}),
      ...(state.maxMessageBytes !== null
        ? { maxAttachmentBytes: attachmentLimitFromSize(state.maxMessageBytes) }
        : {}),
    };
  }

  /** Re-reads whether SMTP is set up (the folder refresh calls it before capabilities are read). */
  async function refreshSmtp(): Promise<void> {
    if (!deps.smtp) return;
    try {
      state.smtpConfigured = (await deps.smtp.credentials()) !== null;
    } catch {
      // Unreadable now: keep the last known state.
    }
  }

  return {
    methods: { saveDraft, getDraft, deleteDraft, listDrafts, send, findSent },
    capabilities,
    refreshSmtp,
  };
}
