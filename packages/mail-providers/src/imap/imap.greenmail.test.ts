// SPDX-License-Identifier: AGPL-3.0-only

// The IMAP adapter against Greenmail in Docker: the shared conformance suite plus IMAP-specific
// behaviour. Greenmail has no CONDSTORE/QRESYNC, so this covers the STATUS/UID-diff fallback;
// the QRESYNC path is covered by qresync.test.ts against a scripted client.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAdapterConformance, runAdapterWriteConformance } from '../conformance.ts';
import { buildRawMessage } from '../mime.ts';
import type { TestMessageInput } from '../mime.ts';
import { createImapAdapter } from './adapter.ts';
import type { ImapAdapterOptions, ImapMailAdapter } from './adapter.ts';
import {
  GREENMAIL_USER,
  GreenmailDriver,
  greenmailEnabled,
  startGreenmail,
} from './testing/greenmail.ts';
import type { Greenmail } from './testing/greenmail.ts';
import { registerImapWriteCases } from './writes.greenmail-cases.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const alice = { name: 'Alice', email: 'alice@example.test' };
const me = { email: GREENMAIL_USER };

function message(n: number, extra: Partial<TestMessageInput> = {}): TestMessageInput {
  return {
    from: alice,
    to: [me],
    subject: `Message ${n}`,
    date: new Date(Date.UTC(2026, 1, 1) + n * 60_000),
    text: `Plain body ${n}`,
    ...extra,
  };
}

describe.runIf(greenmailEnabled())('IMAP adapter on Greenmail', () => {
  let server: Greenmail;
  const adapters: ImapMailAdapter[] = [];

  const newAdapter = (options: ImapAdapterOptions = {}) => {
    const adapter = createImapAdapter(
      {
        credentials: {
          kind: 'password',
          username: server.user,
          getPassword: () => Promise.resolve(server.password),
          imap: { host: server.host, port: server.imapPort, security: 'tls' },
        },
      },
      // Greenmail's self-signed test certificate.
      { tls: { rejectUnauthorized: false }, ...options },
    );
    adapters.push(adapter);
    return adapter;
  };

  beforeAll(async () => {
    server = await startGreenmail();
  });
  afterAll(async () => {
    await Promise.all(adapters.map((a) => a.close()));
    await server?.stop();
  });

  runAdapterConformance(
    'imap',
    () => {
      const adapter = newAdapter();
      const driver = new GreenmailDriver(server);
      return Promise.resolve({
        adapter,
        driver,
        teardown: async () => {
          await adapter.close();
          await driver.close();
        },
      });
    },
    { model: 'folders', address: GREENMAIL_USER },
  );

  // Writes with the server's MOVE, and with MOVE masked (UID COPY + UID EXPUNGE via UIDPLUS).
  for (const [label, mask] of [
    ['imap (MOVE)', []],
    ['imap (UIDPLUS only)', ['MOVE']],
  ] as const) {
    runAdapterWriteConformance(
      label,
      () => {
        const adapter = newAdapter({ maskCapabilities: [...mask] });
        const driver = new GreenmailDriver(server);
        return Promise.resolve({
          adapter,
          driver,
          teardown: async () => {
            await adapter.close();
            await driver.close();
          },
        });
      },
      { model: 'folders', address: GREENMAIL_USER, writes: true },
    );
  }

  registerImapWriteCases(() => server, newAdapter);

  describe('IMAP specifics', () => {
    let driver: GreenmailDriver;
    let adapter: ImapMailAdapter;

    beforeEach(async () => {
      driver = new GreenmailDriver(server);
      await driver.reset();
      adapter = newAdapter();
    });
    afterEach(async () => {
      await adapter.close();
      await driver.close();
    });

    async function syncAll(cursor: string, folder = 'INBOX') {
      const result = await adapter.sync(cursor, folder);
      expect(result.status).toBe('ok');
      return result.status === 'ok' ? result : { changes: [], cursor, hasMore: false };
    }

    it('detects server capabilities and maps folders by name without SPECIAL-USE', async () => {
      const features = await adapter.serverFeatures();
      expect(features).toMatchObject({ qresync: false, condstore: false, specialUse: false });
      const folders = await adapter.listFolders();
      const roles = Object.fromEntries(folders.map((f) => [f.systemId ?? f.name, f.providerId]));
      expect(roles).toMatchObject({
        inbox: 'INBOX',
        sent: 'Sent',
        draft: 'Drafts',
        trash: 'Trash',
        spam: 'Junk',
        archive: 'Archive',
      });
      expect(folders.every((f) => f.isFolder && /^\d+$/.test(f.uidValidity ?? ''))).toBe(true);
    });

    it('suffixes every copy of a reused Message-ID, whatever order they are found in', async () => {
      const shared = '<shared.1@example.test>';
      await driver.addMessage(message(1, { messageId: shared, text: 'first' }));
      await driver.addMessage(message(2, { messageId: shared, text: 'second' }), 'Archive');
      const suffixed = /^<shared\.1@example\.test>#[0-9a-f]{8}$/;

      // Inbox first, then Archive.
      const a = newAdapter();
      const inboxFirst = [
        ...(await a.listMessages({ limit: 10 }, 'INBOX')).messages,
        ...(await a.listMessages({ limit: 10 }, 'Archive')).messages,
      ].map((m) => m.providerMessageId);
      // Archive first, then Inbox, on a fresh adapter.
      const b = newAdapter();
      const archiveFirst = [
        ...(await b.listMessages({ limit: 10 }, 'Archive')).messages,
        ...(await b.listMessages({ limit: 10 }, 'INBOX')).messages,
      ].map((m) => m.providerMessageId);
      // Once both copies are known, each has one deterministic suffixed identity.
      const settled = async (adapter: ImapMailAdapter) =>
        [
          ...(await adapter.listMessages({ limit: 10 }, 'INBOX')).messages,
          ...(await adapter.listMessages({ limit: 10 }, 'Archive')).messages,
        ].map((m) => m.providerMessageId);
      const [fromA, fromB] = [await settled(a), await settled(b)];
      expect(fromA).toEqual(fromB);
      expect(fromA.every((id) => suffixed.test(id))).toBe(true);
      expect(new Set(fromA).size).toBe(2);
      // The first-found copy was plain while it was the only content seen.
      expect(inboxFirst[0]).toBe(shared);
      expect(archiveFirst[0]).toBe(shared);

      // A suffixed message resolves on a fresh adapter (SEARCH HEADER fallback, hash checked).
      const again = await newAdapter().getMessages([fromA[1]!]);
      expect(again.map((m) => m.providerMessageId)).toEqual([fromA[1]]);
      expect(again[0]?.placements.map((p) => p.folderProviderId)).toEqual(['Archive']);
    });

    it('suffixes copies found together in one batch regardless of UID order', async () => {
      const shared = '<shared.2@example.test>';
      await driver.addMessage(message(1, { messageId: shared, text: 'first' }));
      await driver.addMessage(message(2, { messageId: shared, text: 'second' }));
      const { messages } = await adapter.listMessages({ limit: 10 }, 'INBOX');
      expect(
        messages.map((m) => m.providerMessageId).every((id) => id.startsWith(`${shared}#`)),
      ).toBe(true);
    });

    it("keeps the engine's plain identity through seeding", async () => {
      const shared = '<shared.3@example.test>';
      await driver.addMessage(message(1, { messageId: shared, text: 'first' }));
      const [first] = (await adapter.listMessages({ limit: 10 }, 'INBOX')).messages;
      expect(first?.providerMessageId).toBe(shared);
      await driver.addMessage(message(2, { messageId: shared, text: 'second' }));

      const restarted = newAdapter();
      restarted.seedIdentities?.([
        {
          providerMessageId: shared,
          folderProviderId: 'INBOX',
          uidValidity: await driver.uidValidity('INBOX'),
          uid: first!.placements[0]!.uid!,
        },
      ]);
      const ids = (await restarted.listMessages({ limit: 10 }, 'INBOX')).messages.map(
        (m) => m.providerMessageId,
      );
      expect(ids).toHaveLength(2);
      expect(ids).toContain(shared);
      expect(ids.find((id) => id !== shared)).toMatch(/^<shared\.3@example\.test>#[0-9a-f]{8}$/);
      // The plain ID resolves to the seeded copy only.
      const [found] = await restarted.getMessages([shared]);
      expect(found?.snippet).toBe('first');
    });

    it('lists the rest of a batch when one message has undecodable content', async () => {
      await driver.addMessage(message(1));
      const raw = [
        'From: alice@example.test',
        `To: ${GREENMAIL_USER}`,
        'Subject: Message 2',
        'Date: Sun, 01 Feb 2026 00:02:00 +0000',
        'Message-ID: <bad.refs@example.test>',
        'MIME-Version: 1.0',
        'Content-Type: text/html; charset=utf-8',
        '',
        '<p>bad &#x110000; and &#xD800; refs</p>',
        '',
      ].join('\r\n');
      await driver.appendRaw(raw, 'INBOX', new Date(Date.UTC(2026, 1, 1) + 2 * 60_000));
      const { messages } = await adapter.listMessages({ limit: 10 }, 'INBOX');
      expect(messages.map((m) => m.subject)).toEqual(['Message 2', 'Message 1']);
      expect(messages[0]?.snippet).toBe('bad \ufffd and \ufffd refs');
    });

    it('collapses copies with the same content into one message with two placements', async () => {
      const id = await driver.addMessage(message(1));
      const projects = await driver.createFolder('Projects');
      await driver.copy(id, projects);
      await adapter.listMessages({ limit: 10 }, 'INBOX');
      const listed = await adapter.listMessages({ limit: 10 }, projects);
      expect(listed.messages.map((m) => m.providerMessageId)).toEqual([id]);
      const [found] = await adapter.getMessages([id]);
      expect(found?.placements.map((p) => p.folderProviderId).sort()).toEqual([
        'INBOX',
        'Projects',
      ]);
      expect(found?.placements.every((p) => /^\d+$/.test(p.uid ?? ''))).toBe(true);
    });

    it('identifies a message without Message-ID by a deterministic content hash', async () => {
      const raw = buildRawMessage(message(1, { subject: 'No id' })).replace(
        /^Message-ID: .*\r\n/m,
        '',
      );
      expect(raw).not.toMatch(/Message-ID/i);
      await driver.appendRaw(raw);
      const [first] = (await adapter.listMessages({ limit: 5 }, 'INBOX')).messages;
      expect(first?.providerMessageId).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(first?.rfcMessageId).toBeNull();
      expect(first?.providerThreadId).toBe(first?.providerMessageId);
      const [second] = (await newAdapter().listMessages({ limit: 5 }, 'INBOX')).messages;
      expect(second?.providerMessageId).toBe(first?.providerMessageId);
      const body = await adapter.getBody(first!.providerMessageId);
      expect(body.text).toContain('Plain body 1');
    });

    it('serves the raw source exactly as stored, also after a move, and none beyond the limit', async () => {
      const raw = buildRawMessage(message(1, { subject: 'Raw source' }));
      await driver.appendRaw(raw);
      const [listed] = (await adapter.listMessages({ limit: 5 }, 'INBOX')).messages;
      const id = listed!.providerMessageId;
      const bytes = await adapter.getRawMessage!(id, { maxBytes: 1024 * 1024 });
      expect(Buffer.from(bytes!).toString('latin1')).toBe(raw);
      expect(await adapter.getRawMessage!(id, { maxBytes: raw.length - 1 })).toBeNull();
      await driver.move(id, 'Archive');
      expect(
        Buffer.from((await adapter.getRawMessage!(id, { maxBytes: raw.length }))!).length,
      ).toBe(raw.length);
    });

    it('reports a UIDVALIDITY change as an expired cursor for that folder', async () => {
      const work = await driver.createFolder('Work');
      await driver.addMessage(message(1), work);
      const before = (await adapter.listFolders()).find((f) => f.providerId === work)?.uidValidity;
      const cursor = await adapter.getStartCursor(work);
      await driver.recreateFolder(work);
      expect(await adapter.sync(cursor, work)).toEqual({
        status: 'expired',
        folderProviderId: work,
      });
      const after = (await adapter.listFolders()).find((f) => f.providerId === work)?.uidValidity;
      expect(after).not.toBe(before);
      // A fresh cursor works again.
      const fresh = await adapter.getStartCursor(work);
      expect((await adapter.sync(fresh, work)).status).toBe('ok');
    });

    it('detects expunges without QRESYNC even when new mail keeps the count unchanged', async () => {
      const ids = [];
      for (let n = 1; n <= 3; n += 1) ids.push(await driver.addMessage(message(n)));
      await adapter.listMessages({ limit: 10 }, 'INBOX');
      const cursor = await adapter.getStartCursor('INBOX');
      expect(cursor.split(':')).toHaveLength(4); // UID and flag sets ride along
      await driver.remove(ids[1]!);
      const added = await driver.addMessage(message(4));
      const round = await syncAll(cursor);
      expect(round.changes).toEqual(
        expect.arrayContaining([
          { type: 'delete', providerMessageId: ids[1], folderProviderId: 'INBOX' },
          expect.objectContaining({
            type: 'upsert',
            message: expect.objectContaining({ providerMessageId: added }) as unknown,
          }),
        ]),
      );
      // Nothing more on the next round.
      expect((await syncAll(round.cursor)).changes).toEqual([]);
    });

    it('reports an expunge by location when this process never saw the UID', async () => {
      const id = await driver.addMessage(message(1));
      const cursor = await adapter.getStartCursor('INBOX');
      const uidValidity = await driver.uidValidity('INBOX');
      const uid = (await driver.locate(id))[0]!.uid;
      await driver.remove(id);
      expect(await newAdapter().sync(cursor, 'INBOX')).toMatchObject({
        status: 'ok',
        changes: [{ type: 'expunge', folderProviderId: 'INBOX', uidValidity, uid: String(uid) }],
      });
    });

    it('pages new mail with hasMore and keeps the cursor consistent', async () => {
      const small = newAdapter({ syncBatchSize: 2 });
      const cursor = await small.getStartCursor('INBOX');
      for (let n = 1; n <= 5; n += 1) await driver.addMessage(message(n));
      const seen: string[] = [];
      let current = cursor;
      for (let page = 0; page < 5; page += 1) {
        const result = await small.sync(current, 'INBOX');
        expect(result.status).toBe('ok');
        if (result.status !== 'ok') break;
        for (const change of result.changes)
          if (change.type === 'upsert') seen.push(change.message.subject);
        current = result.cursor;
        if (!result.hasMore) break;
      }
      expect(seen).toEqual(['Message 1', 'Message 2', 'Message 3', 'Message 4', 'Message 5']);
    });

    it('fetches attachment parts from BODYSTRUCTURE, also after the message moved', async () => {
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
      const pdf = new TextEncoder().encode('%PDF-1.4 tiny');
      const id = await driver.addMessage(
        message(1, {
          html: '<p><img src="cid:logo@x"></p>',
          attachments: [
            { filename: 'logo.png', mimeType: 'image/png', content: png, contentId: 'logo@x' },
            { filename: 'doc.pdf', mimeType: 'application/pdf', content: pdf },
          ],
        }),
      );
      const [found] = await adapter.getMessages([id]);
      expect(
        found?.attachments.map((a) => [a.filename, a.mimeType, a.inline, a.contentId]),
      ).toEqual([
        ['logo.png', 'image/png', true, 'logo@x'],
        ['doc.pdf', 'application/pdf', false, null],
      ]);
      const [logo, doc] = found!.attachments;
      expect(await adapter.getAttachment(id, logo!)).toEqual(png);
      expect(found?.snippet).toBe('Plain body 1');
      await driver.move(id, 'Archive');
      expect(new TextDecoder().decode(await adapter.getAttachment(id, doc!))).toBe('%PDF-1.4 tiny');
      const body = await adapter.getBody(id);
      expect(body.inlineParts?.[0]?.contentId).toBe('logo@x');
    });

    it('threads by the root of References, then In-Reply-To', async () => {
      const root = await driver.addMessage(message(1, { messageId: '<t.root@example.test>' }));
      const reply = await driver.addMessage(
        message(2, {
          messageId: '<t.reply@example.test>',
          inReplyTo: root,
          references: [root],
        }),
      );
      const second = await driver.addMessage(
        message(3, {
          messageId: '<t.reply2@example.test>',
          inReplyTo: reply,
          references: [root, reply],
        }),
      );
      const orphan = await driver.addMessage(
        message(4, { messageId: '<t.orphan@example.test>', inReplyTo: '<t.missing@example.test>' }),
      );
      const found = await adapter.getMessages([root, reply, second, orphan]);
      expect(found.map((m) => m.providerThreadId)).toEqual([
        root,
        root,
        root,
        '<t.missing@example.test>',
      ]);
      expect(found[2]?.references).toEqual([root, reply]);
      expect(found[2]?.inReplyTo).toBe(reply);
    });

    it('searches with mapped terms across folders, newest first', async () => {
      await driver.addMessage(message(1, { subject: 'Budget review', text: 'quarterly numbers' }));
      await driver.addMessage(
        message(2, { subject: 'Lunch', from: { email: 'bob@example.test' }, text: 'tacos' }),
      );
      await driver.addMessage(
        message(3, { subject: 'Budget final', text: 'quarterly totals' }),
        'Archive',
      );
      const byWords = await adapter.search('budget quarterly', { limit: 10 });
      expect(byWords.messages.map((m) => m.subject)).toEqual(['Budget final', 'Budget review']);
      expect(byWords.messages[0]?.placements[0]?.folderProviderId).toBe('Archive');
      const byFrom = await adapter.search('from:bob@example.test', { limit: 10 });
      expect(byFrom.messages.map((m) => m.subject)).toEqual(['Lunch']);
      const negated = await adapter.search('quarterly -subject:final', { limit: 10 });
      expect(negated.messages.map((m) => m.subject)).toEqual(['Budget review']);
      const paged = await adapter.search('quarterly', { limit: 1 });
      expect(paged.messages.map((m) => m.subject)).toEqual(['Budget final']);
      const rest = await adapter.search('quarterly', { limit: 1, pageToken: paged.nextPageToken! });
      expect(rest.messages.map((m) => m.subject)).toEqual(['Budget review']);
    });

    it('reconnects after the server drops the connection', async () => {
      await adapter.listFolders();
      await driver.reset(); // restarts Greenmail underneath the adapter
      expect((await adapter.listFolders()).some((f) => f.systemId === 'inbox')).toBe(true);
    });
  });
});
