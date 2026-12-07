// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import type { MailAdapter, ProviderChange } from '../adapter.ts';
import { ProviderError } from '../adapter.ts';
import type { TestMessageInput } from '../mime.ts';
import { createGraphAdapter } from './adapter.ts';
import { GraphFake } from './fake.ts';
import { graphHarness } from './testing.ts';

const me = { name: 'Test User', email: 'user@cophrase.test' };
const alice = { name: 'Alice', email: 'alice@example.test' };

function message(n: number, extra: Partial<TestMessageInput> = {}): TestMessageInput {
  return {
    from: alice,
    to: [me],
    subject: `Message ${n}`,
    date: new Date(Date.UTC(2026, 0, 1) + n * 60_000),
    text: `Plain body ${n}`,
    html: `<p>HTML body ${n}</p>`,
    ...extra,
  };
}

async function drain(adapter: MailAdapter, cursor: string, folder: string) {
  const changes: ProviderChange[] = [];
  let current = cursor;
  for (;;) {
    const result = await adapter.sync(current, folder);
    if (result.status !== 'ok') throw new Error('expired');
    changes.push(...result.changes);
    current = result.cursor;
    if (!result.hasMore) return { changes, cursor: current };
  }
}

describe('graph adapter', () => {
  it('sends the immutable-ID preference on every request, batched ones included', async () => {
    const { fake, adapter } = graphHarness();
    const id = await fake.addMessage(message(1));
    await adapter.listFolders();
    await adapter.getMessages([id]);
    await adapter.getStartCursor(fake.wellKnownId('inbox'));
    expect(fake.requests.length).toBeGreaterThan(3);
    expect(fake.requests.every((r) => r.prefer?.includes('IdType="ImmutableId"'))).toBe(true);
    expect(fake.requests.some((r) => r.batched)).toBe(true);
  });

  it('enumerates nested folders and maps well-known folders', async () => {
    const { fake, adapter } = graphHarness();
    const projects = fake.createFolder('Projects');
    const alpha = fake.createFolder('Alpha', projects);
    const deep = fake.createFolder('Deep', alpha);
    const inboxChild = fake.createFolder('Receipts', fake.wellKnownId('inbox'));
    const folders = await adapter.listFolders();
    const byId = new Map(folders.map((f) => [f.providerId, f]));
    expect(byId.get(projects)).toMatchObject({ parentProviderId: null, type: 'user' });
    expect(byId.get(alpha)?.parentProviderId).toBe(projects);
    expect(byId.get(deep)?.parentProviderId).toBe(alpha);
    expect(byId.get(inboxChild)?.parentProviderId).toBe(fake.wellKnownId('inbox'));
    expect(folders.every((f) => f.isFolder)).toBe(true);
    const system: Record<string, string> = Object.fromEntries(
      folders.flatMap((f) => (f.systemId ? [[f.systemId, f.providerId] as const] : [])),
    );
    expect(system).toEqual({
      inbox: fake.wellKnownId('inbox'),
      sent: fake.wellKnownId('sentitems'),
      draft: fake.wellKnownId('drafts'),
      trash: fake.wellKnownId('deleteditems'),
      spam: fake.wellKnownId('junkemail'),
      archive: fake.wellKnownId('archive'),
    });
    expect(byId.get(fake.wellKnownId('outbox'))).toMatchObject({ type: 'user', systemId: null });
  });

  it('pages folder listings beyond the default page size', async () => {
    const { fake, adapter } = graphHarness();
    const parent = fake.createFolder('Many');
    for (let n = 0; n < 130; n += 1) fake.createFolder(`Child ${n}`, parent);
    const folders = await adapter.listFolders();
    expect(folders.filter((f) => f.parentProviderId === parent)).toHaveLength(130);
  });

  it('keeps the same immutable ID across a move: remove in source, add in destination', async () => {
    const { fake, adapter } = graphHarness();
    const inbox = fake.wellKnownId('inbox');
    const target = fake.createFolder('Target');
    const id = await fake.addMessage(message(1));
    const inboxCursor = await adapter.getStartCursor(inbox);
    const targetCursor = await adapter.getStartCursor(target);

    fake.move(id, target);
    const source = await drain(adapter, inboxCursor, inbox);
    expect(source.changes).toEqual([
      { type: 'delete', providerMessageId: id, folderProviderId: inbox },
    ]);
    const destination = await drain(adapter, targetCursor, target);
    expect(destination.changes).toHaveLength(1);
    expect(destination.changes[0]).toMatchObject({
      type: 'upsert',
      message: { providerMessageId: id, placements: [{ folderProviderId: target }] },
    });
    const [refetched] = await adapter.getMessages([id]);
    expect(refetched?.providerMessageId).toBe(id);
  });

  it('treats Deleted Items as a folder and reports hard deletes there', async () => {
    const { fake, adapter } = graphHarness();
    const inbox = fake.wellKnownId('inbox');
    const trash = fake.wellKnownId('deleteditems');
    const id = await fake.addMessage(message(1));
    const inboxCursor = await adapter.getStartCursor(inbox);
    const trashCursor = await adapter.getStartCursor(trash);

    fake.softDelete(id);
    const fromInbox = await drain(adapter, inboxCursor, inbox);
    expect(fromInbox.changes).toEqual([
      { type: 'delete', providerMessageId: id, folderProviderId: inbox },
    ]);
    const intoTrash = await drain(adapter, trashCursor, trash);
    expect(intoTrash.changes[0]).toMatchObject({
      type: 'upsert',
      message: { providerMessageId: id, placements: [{ folderProviderId: trash }] },
    });

    fake.hardDelete(id);
    const purged = await drain(adapter, intoTrash.cursor, trash);
    expect(purged.changes).toEqual([
      { type: 'delete', providerMessageId: id, folderProviderId: trash },
    ]);
    const again = await drain(adapter, fromInbox.cursor, inbox);
    expect(again.changes).toEqual([]);
  });

  it('pages a delta round and returns expired for invalidated tokens, mid-round too', async () => {
    const { fake, adapter } = graphHarness(new GraphFake(), { deltaPageSize: 2 });
    const inbox = fake.wellKnownId('inbox');
    const cursor = await adapter.getStartCursor(inbox);
    for (let n = 1; n <= 5; n += 1) await fake.addMessage(message(n));
    const first = await adapter.sync(cursor, inbox);
    expect(first).toMatchObject({ status: 'ok', hasMore: true });
    if (first.status !== 'ok') return;
    expect(first.changes).toHaveLength(2);
    const rest = await drain(adapter, first.cursor, inbox);
    expect(rest.changes).toHaveLength(3);

    await fake.addMessage(message(6));
    fake.expireDeltaTokens();
    expect(await adapter.sync(rest.cursor, inbox)).toEqual({
      status: 'expired',
      folderProviderId: inbox,
    });
    const fresh = await adapter.getStartCursor(inbox);
    expect(await adapter.sync(fresh, inbox)).toMatchObject({ status: 'ok', changes: [] });
  });

  it('threads replies by conversationId and reads headers for In-Reply-To/References', async () => {
    const { fake, adapter } = graphHarness();
    const rootId = '<root@example.test>';
    const root = await fake.addMessage(message(1, { messageId: rootId, subject: 'Plans' }));
    const reply = await fake.addMessage(
      message(2, {
        subject: 'Re: Plans',
        messageId: '<reply@example.test>',
        inReplyTo: rootId,
        references: [rootId],
      }),
      fake.wellKnownId('archive'),
    );
    const other = await fake.addMessage(message(3, { subject: 'Unrelated' }));
    const [a, b, c] = await adapter.getMessages([root, reply, other]);
    expect(a?.providerThreadId).toBe(b?.providerThreadId);
    expect(c?.providerThreadId).not.toBe(a?.providerThreadId);
    expect(b).toMatchObject({
      rfcMessageId: '<reply@example.test>',
      inReplyTo: rootId,
      references: [rootId],
      placements: [{ folderProviderId: fake.wellKnownId('archive') }],
    });
  });

  it('maps flags: unread from isRead, starred from flagged', async () => {
    const { fake, adapter } = graphHarness();
    const read = await fake.addMessage(message(1), undefined, { isRead: true, flagged: true });
    const unread = await fake.addMessage(message(2));
    const [a, b] = await adapter.getMessages([read, unread]);
    expect(a).toMatchObject({ unread: false, starred: true });
    expect(b).toMatchObject({ unread: true, starred: false });
  });

  it('skips messages deleted before getMessages and reads inline cid parts from MIME', async () => {
    const { fake, adapter } = graphHarness();
    const png = new Uint8Array([137, 80, 78, 71]);
    const id = await fake.addMessage(
      message(1, {
        html: '<p><img src="cid:logo@x"></p>',
        attachments: [
          { filename: 'logo.png', mimeType: 'image/png', content: png, contentId: 'logo@x' },
        ],
      }),
    );
    const gone = await fake.addMessage(message(2));
    fake.hardDelete(gone);
    const messages = await adapter.getMessages([id, gone]);
    expect(messages.map((m) => m.providerMessageId)).toEqual([id]);
    const body = await adapter.getBody(id);
    expect(body.inlineParts?.[0]).toMatchObject({ contentId: 'logo@x', mimeType: 'image/png' });
    expect(Array.from(body.inlineParts?.[0]?.data ?? [])).toEqual(Array.from(png));
  });

  describe('attachment discovery', () => {
    const png = new Uint8Array([137, 80, 78, 71]);
    const logo = { filename: 'logo.png', mimeType: 'image/png', content: png, contentId: 'logo@x' };
    const report = { filename: 'report.pdf', mimeType: 'application/pdf', content: png };
    const inline = (n: number) =>
      message(n, { html: '<p><img src="cid:logo@x"></p>', attachments: [logo] });
    const withFile = (n: number) => message(n, { attachments: [report] });
    const lists = (fake: GraphFake) =>
      fake.requests.filter((r) => /\/attachments(\?|$)/.test(r.url)).length;

    it('downloads no bodies on any metadata path', async () => {
      const { fake, adapter } = graphHarness();
      const id = await fake.addMessage(inline(1));
      await adapter.getMessages([id]);
      await adapter.listMessages({ limit: 10 }, fake.wellKnownId('inbox'));
      const found = await adapter.search('Message', { limit: 10 });
      expect(found.messages[0]?.attachmentCoverage).toBe('files');
      const selects = fake.requests.map((r) => decodeURIComponent(r.url));
      expect(selects.some((url) => /\$select=[^&]*\bbody\b/.test(url))).toBe(false);
    });

    it('says inline parts are unknown when it did not list', async () => {
      const { fake, adapter } = graphHarness();
      const id = await fake.addMessage(inline(1));
      const [plain] = await adapter.getMessages([id]);
      expect(plain).toMatchObject({ attachments: [], attachmentCoverage: 'files' });
      expect(lists(fake)).toBe(0);
    });

    it('lists a message with files completely, inline parts included', async () => {
      const { fake, adapter } = graphHarness();
      const id = await fake.addMessage(
        message(1, { html: '<img src="cid:logo@x">', attachments: [logo, report] }),
      );
      const [listed] = await adapter.getMessages([id]);
      expect(listed?.attachments).toHaveLength(2);
      expect(listed?.attachmentCoverage).toBeUndefined();
    });

    it('lists one message on demand, through every page', async () => {
      const { fake, adapter } = graphHarness();
      const images = Array.from({ length: 12 }, (_, i) => ({
        ...logo,
        filename: `image-${i}.png`,
        contentId: `image-${i}@x`,
      }));
      const id = await fake.addMessage(message(1, { attachments: images }));
      expect(await adapter.listAttachments?.(id)).toHaveLength(12);
      fake.failAttachmentLists(403, [id]);
      await expect(adapter.listAttachments?.(id)).resolves.toBeNull();
      fake.failAttachmentLists(500, [id]);
      await expect(adapter.listAttachments?.(id)).rejects.toMatchObject({ code: 'provider' });
    });

    it('fails on a transient list failure instead of reporting no attachments', async () => {
      const { fake, adapter } = graphHarness();
      const id = await fake.addMessage(withFile(1));
      fake.failAttachmentLists(500);
      await expect(adapter.getMessages([id])).rejects.toMatchObject({ code: 'provider' });
    });

    it('does not let one refused list fail the page', async () => {
      const { fake, adapter } = graphHarness();
      const refused = await fake.addMessage(withFile(1));
      const fine = await fake.addMessage(withFile(2));
      fake.failAttachmentLists(403, [refused]);
      const messages = await adapter.getMessages([refused, fine]);
      const byId = new Map(messages.map((m) => [m.providerMessageId, m]));
      expect(byId.get(refused)).toMatchObject({ attachments: [], attachmentCoverage: 'unread' });
      expect(byId.get(fine)?.attachments).toHaveLength(1);
      expect(byId.get(fine)?.attachmentCoverage).toBeUndefined();
    });

    it('fails on a refused token instead of storing the message', async () => {
      const { fake, adapter } = graphHarness();
      const id = await fake.addMessage(withFile(1));
      fake.failAttachmentLists(401);
      await expect(adapter.getMessages([id])).rejects.toMatchObject({ code: 'auth_expired' });
    });

    it('skips a message deleted before its attachments could be listed', async () => {
      const { fake, adapter } = graphHarness();
      const id = await fake.addMessage(withFile(1));
      const other = await fake.addMessage(message(2));
      fake.failAttachmentLists(404);
      const messages = await adapter.getMessages([id, other]);
      expect(messages.map((m) => m.providerMessageId)).toEqual([other]);
    });
  });

  it('retries throttled requests honouring Retry-After', async () => {
    const { fake, adapter, sleeps } = graphHarness();
    fake.throttle(2, 3);
    const profile = await adapter.getProfile();
    expect(profile.address).toBe('user@cophrase.test');
    expect(sleeps).toEqual([3000, 3000]);
  });

  it('retries throttled batch sub-requests', async () => {
    const { fake, adapter, sleeps } = graphHarness();
    const ids = [await fake.addMessage(message(1)), await fake.addMessage(message(2))];
    fake.throttle(1, 2, 'batchItem');
    const messages = await adapter.getMessages(ids);
    expect(messages).toHaveLength(2);
    expect(sleeps).toEqual([2000]);
  });

  it('gives up with rate_limited when throttling persists or Retry-After is too long', async () => {
    const { fake, adapter } = graphHarness(new GraphFake(), { maxRetries: 2 });
    fake.throttle(10, 1);
    await expect(adapter.getProfile()).rejects.toMatchObject({ code: 'rate_limited' });
    const long = graphHarness(new GraphFake(), { maxRetryWaitMs: 5_000 });
    long.fake.throttle(1, 120);
    const error = await long.adapter.getProfile().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ code: 'rate_limited', retryAfterMs: 120_000 });
    expect(long.sleeps).toEqual([]);
  });

  it('maps 401 to auth_expired', async () => {
    const fake = new GraphFake();
    const adapter = createGraphAdapter(
      {
        credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve('stale-token') },
        fetch: fake.fetch,
      },
      { baseUrl: fake.baseUrl },
    );
    await expect(adapter.getProfile()).rejects.toMatchObject({ code: 'auth_expired' });
  });

  it('refuses to follow page links to another host', async () => {
    const { fake, adapter } = graphHarness();
    await expect(
      adapter.sync('https://evil.example/v1.0/me/mailFolders/x/messages/delta', 'x'),
    ).rejects.toMatchObject({ code: 'provider' });
    expect(fake.requests).toHaveLength(0);
  });

  it('honours before/since windows and paging when listing', async () => {
    const { fake, adapter } = graphHarness();
    for (let n = 1; n <= 12; n += 1) await fake.addMessage(message(n));
    const inbox = fake.wellKnownId('inbox');
    const result = await adapter.listMessages(
      {
        limit: 3,
        since: new Date(Date.UTC(2026, 0, 1) + 4 * 60_000),
        before: new Date(Date.UTC(2026, 0, 1) + 10 * 60_000),
      },
      inbox,
    );
    expect(result.messages.map((m) => m.subject)).toEqual(['Message 9', 'Message 8', 'Message 7']);
    const next = await adapter.listMessages({ limit: 3, pageToken: result.nextPageToken! }, inbox);
    expect(next.messages.map((m) => m.subject)).toEqual(['Message 6', 'Message 5', 'Message 4']);
    expect(next.nextPageToken).toBeNull();
  });

  it('gives search results the immutable ids sync stores', async () => {
    const { fake, adapter } = graphHarness();
    const id = await fake.addMessage(message(1, { subject: 'Quarterly budget' }));
    const found = await adapter.search('budget', { limit: 10 });
    expect(found.messages.map((m) => m.providerMessageId)).toEqual([id]);
  });

  it('passes search through as KQL and narrows by window', async () => {
    const { fake, adapter } = graphHarness();
    await fake.addMessage(message(1, { subject: 'Quarterly "budget" review' }));
    await fake.addMessage(message(2, { subject: 'Lunch' }));
    await fake.addMessage(
      message(3, { subject: 'Budget follow-up', date: new Date(Date.UTC(2026, 2, 1)) }),
      fake.wellKnownId('archive'),
    );
    const all = await adapter.search('budget', { limit: 10 });
    expect(all.messages.map((m) => m.subject).sort()).toEqual([
      'Budget follow-up',
      'Quarterly "budget" review',
    ]);
    const windowed = await adapter.search('budget', {
      limit: 10,
      since: new Date(Date.UTC(2026, 1, 1)),
    });
    expect(windowed.messages.map((m) => m.subject)).toEqual(['Budget follow-up']);
    const quoted = await adapter.search('"budget"', { limit: 10 });
    expect(quoted.messages.map((m) => m.subject)).toEqual(['Quarterly "budget" review']);
  });
});

describe('graph client hardening', () => {
  it('retries a 401 once with a freshly requested token', async () => {
    const fake = new GraphFake();
    const tokens = ['stale-token', fake.accessToken];
    let calls = 0;
    const adapter = createGraphAdapter(
      {
        credentials: {
          kind: 'oauth',
          getAccessToken: () => Promise.resolve(tokens[Math.min(calls++, tokens.length - 1)]!),
        },
        fetch: fake.fetch,
      },
      { baseUrl: fake.baseUrl },
    );
    await expect(adapter.getProfile()).resolves.toMatchObject({
      address: expect.any(String) as unknown,
    });
    expect(calls).toBe(2);
  });

  it('keeps provider free text out of error messages', async () => {
    const adapter = createGraphAdapter(
      {
        credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve('token') },
        fetch: () =>
          Promise.resolve(
            new Response(
              JSON.stringify({ error: { code: 'Subject: board minutes', message: 'x' } }),
              {
                status: 400,
              },
            ),
          ),
      },
      { baseUrl: 'https://graph.example.test/v1.0' },
    );
    const error = (await adapter.getProfile().catch((e: unknown) => e)) as ProviderError;
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.message).toBe('Graph request failed (400)');
  });
});
