// SPDX-License-Identifier: AGPL-3.0-only

// Test helpers: a Greenmail container per test run, and the conformance scenario driver that
// manipulates the mailbox over a separate ImapFlow admin connection.
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { ImapFlow } from 'imapflow';
import type { ScenarioDriver } from '../../conformance.ts';
import { buildRawMessage } from '../../mime.ts';
import type { TestMessageInput } from '../../mime.ts';

const run = promisify(execFile);

export const GREENMAIL_IMAGE = 'greenmail/standalone:2.1.15';
export const GREENMAIL_USER = 'user@cophrase.test';
const GREENMAIL_PASSWORD = 'greenmail-test-password';
export const SYSTEM_FOLDERS = ['Sent', 'Drafts', 'Trash', 'Junk', 'Archive'];

/**
 * Whether Greenmail tests run. They skip locally when Docker is unavailable and fail in CI
 * (`CI` set), where they may never be skipped.
 */
export function greenmailEnabled(env: Record<string, string | undefined> = process.env): boolean {
  // `GREENMAIL=0` skips the Docker-backed IMAP suite outside CI, so a scoped run need not start it.
  if (env.GREENMAIL === '0' && !(env.CI && env.CI !== 'false')) return false;
  const docker = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
    timeout: 15_000,
    stdio: 'ignore',
  });
  if (docker.status === 0) return true;
  if (env.CI && env.CI !== 'false')
    throw new Error(
      'Docker must be available in CI; Greenmail IMAP tests may not be skipped there',
    );
  return false;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface Greenmail {
  host: string;
  /** IMAPS port (implicit TLS, self-signed certificate). */
  imapPort: number;
  /** SMTPS port (implicit TLS, self-signed certificate); delivers to local mailboxes. */
  smtpPort: number;
  user: string;
  password: string;
  /** Restarts the Greenmail service: every mailbox is recreated empty with a new UIDVALIDITY. */
  reset(): Promise<void>;
  stop(): Promise<void>;
}

async function hostPort(container: string, port: string): Promise<number> {
  const { stdout } = await run('docker', ['port', container, port]);
  const match = /:(\d+)\s*$/m.exec(stdout.trim().split('\n')[0] ?? '');
  if (!match) throw new Error(`No host port for ${port}`);
  return Number(match[1]);
}

async function waitFor(check: () => Promise<boolean>, what: string, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check().catch(() => false)) return;
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

export async function startGreenmail(): Promise<Greenmail> {
  const { stdout } = await run('docker', [
    'run',
    '-d',
    '--rm',
    '--label',
    'cophrase.test=true',
    '-e',
    `GREENMAIL_OPTS=-Dgreenmail.setup.test.all -Dgreenmail.hostname=0.0.0.0 -Dgreenmail.users=${GREENMAIL_USER}:${GREENMAIL_PASSWORD} -Dgreenmail.users.login=email`,
    '-p',
    '127.0.0.1:0:3993',
    '-p',
    '127.0.0.1:0:3465',
    '-p',
    '127.0.0.1:0:8080',
    GREENMAIL_IMAGE,
  ]);
  const container = stdout.trim();
  const stop = async () => {
    await run('docker', ['rm', '-f', container]).catch(() => undefined);
  };
  try {
    const imapPort = await hostPort(container, '3993/tcp');
    const smtpPort = await hostPort(container, '3465/tcp');
    const api = `http://127.0.0.1:${await hostPort(container, '8080/tcp')}/api`;
    const ready = async () => (await fetch(`${api}/service/readiness`)).ok;
    const imapReady = async () => {
      const client = adminClient({ host: '127.0.0.1', imapPort });
      await client.connect();
      await client.logout();
      return true;
    };
    await waitFor(ready, 'Greenmail API');
    await waitFor(imapReady, 'Greenmail IMAP');
    return {
      host: '127.0.0.1',
      imapPort,
      smtpPort,
      user: GREENMAIL_USER,
      password: GREENMAIL_PASSWORD,
      async reset() {
        const response = await fetch(`${api}/service/reset`, { method: 'POST' });
        if (!response.ok) throw new Error('Greenmail reset failed');
        await waitFor(ready, 'Greenmail API after reset');
        await waitFor(imapReady, 'Greenmail IMAP after reset');
      },
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

function adminClient(
  server: Pick<Greenmail, 'host' | 'imapPort'>,
  auth: { user: string; pass: string } = { user: GREENMAIL_USER, pass: GREENMAIL_PASSWORD },
): ImapFlow {
  const client = new ImapFlow({
    host: server.host,
    port: server.imapPort,
    secure: true,
    // Greenmail's self-signed test certificate.
    tls: { rejectUnauthorized: false },
    auth,
    logger: false,
    disableAutoIdle: true,
  });
  client.on('error', () => undefined);
  return client;
}

let generated = 0;

/** Addresses compose cases send to; Greenmail creates their mailboxes on delivery. */
const RECIPIENTS = ['bob@example.test', 'carol@example.test', 'alice@example.test'];

export interface GreenmailDriverOptions {
  /** Compose cases: lowers the SMTP size limit the adapter sees (Greenmail has none). */
  setMaxMessageBytes?: (bytes: number) => void;
}

export class GreenmailDriver implements ScenarioDriver {
  readonly #server: Greenmail;
  readonly #options: GreenmailDriverOptions;
  #client: ImapFlow | null = null;

  constructor(server: Greenmail, options: GreenmailDriverOptions = {}) {
    this.#server = server;
    this.#options = options;
  }

  // ---- Compose cases -------------------------------------------------------------------------

  /** Messages in `folder` (optionally with `messageId`), with flags, envelope and headers. */
  async #messages(folder: string, messageId?: string, client?: ImapFlow) {
    const admin = client ?? (await this.admin());
    const lock = await admin.getMailboxLock(folder, { readOnly: true });
    try {
      const uids = await admin.search(
        messageId ? { header: { 'message-id': messageId } } : { all: true },
        { uid: true },
      );
      if (!uids || uids.length === 0) return [];
      return await admin.fetchAll(
        uids.join(','),
        { uid: true, flags: true, envelope: true, headers: ['bcc', 'message-id'] },
        { uid: true },
      );
    } finally {
      lock.release();
    }
  }

  /** What a client shows in Drafts: every copy not flagged `\Deleted`. */
  async drafts(): Promise<Array<{ subject: string; rfcMessageId: string | null }>> {
    return (await this.#messages('Drafts'))
      .filter((m) => !(m.flags ?? new Set()).has('\\Deleted'))
      .map((m) => ({
        subject: m.envelope?.subject ?? '',
        rfcMessageId: m.envelope?.messageId ?? null,
      }));
  }

  /** Every Drafts copy, hidden ones included, with its flags. */
  async draftCopies(): Promise<
    Array<{ uid: number; rfcMessageId: string | null; deleted: boolean }>
  > {
    return (await this.#messages('Drafts')).map((m) => ({
      uid: m.uid,
      rfcMessageId: m.envelope?.messageId ?? null,
      deleted: (m.flags ?? new Set()).has('\\Deleted'),
    }));
  }

  async sentCopies(
    rfcMessageId: string,
  ): Promise<Array<{ providerMessageId: string; bcc: string[] }>> {
    return (await this.#messages('Sent', rfcMessageId))
      .filter((m) => m.envelope?.messageId === rfcMessageId)
      .map((m) => ({
        providerMessageId: rfcMessageId,
        bcc: (m.envelope?.bcc ?? []).flatMap((a) => (a.address ? [a.address] : [])),
        seen: (m.flags ?? new Set()).has('\\Seen'),
      }));
  }

  async delivered(rfcMessageId: string): Promise<{
    to: string[];
    cc: string[];
    bccHeader: boolean;
    envelope: string[];
  } | null> {
    let first: Awaited<ReturnType<GreenmailDriver['delivered']>> = null;
    const envelope: string[] = [];
    for (const address of RECIPIENTS) {
      // Greenmail's auto-created users log in with their address as the password.
      const client = adminClient(this.#server, { user: address, pass: address });
      try {
        await client.connect();
      } catch {
        continue; // never received anything: no mailbox yet
      }
      try {
        const copies = (await this.#messages('INBOX', rfcMessageId, client)).filter(
          (m) => m.envelope?.messageId === rfcMessageId,
        );
        if (copies.length === 0) continue;
        envelope.push(address);
        const copy = copies[0]!;
        first ??= {
          to: (copy.envelope?.to ?? []).flatMap((a) => (a.address ? [a.address] : [])),
          cc: (copy.envelope?.cc ?? []).flatMap((a) => (a.address ? [a.address] : [])),
          bccHeader: /^bcc:/im.test(copy.headers?.toString('utf8') ?? ''),
          envelope,
        };
      } finally {
        await client.logout().catch(() => client.close());
      }
    }
    return first;
  }

  /** How many copies of the message `address` received (0 when it never received mail). */
  async receivedCopies(address: string, rfcMessageId: string): Promise<number> {
    const client = adminClient(this.#server, { user: address, pass: address });
    try {
      await client.connect();
    } catch {
      return 0;
    }
    try {
      return (await this.#messages('INBOX', rfcMessageId, client)).filter(
        (m) => m.envelope?.messageId === rfcMessageId,
      ).length;
    } finally {
      await client.logout().catch(() => client.close());
    }
  }

  async discardDraftElsewhere(rfcMessageId: string): Promise<void> {
    for (const m of await this.#messages('Drafts', rfcMessageId))
      await this.#inFolder('Drafts', (client) =>
        client.messageDelete(String(m.uid), { uid: true }),
      );
  }

  setMaxMessageBytes(bytes: number): Promise<void> {
    if (!this.#options.setMaxMessageBytes) throw new Error('No SMTP size limit hook');
    this.#options.setMaxMessageBytes(bytes);
    return Promise.resolve();
  }

  /** The admin connection, reconnected when Greenmail restarted underneath it. */
  async admin(): Promise<ImapFlow> {
    if (this.#client?.usable) return this.#client;
    this.#client?.close();
    const client = adminClient(this.#server);
    await client.connect();
    this.#client = client;
    return client;
  }

  async close(): Promise<void> {
    const client = this.#client;
    this.#client = null;
    if (client?.usable) await client.logout().catch(() => client.close());
  }

  async #recreate(): Promise<void> {
    await this.close();
    await this.#server.reset();
    const client = await this.admin();
    for (const folder of SYSTEM_FOLDERS) await client.mailboxCreate(folder);
  }

  async reset(): Promise<void> {
    await this.#recreate();
  }

  inboxId(): Promise<string> {
    return Promise.resolve('INBOX');
  }

  async createFolder(name: string): Promise<string> {
    return (await (await this.admin()).mailboxCreate(name)).path;
  }

  /** Appends a raw message as-is (for messages `buildRawMessage` cannot express). */
  async appendRaw(raw: string, folder = 'INBOX', date?: Date): Promise<number> {
    const result = await (await this.admin()).append(folder, raw, [], date);
    if (!result || result.uid === undefined) throw new Error('APPEND returned no UID');
    return result.uid;
  }

  async addMessage(input: TestMessageInput, folderProviderId?: string): Promise<string> {
    generated += 1;
    const messageId = input.messageId ?? `<generated.${generated}.${Date.now()}@cophrase.test>`;
    await this.appendRaw(buildRawMessage({ ...input, messageId }), folderProviderId, input.date);
    return messageId;
  }

  /** Every (folder, UID) holding a message with this Message-ID; empty when none. */
  async find(
    providerMessageId: string,
  ): Promise<Array<{ folder: string; uid: number; flags: Set<string> }>> {
    const messageId = providerMessageId.replace(/>#[^>]*$/, '>');
    const client = await this.admin();
    const found: Array<{ folder: string; uid: number; flags: Set<string> }> = [];
    for (const folder of await client.list()) {
      const lock = await client.getMailboxLock(folder.path, { readOnly: true });
      try {
        const uids = await client.search({ header: { 'message-id': messageId } }, { uid: true });
        if (!uids || uids.length === 0) continue;
        for (const message of await client.fetchAll(
          uids.join(','),
          { uid: true, flags: true },
          { uid: true },
        ))
          found.push({ folder: folder.path, uid: message.uid, flags: message.flags ?? new Set() });
      } finally {
        lock.release();
      }
    }
    return found.sort((a, b) => a.folder.localeCompare(b.folder) || a.uid - b.uid);
  }

  /** The provider's view for write conformance: flags of the first copy and every folder. */
  async inspect(
    providerMessageId: string,
  ): Promise<{ unread: boolean; starred: boolean; folderProviderIds: string[] } | null> {
    const found = await this.find(providerMessageId);
    const first = found.find((f) => f.folder === 'INBOX') ?? found[0];
    if (!first) return null;
    return {
      unread: !first.flags.has('\\Seen'),
      starred: first.flags.has('\\Flagged'),
      folderProviderIds: [...new Set(found.map((f) => f.folder))],
    };
  }

  /** Flags a message `\Deleted` without expunging it (another client's pending delete). */
  async markDeleted(folder: string, uid: number): Promise<void> {
    await this.#inFolder(folder, (client) =>
      client.messageFlagsAdd(String(uid), ['\\Deleted'], { uid: true }),
    );
  }

  /** Every (folder, UID) holding a message with this Message-ID. */
  async locate(providerMessageId: string): Promise<Array<{ folder: string; uid: number }>> {
    const messageId = providerMessageId.replace(/>#[^>]*$/, '>');
    const client = await this.admin();
    const found: Array<{ folder: string; uid: number }> = [];
    for (const folder of await client.list()) {
      const lock = await client.getMailboxLock(folder.path);
      try {
        const uids = await client.search({ header: { 'message-id': messageId } }, { uid: true });
        for (const uid of uids || []) found.push({ folder: folder.path, uid });
      } finally {
        lock.release();
      }
    }
    if (found.length === 0) throw new Error(`Message ${providerMessageId} not found`);
    return found;
  }

  async #inFolder<T>(folder: string, fn: (client: ImapFlow) => Promise<T>): Promise<T> {
    const client = await this.admin();
    const lock = await client.getMailboxLock(folder);
    try {
      return await fn(client);
    } finally {
      lock.release();
    }
  }

  async setFlags(
    providerMessageId: string,
    flags: { unread?: boolean; starred?: boolean },
  ): Promise<void> {
    for (const { folder, uid } of await this.locate(providerMessageId)) {
      await this.#inFolder(folder, async (client) => {
        const range = String(uid);
        if (flags.unread === false) await client.messageFlagsAdd(range, ['\\Seen'], { uid: true });
        if (flags.unread === true)
          await client.messageFlagsRemove(range, ['\\Seen'], { uid: true });
        if (flags.starred === true)
          await client.messageFlagsAdd(range, ['\\Flagged'], { uid: true });
        if (flags.starred === false)
          await client.messageFlagsRemove(range, ['\\Flagged'], { uid: true });
      });
    }
  }

  async move(providerMessageId: string, toFolderProviderId: string): Promise<void> {
    const [placement] = await this.locate(providerMessageId);
    await this.#inFolder(placement!.folder, (client) =>
      client.messageMove(String(placement!.uid), toFolderProviderId, { uid: true }),
    );
  }

  async copy(providerMessageId: string, toFolderProviderId: string): Promise<void> {
    const [placement] = await this.locate(providerMessageId);
    await this.#inFolder(placement!.folder, (client) =>
      client.messageCopy(String(placement!.uid), toFolderProviderId, { uid: true }),
    );
  }

  async remove(providerMessageId: string): Promise<void> {
    for (const { folder, uid } of await this.locate(providerMessageId))
      await this.#inFolder(folder, (client) => client.messageDelete(String(uid), { uid: true }));
  }

  /** A client-side delete: move to Trash. */
  async trash(providerMessageId: string): Promise<void> {
    await this.move(providerMessageId, 'Trash');
  }

  /** Expunges by UID in a folder (for duplicates the Message-ID cannot tell apart). */
  async expungeUid(folder: string, uid: number): Promise<void> {
    await this.#inFolder(folder, (client) => client.messageDelete(String(uid), { uid: true }));
  }

  async uidValidity(folder: string): Promise<string> {
    const status = await (await this.admin()).status(folder, { uidValidity: true });
    return String(status && status.uidValidity);
  }

  /**
   * INBOX cannot be deleted, so restart Greenmail until INBOX has a new UIDVALIDITY (it is
   * time-based, in seconds). User folders are deleted and recreated instead.
   */
  async expireCursors(): Promise<void> {
    const before = await this.uidValidity('INBOX');
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await sleep(1_100);
      await this.#recreate();
      if ((await this.uidValidity('INBOX')) !== before) return;
    }
    throw new Error('INBOX UIDVALIDITY did not change');
  }

  async recreateFolder(folder: string): Promise<void> {
    const client = await this.admin();
    const before = await this.uidValidity(folder);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await client.mailboxDelete(folder);
      await client.mailboxCreate(folder);
      if ((await this.uidValidity(folder)) !== before) return;
      await sleep(1_100);
    }
    throw new Error(`${folder} UIDVALIDITY did not change`);
  }
}
