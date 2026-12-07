// SPDX-License-Identifier: AGPL-3.0-only

// The CONDSTORE/QRESYNC sync path against a scripted ImapFlow stand-in (Greenmail has neither
// extension). The fake implements only what the adapter calls.
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type {
  FetchMessageObject,
  FetchOptions,
  FetchQueryObject,
  ImapFlow,
  MailboxObject,
  SearchObject,
  StatusObject,
} from 'imapflow';
import { createImapAdapter } from './adapter.ts';
import { decodeUidSet } from './cursor.ts';

interface FakeMessage {
  uid: number;
  messageId: string;
  subject: string;
  flags: Set<string>;
  modseq: bigint;
}

interface FakeFolder {
  uidValidity: bigint;
  uidNext: number;
  modseq: bigint;
  messages: FakeMessage[];
  vanished: Array<{ uid: number; modseq: bigint }>;
}

class FakeServer {
  readonly folders = new Map<string, FakeFolder>([
    ['INBOX', { uidValidity: 7n, uidNext: 1, modseq: 1n, messages: [], vanished: [] }],
  ]);
  selects = 0;

  readonly extensions: { condstore: boolean; qresync: boolean };

  constructor(extensions: { condstore: boolean; qresync: boolean }) {
    this.extensions = extensions;
  }

  inbox(): FakeFolder {
    return this.folders.get('INBOX')!;
  }

  add(subject: string, flags: string[] = []): FakeMessage {
    const folder = this.inbox();
    folder.modseq += 1n;
    const message: FakeMessage = {
      uid: folder.uidNext,
      messageId: `<${subject.replaceAll(' ', '.')}@fake.test>`,
      subject,
      flags: new Set(flags),
      modseq: folder.modseq,
    };
    folder.uidNext += 1;
    folder.messages.push(message);
    return message;
  }

  setFlags(uid: number, flags: string[]): void {
    const folder = this.inbox();
    folder.modseq += 1n;
    const message = folder.messages.find((m) => m.uid === uid)!;
    message.flags = new Set(flags);
    message.modseq = folder.modseq;
  }

  expunge(uid: number): void {
    const folder = this.inbox();
    folder.modseq += 1n;
    folder.messages = folder.messages.filter((m) => m.uid !== uid);
    folder.vanished.push({ uid, modseq: folder.modseq });
  }

  client(): ImapFlow {
    return new FakeClient(this) as unknown as ImapFlow;
  }
}

function inRange(range: string, uid: number): boolean {
  return range.split(',').some((part) => {
    const [a, b] = part.split(':');
    const lo = Number(a);
    const hi = b === undefined ? lo : b === '*' ? Infinity : Number(b);
    return uid >= Math.min(lo, hi) && uid <= Math.max(lo, hi);
  });
}

class FakeClient extends EventEmitter {
  usable = false;
  secureConnection = true;
  capabilities = new Map<string, boolean>();
  enabled = new Set<string>();
  mailbox: MailboxObject | false = false;
  #path = '';

  readonly server: FakeServer;

  constructor(server: FakeServer) {
    super();
    this.server = server;
    if (server.extensions.condstore) this.capabilities.set('CONDSTORE', true);
    if (server.extensions.qresync) this.capabilities.set('QRESYNC', true);
  }

  connect(): Promise<void> {
    this.usable = true;
    if (this.server.extensions.qresync) this.enabled.add('QRESYNC');
    return Promise.resolve();
  }

  logout(): Promise<void> {
    this.usable = false;
    return Promise.resolve();
  }

  close(): void {
    this.usable = false;
  }

  #folder(): FakeFolder {
    return this.server.folders.get(this.#path)!;
  }

  getMailboxLock(path: string) {
    const folder = this.server.folders.get(path);
    if (!folder)
      throw Object.assign(new Error('no mailbox'), { serverResponseCode: 'NONEXISTENT' });
    this.server.selects += 1;
    this.#path = path;
    this.mailbox = {
      path,
      delimiter: '/',
      flags: new Set(),
      uidValidity: folder.uidValidity,
      uidNext: folder.uidNext,
      exists: folder.messages.length,
      ...(this.server.extensions.condstore ? { highestModseq: folder.modseq } : {}),
    };
    return Promise.resolve({ path, release: () => undefined });
  }

  /** Every folder, without SPECIAL-USE (identities depend on which folder is Drafts). */
  list(): Promise<Array<{ path: string; name: string; flags: Set<string>; parentPath: string }>> {
    return Promise.resolve(
      [...this.server.folders.keys()].map((path) => ({
        path,
        name: path,
        flags: new Set<string>(),
        parentPath: '',
      })),
    );
  }

  status(path: string): Promise<StatusObject | false> {
    const folder = this.server.folders.get(path);
    if (!folder) return Promise.resolve(false);
    return Promise.resolve({
      path,
      messages: folder.messages.length,
      uidNext: folder.uidNext,
      uidValidity: folder.uidValidity,
      ...(this.server.extensions.condstore ? { highestModseq: folder.modseq } : {}),
    });
  }

  search(query: SearchObject): Promise<number[]> {
    return Promise.resolve(
      this.#folder()
        .messages.filter((m) => {
          if (query.uid !== undefined && !inRange(String(query.uid), m.uid)) return false;
          if (query.seen === false && m.flags.has('\\Seen')) return false;
          if (query.flagged === true && !m.flags.has('\\Flagged')) return false;
          const header = query.header?.['message-id'];
          if (typeof header === 'string' && header !== m.messageId) return false;
          return true;
        })
        .map((m) => m.uid),
    );
  }

  #object(m: FakeMessage, query: FetchQueryObject): FetchMessageObject {
    return {
      seq: 0,
      uid: m.uid,
      modseq: m.modseq,
      flags: new Set(m.flags),
      ...(query.envelope
        ? {
            envelope: {
              subject: m.subject,
              messageId: m.messageId,
              from: [{ address: 'alice@example.test' }],
              to: [{ address: 'user@fake.test' }],
              date: new Date(Date.UTC(2026, 0, 1) + m.uid * 60_000),
            },
            internalDate: new Date(Date.UTC(2026, 0, 1) + m.uid * 60_000),
            bodyStructure: { type: 'text/plain', encoding: '7bit', size: 10 },
            headers: Buffer.from(`Message-ID: ${m.messageId}\r\n\r\n`),
            bodyParts: new Map([['text', Buffer.from(`body ${m.uid}`)]]),
            size: 100,
          }
        : {}),
      ...(query.bodyParts && !query.envelope
        ? { bodyParts: new Map([['1', Buffer.from(`body ${m.uid}`)]]) }
        : {}),
    };
  }

  fetchAll(range: string, query: FetchQueryObject): Promise<FetchMessageObject[]> {
    const uids = new Set(decodeUidSet(range));
    return Promise.resolve(
      this.#folder()
        .messages.filter((m) => uids.has(m.uid))
        .map((m) => this.#object(m, query)),
    );
  }

  async *fetch(
    range: string,
    query: FetchQueryObject,
    options: FetchOptions = {},
  ): AsyncGenerator<FetchMessageObject> {
    await Promise.resolve();
    const folder = this.#folder();
    const since = options.changedSince === undefined ? undefined : BigInt(options.changedSince);
    if (since !== undefined && this.enabled.has('QRESYNC')) {
      for (const gone of folder.vanished)
        if (gone.modseq > since && inRange(range, gone.uid))
          this.emit('expunge', { path: this.#path, uid: gone.uid, vanished: true, earlier: true });
    }
    for (const m of folder.messages) {
      if (!inRange(range, m.uid)) continue;
      if (since !== undefined && m.modseq <= since) continue;
      yield this.#object(m, query);
    }
  }
}

function adapterFor(server: FakeServer) {
  return createImapAdapter(
    {
      credentials: {
        kind: 'password',
        username: 'user@fake.test',
        getPassword: () => Promise.resolve('x'),
        imap: { host: 'fake.invalid', port: 993, security: 'tls' },
      },
    },
    { createClient: () => server.client() },
  );
}

describe('IMAP adapter with QRESYNC', () => {
  it('uses uidvalidity:uidnext:highestmodseq cursors and reports VANISHED expunges', async () => {
    const server = new FakeServer({ condstore: true, qresync: true });
    const one = server.add('one');
    const two = server.add('two');
    const adapter = adapterFor(server);
    expect(await adapter.serverFeatures()).toMatchObject({ condstore: true, qresync: true });
    await adapter.listMessages({ limit: 10 }, 'INBOX');
    const cursor = await adapter.getStartCursor('INBOX');
    expect(cursor).toBe('7:3:3');

    server.setFlags(one.uid, ['\\Seen', '\\Flagged']);
    server.expunge(two.uid);
    const three = server.add('three');
    const result = await adapter.sync(cursor, 'INBOX');
    expect(result).toEqual({
      status: 'ok',
      hasMore: false,
      cursor: '7:4:6',
      changes: [
        expect.objectContaining({
          type: 'upsert',
          message: expect.objectContaining({ providerMessageId: three.messageId }) as unknown,
        }),
        { type: 'delete', providerMessageId: two.messageId, folderProviderId: 'INBOX' },
        {
          type: 'update',
          providerMessageId: one.messageId,
          unread: false,
          starred: true,
          placements: [{ folderProviderId: 'INBOX', uid: '1' }],
        },
      ],
    });
  });

  it('answers from STATUS alone when nothing changed', async () => {
    const server = new FakeServer({ condstore: true, qresync: true });
    server.add('one');
    const adapter = adapterFor(server);
    const cursor = await adapter.getStartCursor('INBOX');
    const selects = server.selects;
    expect(await adapter.sync(cursor, 'INBOX')).toEqual({
      status: 'ok',
      changes: [],
      cursor,
      hasMore: false,
    });
    expect(server.selects).toBe(selects);
  });

  it('reports VANISHED UIDs it cannot name as expunges by location', async () => {
    const server = new FakeServer({ condstore: true, qresync: true });
    server.add('one');
    const ghost = server.add('ghost');
    server.expunge(ghost.uid);
    const adapter = adapterFor(server);
    await adapter.listMessages({ limit: 10 }, 'INBOX');
    const cursor = '7:3:1'; // taken before the expunge, ghost never listed
    const result = await adapter.sync(cursor, 'INBOX');
    expect(result.status === 'ok' && result.changes.filter((c) => c.type !== 'update')).toEqual([
      { type: 'expunge', folderProviderId: 'INBOX', uidValidity: '7', uid: String(ghost.uid) },
    ]);
  });

  it('keeps syncing on a cold index: expunges by location instead of an expired cursor', async () => {
    const server = new FakeServer({ condstore: true, qresync: true });
    const one = server.add('one');
    const cursor = await adapterFor(server).getStartCursor('INBOX');
    server.expunge(one.uid);
    expect(await adapterFor(server).sync(cursor, 'INBOX')).toEqual({
      status: 'ok',
      hasMore: false,
      cursor: '7:2:3',
      changes: [{ type: 'expunge', folderProviderId: 'INBOX', uidValidity: '7', uid: '1' }],
    });
    server.inbox().uidValidity = 8n;
    expect(await adapterFor(server).sync(cursor, 'INBOX')).toEqual({
      status: 'expired',
      folderProviderId: 'INBOX',
    });
  });

  it('names expunges on a cold index from seeded identities', async () => {
    const server = new FakeServer({ condstore: true, qresync: true });
    const one = server.add('one');
    const cursor = await adapterFor(server).getStartCursor('INBOX');
    server.expunge(one.uid);
    const adapter = adapterFor(server);
    adapter.seedIdentities?.([
      { providerMessageId: one.messageId, folderProviderId: 'INBOX', uidValidity: '7', uid: '1' },
      // Malformed entries are ignored.
      { providerMessageId: '<x@fake.test>', folderProviderId: 'INBOX', uidValidity: 'x', uid: '2' },
      { providerMessageId: '<y@fake.test>', folderProviderId: 'INBOX' },
    ]);
    const result = await adapter.sync(cursor, 'INBOX');
    expect(result.status === 'ok' && result.changes).toEqual([
      { type: 'delete', providerMessageId: one.messageId, folderProviderId: 'INBOX' },
    ]);
  });
});

describe('IMAP adapter with CONDSTORE only', () => {
  it('uses CHANGEDSINCE for flags and the UID set for expunges', async () => {
    const server = new FakeServer({ condstore: true, qresync: false });
    const one = server.add('one');
    const two = server.add('two');
    const adapter = adapterFor(server);
    await adapter.listMessages({ limit: 10 }, 'INBOX');
    const cursor = await adapter.getStartCursor('INBOX');
    expect(cursor.split(':')).toHaveLength(4);
    server.setFlags(one.uid, ['\\Flagged']);
    server.expunge(two.uid);
    const result = await adapter.sync(cursor, 'INBOX');
    expect(result.status === 'ok' && result.changes).toEqual([
      { type: 'delete', providerMessageId: two.messageId, folderProviderId: 'INBOX' },
      expect.objectContaining({ type: 'update', providerMessageId: one.messageId, starred: true }),
    ]);
  });
});
