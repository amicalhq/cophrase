// SPDX-License-Identifier: AGPL-3.0-only

// IMAP write paths Greenmail cannot exercise, against a scripted ImapFlow stand-in: CONDSTORE
// `UNCHANGEDSINCE` (Greenmail has no CONDSTORE), Gmail's X-GM-EXT-1 (read-only), and the
// capabilities reported before and after the first connect.
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { FetchMessageObject, FetchQueryObject, ImapFlow, MailboxObject } from 'imapflow';
import type { WriteOp } from '../adapter.ts';
import { createImapAdapter } from './adapter.ts';
import { decodeUidSet } from './cursor.ts';

interface FakeMessage {
  uid: number;
  messageId: string;
  flags: Set<string>;
  modseq: number;
}

class FakeServer {
  modseq = 10;
  readonly messages: FakeMessage[] = [];
  readonly commands: string[] = [];
  readonly capabilities: string[];
  /** Commands answered with a tagged NO that ImapFlow resolves instead of rejecting. */
  readonly refuseResolved = new Set<string>();

  constructor(capabilities: string[]) {
    this.capabilities = capabilities;
  }

  add(messageId: string): FakeMessage {
    this.modseq += 1;
    const message = {
      uid: this.messages.length + 1,
      messageId,
      flags: new Set<string>(),
      modseq: this.modseq,
    };
    this.messages.push(message);
    return message;
  }

  /** Another client changes a flag: the message's modseq moves on. */
  touch(uid: number, flag: string): void {
    this.modseq += 1;
    const message = this.messages.find((m) => m.uid === uid)!;
    message.flags.add(flag);
    message.modseq = this.modseq;
  }

  client(): ImapFlow {
    return new FakeClient(this) as unknown as ImapFlow;
  }
}

type Attr = { type?: string; value?: string } | Attr[];

class FakeClient extends EventEmitter {
  usable = false;
  secureConnection = true;
  readonly capabilities: Map<string, boolean>;
  readonly enabled = new Set<string>();
  mailbox: MailboxObject | false = false;
  readonly server: FakeServer;

  constructor(server: FakeServer) {
    super();
    this.server = server;
    this.capabilities = new Map(server.capabilities.map((c) => [c, true]));
  }

  connect(): Promise<void> {
    this.usable = true;
    return Promise.resolve();
  }

  logout(): Promise<void> {
    this.usable = false;
    return Promise.resolve();
  }

  close(): void {
    this.usable = false;
  }

  getMailboxLock(path: string, options: { readOnly?: boolean } = {}) {
    this.mailbox = {
      path,
      delimiter: '/',
      flags: new Set(),
      readOnly: !!options.readOnly,
      uidValidity: 5n,
      uidNext: this.server.messages.length + 1,
      exists: this.server.messages.length,
      highestModseq: BigInt(this.server.modseq),
    };
    return Promise.resolve({ path, release: () => undefined });
  }

  fetchAll(range: string, query: FetchQueryObject): Promise<FetchMessageObject[]> {
    const uids = new Set(decodeUidSet(range));
    return Promise.resolve(
      this.server.messages
        .filter((m) => uids.has(m.uid))
        .map((m) => ({
          seq: m.uid,
          uid: m.uid,
          flags: new Set(m.flags),
          ...(query.headers ? { headers: Buffer.from(`Message-ID: ${m.messageId}\r\n\r\n`) } : {}),
        })),
    );
  }

  search(): Promise<number[]> {
    return Promise.resolve([]);
  }

  status(path: string) {
    return Promise.resolve({ path, uidValidity: 9n, uidNext: 1, messages: 0 });
  }

  exec(command: string, attributes: Attr[]) {
    this.server.commands.push(command);
    if (this.server.refuseResolved.has(command))
      // ImapFlow 2.10 resolves `NO ... Some of the requested messages no longer exist`.
      return Promise.resolve({
        response: {
          command: 'NO',
          attributes: [{ type: 'TEXT', section: [{ type: 'ATOM', value: 'EXPUNGEISSUED' }] }],
        },
        next: () => undefined,
      });
    if (command !== 'UID STORE') throw new Error(`unexpected ${command}`);
    const [sequence, ...rest] = attributes as [{ value: string }, ...Attr[]];
    let unchangedSince: number | undefined;
    if (Array.isArray(rest[0])) {
      unchangedSince = Number((rest.shift() as Array<{ value: string }>)[1]!.value);
    }
    const operation = (rest[0] as { value: string }).value;
    const flags = (rest[1] as Array<{ value: string }>).map((f) => f.value);
    const modified: number[] = [];
    for (const uid of decodeUidSet(sequence.value)) {
      const message = this.server.messages.find((m) => m.uid === uid);
      if (!message) continue;
      if (unchangedSince !== undefined && message.modseq > unchangedSince) {
        modified.push(uid);
        continue;
      }
      for (const flag of flags)
        if (operation.startsWith('+')) message.flags.add(flag);
        else message.flags.delete(flag);
      this.server.modseq += 1;
      message.modseq = this.server.modseq;
    }
    const section =
      modified.length > 0 ? [{ value: 'MODIFIED' }, { value: modified.join(',') }] : undefined;
    return Promise.resolve({
      response: { command: 'OK', attributes: section ? [{ type: 'TEXT', section }] : [] },
      next: () => undefined,
    });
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

const pin = (uid: number, messageId: string) => ({
  providerMessageId: messageId,
  placement: {
    folderProviderId: 'INBOX',
    uidValidity: '5',
    uid: String(uid),
    rfcMessageId: messageId,
  },
});

describe('IMAP writes on a scripted server', () => {
  it('claims nothing before connecting, then reports CAPABILITY', async () => {
    const server = new FakeServer(['UIDPLUS']);
    const adapter = adapterFor(server);
    expect(adapter.capabilities).toMatchObject({ write: false, move: false });
    await adapter.serverFeatures();
    expect(adapter.capabilities).toMatchObject({ write: true, move: true });
    await adapter.close();
  });

  it('is read-only on servers with Gmail extensions (X-GM-EXT-1)', async () => {
    const server = new FakeServer(['MOVE', 'UIDPLUS', 'X-GM-EXT-1']);
    const one = server.add('<one@fake.test>');
    const adapter = adapterFor(server);
    await adapter.serverFeatures();
    expect(adapter.capabilities).toMatchObject({ write: false, move: false });
    const ops: WriteOp[] = [
      { id: 'a', kind: 'set_flags', targets: [pin(one.uid, one.messageId)], starred: true },
      {
        id: 'b',
        kind: 'move',
        targets: [pin(one.uid, one.messageId)],
        fromFolderProviderId: 'INBOX',
        toFolderProviderId: 'Archive',
      },
    ];
    const results = await adapter.applyChanges(ops);
    for (const result of results) {
      const item = result.items[0];
      expect(item?.status === 'error' && item.error.code).toBe('not_supported');
    }
    expect(server.commands).toEqual([]);
    expect(one.flags.size).toBe(0);
    await adapter.close();
  });

  it('sends UNCHANGEDSINCE with CONDSTORE and fails MODIFIED messages for a re-compare', async () => {
    const server = new FakeServer(['CONDSTORE', 'UIDPLUS']);
    const one = server.add('<one@fake.test>');
    const two = server.add('<two@fake.test>');
    const adapter = adapterFor(server);
    const since = String(server.modseq);
    server.touch(two.uid, '\\Answered'); // another client, after the compare
    const [result] = await adapter.applyChanges([
      {
        id: 'a',
        kind: 'set_flags',
        targets: [pin(one.uid, one.messageId), pin(two.uid, two.messageId)],
        unread: false,
        starred: true,
        unchangedSince: since,
      },
    ]);
    expect(result?.items[0]).toMatchObject({ status: 'ok' });
    const second = result?.items[1];
    expect(second?.status === 'error' && second.error.code).toBe('provider');
    expect([...one.flags].sort()).toEqual(['\\Flagged', '\\Seen']);
    expect([...two.flags]).toEqual(['\\Answered']);
    await adapter.close();
  });

  it('ignores UNCHANGEDSINCE without CONDSTORE', async () => {
    const server = new FakeServer(['UIDPLUS']);
    const one = server.add('<one@fake.test>');
    server.touch(one.uid, '\\Answered');
    const adapter = adapterFor(server);
    const [result] = await adapter.applyChanges([
      {
        id: 'a',
        kind: 'set_flags',
        targets: [pin(one.uid, one.messageId)],
        starred: true,
        unchangedSince: '1',
      },
    ]);
    expect(result?.items[0]).toMatchObject({ status: 'ok' });
    expect(one.flags.has('\\Flagged')).toBe(true);
    await adapter.close();
  });

  it('answers not_supported for label and trash ops (folders are exclusive)', async () => {
    const server = new FakeServer(['MOVE', 'UIDPLUS']);
    const one = server.add('<one@fake.test>');
    const adapter = adapterFor(server);
    const [labels, trash] = await adapter.applyChanges([
      {
        id: 'a',
        kind: 'add_labels',
        targets: [pin(one.uid, one.messageId)],
        labelProviderIds: ['X'],
      },
      { id: 'b', kind: 'trash', targets: [pin(one.uid, one.messageId)] },
    ]);
    for (const item of [labels?.items[0], trash?.items[0]])
      expect(item?.status === 'error' && item.error.code).toBe('not_supported');
    await adapter.close();
  });

  it('treats a resolved tagged NO as a refusal: no \\Deleted or EXPUNGE follows a failed COPY', async () => {
    const server = new FakeServer(['UIDPLUS']); // no MOVE: the COPY path
    const one = server.add('<one@fake.test>');
    server.refuseResolved.add('UID COPY');
    const adapter = adapterFor(server);
    await expect(
      adapter.applyChanges([
        {
          id: 'a',
          kind: 'move',
          targets: [pin(one.uid, one.messageId)],
          fromFolderProviderId: 'INBOX',
          toFolderProviderId: 'Archive',
        },
      ]),
    ).rejects.toMatchObject({ code: 'provider' });
    expect(server.commands).toEqual(['UID COPY']);
    expect(server.messages).toHaveLength(1);
    await adapter.close();
  });

  it('refuses unpinned write targets instead of guessing a location', async () => {
    const server = new FakeServer(['MOVE', 'UIDPLUS']);
    const one = server.add('<one@fake.test>');
    const adapter = adapterFor(server);
    const [result] = await adapter.applyChanges([
      {
        id: 'a',
        kind: 'set_flags',
        targets: [{ providerMessageId: one.messageId }],
        starred: true,
      },
    ]);
    const item = result?.items[0];
    expect(item?.status === 'error' && item.error.code).toBe('invalid_request');
    expect(server.commands).toEqual([]);
    await adapter.close();
  });
});
