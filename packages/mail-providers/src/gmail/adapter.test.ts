// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { ProviderError } from '../adapter.ts';
import type { MailAdapter, ProviderChange } from '../adapter.ts';
import {
  runAdapterComposeConformance,
  runAdapterConformance,
  runAdapterWriteConformance,
} from '../conformance.ts';
import type { TestMessageInput } from '../mime.ts';
import { createGmailAdapter } from './adapter.ts';
import type { GmailAdapterOptions } from './adapter.ts';
import { FAKE_ACCESS_TOKEN, GmailFake, createGmailScenarioDriver } from './fake.ts';
import { gmailOutgoing } from './driver.ts';
import { parseRetryAfter, refusalOf, retryAfterInMessage } from './http.ts';

const address = 'user@cophrase.test';
const me = { name: 'Test User', email: address };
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

function setup(options: GmailAdapterOptions = {}) {
  const fake = new GmailFake({ address });
  const sleeps: number[] = [];
  const adapter = createGmailAdapter(
    {
      credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve(FAKE_ACCESS_TOKEN) },
      fetch: fake.fetch,
    },
    {
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      random: () => 0.5,
      ...options,
    },
  );
  return { fake, adapter, sleeps };
}

async function drain(adapter: MailAdapter, cursor: string) {
  const changes: ProviderChange[] = [];
  let pages = 0;
  let current = cursor;
  for (;;) {
    const result = await adapter.sync(current);
    if (result.status !== 'ok') throw new Error('expired');
    pages += 1;
    changes.push(...result.changes);
    current = result.cursor;
    if (!result.hasMore) return { changes, cursor: current, pages };
  }
}

const gmailSetup = () => {
  const { fake, adapter } = setup();
  return Promise.resolve({
    adapter,
    driver: createGmailScenarioDriver(fake),
    teardown: () => adapter.close(),
  });
};

runAdapterConformance('gmail', gmailSetup, { model: 'labels', address });
runAdapterWriteConformance('gmail', gmailSetup, { model: 'labels', address, writes: true });
runAdapterComposeConformance('gmail', gmailSetup, {
  model: 'labels',
  address,
  compose: { outgoing: gmailOutgoing, providerDrafts: true, listsDrafts: true },
});

describe('gmail adapter', () => {
  it('nests user labels by path and keeps orphans whole', async () => {
    const { fake, adapter } = setup();
    const work = fake.createLabel('Work');
    const clients = fake.createLabel('Work/Clients');
    const acme = fake.createLabel('Work/Clients/Acme');
    const deep = fake.createLabel('Work/Missing/Deep');
    const orphan = fake.createLabel('Orphan/Child');
    const folders = await adapter.listFolders();
    const byId = new Map(folders.map((f) => [f.providerId, f]));
    expect(byId.get(work)).toMatchObject({ name: 'Work', parentProviderId: null, type: 'user' });
    expect(byId.get(clients)).toMatchObject({ name: 'Clients', parentProviderId: work });
    expect(byId.get(acme)).toMatchObject({ name: 'Acme', parentProviderId: clients });
    expect(byId.get(deep)).toMatchObject({ name: 'Missing/Deep', parentProviderId: work });
    expect(byId.get(orphan)).toMatchObject({ name: 'Orphan/Child', parentProviderId: null });
    expect(folders.every((f) => !f.isFolder)).toBe(true);
  });

  it('maps system and category labels and hides UNREAD and CHAT', async () => {
    const { adapter } = setup();
    const folders = await adapter.listFolders();
    const system = Object.fromEntries(folders.map((f) => [f.providerId, [f.systemId, f.name]]));
    expect(system).toMatchObject({
      INBOX: ['inbox', 'Inbox'],
      SENT: ['sent', 'Sent'],
      DRAFT: ['draft', 'Drafts'],
      TRASH: ['trash', 'Trash'],
      SPAM: ['spam', 'Spam'],
      STARRED: ['starred', 'Starred'],
      IMPORTANT: ['important', 'Important'],
      CATEGORY_PERSONAL: ['category_personal', 'Personal'],
      CATEGORY_SOCIAL: ['category_social', 'Social'],
      CATEGORY_PROMOTIONS: ['category_promotions', 'Promotions'],
      CATEGORY_UPDATES: ['category_updates', 'Updates'],
      CATEGORY_FORUMS: ['category_forums', 'Forums'],
    });
    expect(system.UNREAD).toBeUndefined();
    expect(system.CHAT).toBeUndefined();
  });

  it('derives flags and placements from labels', async () => {
    const { fake, adapter } = setup();
    const id = fake.insertMessage(message(1), {
      labelIds: ['INBOX', 'UNREAD', 'STARRED', 'CATEGORY_UPDATES'],
    });
    const [m] = await adapter.getMessages([id]);
    expect(m).toMatchObject({ unread: true, starred: true, draft: false });
    expect(m?.placements.map((p) => p.folderProviderId).sort()).toEqual(
      ['CATEGORY_UPDATES', 'INBOX', 'STARRED'].sort(),
    );
    expect(m?.internalDate.toISOString()).toBe('2026-01-01T00:01:00.000Z');
    expect(m?.providerVersion).toBe(String(fake.getMessage(id)?.historyId));
    expect(m?.sizeEstimate).toBeGreaterThan(0);
  });

  it('decodes HTML entities in snippets', async () => {
    const { fake, adapter } = setup();
    const id = fake.insertMessage(message(1, { text: `It's <fine> & "done"` }));
    const [m] = await adapter.getMessages([id]);
    expect(m?.snippet).toBe(`It's <fine> & "done"`);
  });

  it('pages history and reports the final historyId', async () => {
    const { fake, adapter } = setup({ historyPageSize: 50 });
    const ids = Array.from({ length: 30 }, (_, n) => fake.insertMessage(message(n)));
    const cursor = await adapter.getStartCursor();
    for (const id of ids) {
      fake.modifyMessage(id, { remove: ['UNREAD'] });
      fake.modifyMessage(id, { add: ['STARRED'] });
      fake.modifyMessage(id, { remove: ['INBOX'] });
      fake.modifyMessage(id, { add: ['IMPORTANT'] });
    }
    const added = fake.insertMessage(message(99));
    const { changes, cursor: next, pages } = await drain(adapter, cursor);
    expect(pages).toBe(3); // 121 records at 50 per page
    expect(next).toBe(String(fake.historyId));
    const updates = changes.filter((c) => c.type === 'update');
    // A message's changes can span pages; its last update carries the final state.
    const last = new Map(updates.map((c) => [c.providerMessageId, c]));
    expect(last.size).toBe(30);
    for (const change of last.values()) {
      expect(change).toMatchObject({ unread: false, starred: true });
      expect(change.placements?.map((p) => p.folderProviderId).sort()).toEqual([
        'IMPORTANT',
        'STARRED',
      ]);
    }
    expect(
      changes.filter((c) => c.type === 'upsert').map((c) => c.message.providerMessageId),
    ).toEqual([added]);
    const again = await adapter.sync(next);
    expect(again).toMatchObject({ status: 'ok', changes: [], hasMore: false, cursor: next });
  });

  it('collapses add-then-delete within a page and deletes missing relabelled messages', async () => {
    const { fake, adapter } = setup();
    const kept = fake.insertMessage(message(1));
    const cursor = await adapter.getStartCursor();
    const transient = fake.insertMessage(message(2));
    fake.modifyMessage(transient, { add: ['STARRED'] });
    fake.deleteMessage(transient);
    fake.modifyMessage(kept, { add: ['STARRED'] });
    const { changes } = await drain(adapter, cursor);
    expect(changes).toEqual([
      { type: 'delete', providerMessageId: transient },
      expect.objectContaining({ type: 'update', providerMessageId: kept, starred: true }),
    ]);
  });

  it('reports folders_changed when history carries an unknown label', async () => {
    const { fake, adapter } = setup();
    const id = fake.insertMessage(message(1));
    await adapter.listFolders();
    const cursor = await adapter.getStartCursor();
    fake.modifyMessage(id, { add: [fake.createLabel('Fresh')] });
    const { changes } = await drain(adapter, cursor);
    expect(changes[0]).toEqual({ type: 'folders_changed' });
  });

  it('retries failed batch items individually and drops deleted ones', async () => {
    const { fake, adapter, sleeps } = setup();
    const a = fake.insertMessage(message(1));
    const b = fake.insertMessage(message(2));
    const gone = fake.insertMessage(message(3));
    fake.deleteMessage(gone);
    fake.injectFault({ status: 500, times: 2, match: `messages/${b}` });
    const result = await adapter.getMessages([b, gone, a, a]);
    expect(result.map((m) => m.providerMessageId)).toEqual([b, a]);
    expect(sleeps).toHaveLength(2);
    const bCalls = fake.requests.filter((r) => r.path === `messages/${b}`);
    expect(bCalls).toHaveLength(3);
  });

  it('fails the batch when an item keeps failing', async () => {
    const { fake, adapter } = setup({ retry: { maxAttempts: 3 } });
    const a = fake.insertMessage(message(1));
    fake.injectFault({ status: 503, times: 10, match: `messages/${a}` });
    await expect(adapter.getMessages([a])).rejects.toMatchObject({ code: 'provider' });
  });

  it('honours Retry-After on 429 and then succeeds', async () => {
    const { fake, adapter, sleeps } = setup();
    fake.injectFault({ status: 429, times: 2, retryAfterSeconds: 2, match: 'profile' });
    await expect(adapter.getProfile()).resolves.toEqual({ address, displayName: null });
    expect(sleeps).toEqual([2000, 2000]);
  });

  it('backs off with jitter on 403 rateLimitExceeded without Retry-After', async () => {
    const { fake, adapter, sleeps } = setup({ retry: { baseDelayMs: 100 } });
    fake.injectFault({ status: 403, times: 3, reason: 'userRateLimitExceeded', match: 'labels' });
    await adapter.listFolders();
    // Equal jitter with random() = 0.5: 3/4 of 100, 200, 400.
    expect(sleeps).toEqual([75, 150, 300]);
  });

  it('surfaces rate_limited with retryAfterMs when retries run out or the wait is too long', async () => {
    const exhausted = setup({ retry: { maxAttempts: 3 } });
    exhausted.fake.injectFault({ status: 429, times: 5, retryAfterSeconds: 1 });
    const error = await exhausted.adapter.getProfile().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ code: 'rate_limited', retryAfterMs: 1000 });
    expect(exhausted.sleeps).toEqual([1000, 1000]);

    const long = setup();
    long.fake.injectFault({ status: 429, retryAfterSeconds: 3600 });
    await expect(long.adapter.getProfile()).rejects.toMatchObject({
      code: 'rate_limited',
      retryAfterMs: 3_600_000,
    });
    expect(long.sleeps).toEqual([]);
  });

  it('retries network failures, then reports network', async () => {
    const { fake, adapter } = setup({ retry: { maxAttempts: 2 } });
    fake.injectFault({ status: 0 });
    await expect(adapter.getProfile()).resolves.toMatchObject({ address });
    fake.injectFault({ status: 0, times: 2 });
    await expect(adapter.getProfile()).rejects.toMatchObject({ code: 'network' });
  });

  it('maps 401 to auth_expired after one token refresh', async () => {
    const { fake, adapter } = setup();
    let calls = 0;
    const counting = createGmailAdapter({
      credentials: {
        kind: 'oauth',
        getAccessToken: () => {
          calls += 1;
          return Promise.resolve(FAKE_ACCESS_TOKEN);
        },
      },
      fetch: fake.fetch,
    });
    fake.revokeAccess();
    await expect(adapter.listFolders()).rejects.toMatchObject({ code: 'auth_expired' });
    await expect(counting.getProfile()).rejects.toMatchObject({ code: 'auth_expired' });
    expect(calls).toBe(2);
  });

  it('expires a history cursor and accepts a fresh one', async () => {
    const { fake, adapter } = setup();
    fake.insertMessage(message(1));
    const old = await adapter.getStartCursor();
    fake.expireHistory();
    expect(await adapter.sync(old)).toEqual({ status: 'expired' });
    expect(await adapter.sync('not-a-cursor')).toEqual({ status: 'expired' });
    const fresh = await adapter.getStartCursor();
    const added = fake.insertMessage(message(2));
    const { changes } = await drain(adapter, fresh);
    expect(changes.map((c) => c.type === 'upsert' && c.message.providerMessageId)).toEqual([added]);
  });

  it('expires cursors older than the retained history', async () => {
    const fake = new GmailFake({ address, historyLimit: 10 });
    const adapter = createGmailAdapter({
      credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve(FAKE_ACCESS_TOKEN) },
      fetch: fake.fetch,
    });
    const cursor = await adapter.getStartCursor();
    for (let n = 0; n < 11; n += 1) fake.insertMessage(message(n));
    expect(await adapter.sync(cursor)).toEqual({ status: 'expired' });
  });

  it('threads replies by references and keeps same-subject strangers apart', async () => {
    const { fake, adapter } = setup();
    const root = fake.insertMessage(message(1, { subject: 'Trip', messageId: '<t1@x.test>' }));
    const cursor = await adapter.getStartCursor();
    const reply = fake.insertMessage(
      message(2, {
        subject: 'Re: Trip',
        messageId: '<t2@x.test>',
        inReplyTo: '<t1@x.test>',
        references: ['<t1@x.test>'],
      }),
    );
    const replyToReply = fake.insertMessage(
      message(3, {
        subject: 'Re: Trip',
        messageId: '<t3@x.test>',
        inReplyTo: '<t2@x.test>',
        references: ['<t1@x.test>', '<t2@x.test>'],
      }),
    );
    const stranger = fake.insertMessage(message(4, { subject: 'Trip' }));
    const messages = await adapter.getMessages([root, reply, replyToReply, stranger]);
    const [r, a, b, s] = messages;
    expect(new Set([r?.providerThreadId, a?.providerThreadId, b?.providerThreadId]).size).toBe(1);
    expect(s?.providerThreadId).not.toBe(r?.providerThreadId);
    expect(b).toMatchObject({
      rfcMessageId: '<t3@x.test>',
      inReplyTo: '<t2@x.test>',
      references: ['<t1@x.test>', '<t2@x.test>'],
    });
    const { changes } = await drain(adapter, cursor);
    const upserted = changes.flatMap((c) => (c.type === 'upsert' ? [c.message] : []));
    expect(upserted.map((m) => m.providerThreadId)).toEqual([
      r?.providerThreadId,
      r?.providerThreadId,
      s?.providerThreadId,
    ]);
  });

  it('returns inline parts with the body and fetches inline attachments', async () => {
    const { fake, adapter } = setup();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const id = fake.insertMessage(
      message(1, {
        html: '<p><img src="cid:logo@x"></p>',
        attachments: [
          { filename: 'logo.png', mimeType: 'image/png', content: png, contentId: 'logo@x' },
        ],
      }),
    );
    const [m] = await adapter.getMessages([id]);
    expect(m?.attachments).toEqual([
      expect.objectContaining({ filename: 'logo.png', contentId: 'logo@x', inline: true, size: 7 }),
    ]);
    expect(await adapter.getAttachment(id, m!.attachments[0]!)).toEqual(png);
    const body = await adapter.getBody(id);
    expect(body.inlineParts).toEqual([{ contentId: 'logo@x', mimeType: 'image/png', data: png }]);
  });

  it('reads attachments whose data came inline with the part', async () => {
    const { fake, adapter } = setup();
    const raw = [
      'From: alice@example.test',
      'To: user@cophrase.test',
      'Subject: Inline data',
      'Date: Thu, 01 Jan 2026 00:00:00 GMT',
      'Message-ID: <inline@x.test>',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="b"',
      '',
      '--b',
      'Content-Type: text/plain',
      '',
      'hello',
      '--b',
      'Content-Type: image/gif',
      'Content-ID: <dot@x>',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('GIF89a').toString('base64'),
      '--b--',
      '',
    ].join('\r\n');
    const id = fake.insertRawMessage(raw);
    const [m] = await adapter.getMessages([id]);
    expect(m?.attachments).toEqual([
      expect.objectContaining({ providerRef: 'part:1', contentId: 'dot@x', inline: true }),
    ]);
    const bytes = await adapter.getAttachment(id, m!.attachments[0]!);
    expect(new TextDecoder().decode(bytes)).toBe('GIF89a');
  });

  it('lists across spam and trash, or one label, newest first within the window', async () => {
    const { fake, adapter } = setup();
    const label = fake.createLabel('Receipts');
    fake.insertMessage(message(1), { labelIds: ['SPAM'] });
    fake.insertMessage(message(2), { labelIds: ['TRASH'] });
    fake.insertMessage(message(3), { labelIds: ['INBOX', label] });
    fake.insertMessage(message(4));
    const all = await adapter.listMessages({ limit: 10 });
    expect(all.messages.map((m) => m.subject)).toEqual([
      'Message 4',
      'Message 3',
      'Message 2',
      'Message 1',
    ]);
    const labelled = await adapter.listMessages({ limit: 10 }, label);
    expect(labelled.messages.map((m) => m.subject)).toEqual(['Message 3']);
    const before = await adapter.listMessages({
      limit: 10,
      before: new Date(Date.UTC(2026, 0, 1) + 3 * 60_000),
      since: new Date(Date.UTC(2026, 0, 1) + 2 * 60_000),
    });
    expect(before.messages.map((m) => m.subject)).toEqual(['Message 2']);
  });

  it('passes search queries through unchanged, plus the window', async () => {
    const { fake, adapter } = setup();
    fake.insertMessage(message(1, { subject: 'Budget 2026' }));
    fake.insertMessage(message(2, { subject: 'Lunch' }));
    fake.insertMessage(message(3, { subject: 'Budget draft' }), { labelIds: ['SPAM'] });
    const result = await adapter.search('subject:budget', { limit: 5 });
    expect(result.messages.map((m) => m.subject)).toEqual(['Budget 2026']);
    const request = fake.requests.find((r) => r.path === 'messages');
    expect(request?.query.get('q')).toBe('subject:budget');
    expect(request?.query.get('includeSpamTrash')).toBeNull();
    await adapter.search('from:alice', { limit: 5, since: new Date(Date.UTC(2026, 0, 1)) });
    expect(
      fake.requests
        .filter((r) => r.path === 'messages')
        .at(-1)
        ?.query.get('q'),
    ).toBe(`from:alice after:${Date.UTC(2026, 0, 1) / 1000 - 1}`);
  });

  it('requests full metadata without part data', async () => {
    const { fake, adapter } = setup();
    const id = fake.insertMessage(message(1));
    await adapter.getMessages([id]);
    const request = fake.requests.find((r) => r.path === `messages/${id}`);
    expect(request?.query.get('format')).toBe('full');
    expect(request?.query.get('fields')).toContain('body/attachmentId');
    expect(request?.query.get('fields')).not.toContain('body/data');
  });

  it('parses Retry-After seconds and dates', () => {
    expect(parseRetryAfter('3')).toBe(3000);
    expect(parseRetryAfter('Thu, 01 Jan 2026 00:00:10 GMT', Date.UTC(2026, 0, 1))).toBe(10_000);
    expect(parseRetryAfter('soon')).toBeNull();
    expect(parseRetryAfter(null)).toBeNull();
  });

  it('reports every request with its quota units: reads before they go, writes as sent', async () => {
    const fake = new GmailFake();
    fake.loadMessage(message(1), { labelIds: ['INBOX'] });
    fake.finishLoad();
    const reads: number[] = [];
    const writes: number[] = [];
    const refusals: unknown[] = [];
    const adapter = createGmailAdapter(
      {
        credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve(FAKE_ACCESS_TOKEN) },
        fetch: fake.fetch,
      },
      {
        beforeRequest: (units) => {
          reads.push(units);
          return Promise.resolve();
        },
        onRequest: (units) => writes.push(units),
        onRefusal: (refusal) => refusals.push(refusal),
      },
    );
    const listed = await adapter.listMessages({ limit: 10 }, 'INBOX');
    // messages.list 5, then messages.get 5 per message.
    expect(reads).toEqual([5, 5]);
    const target = { providerMessageId: listed.messages[0]!.providerMessageId };
    await adapter.applyChanges([
      { id: 'op-1', kind: 'set_flags', targets: [target], starred: true },
    ]);
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.every((units) => units === 5)).toBe(true);
    expect(refusals).toEqual([]);
  });

  it("keeps a throttle's retry time from its message and the quota limit it names", () => {
    const at = new Date(Date.now() + 15_000).toISOString();
    const body = (message: string, details?: unknown[]) => ({
      error: {
        code: 403,
        message,
        status: 'PERMISSION_DENIED',
        errors: [{ reason: 'rateLimitExceeded', message }],
        ...(details ? { details } : {}),
      },
    });
    const fromMessage = refusalOf(403, body(`User-rate limit exceeded.  Retry after ${at}`), null);
    expect(fromMessage).toMatchObject({ throttle: 'rate', retryAfterFrom: 'message' });
    expect(fromMessage.retryAfterMs).toBeGreaterThan(13_000);
    expect(fromMessage.retryAfterMs).toBeLessThanOrEqual(15_000);
    // The header wins; a date in a message without one is no retry time of ours.
    expect(refusalOf(403, body(`Retry after ${at}`), '2')).toMatchObject({
      retryAfterMs: 2000,
      retryAfterFrom: 'header',
    });
    expect(refusalOf(400, body(`Retry after ${at}`), null).retryAfterMs).toBeUndefined();
    const quota = refusalOf(
      403,
      body('Quota exceeded', [
        {
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'RATE_LIMIT_EXCEEDED',
          metadata: { quota_limit: 'QueriesPerMinutePerUser', quota_limit_value: '15000' },
        },
      ]),
      null,
    );
    expect(quota).toMatchObject({
      quotaLimit: 'QueriesPerMinutePerUser',
      quotaLimitValue: 15_000,
      throttle: 'rate',
    });
    expect(quota.retryAfterMs).toBeUndefined();
    expect(retryAfterInMessage(body('User-rate limit exceeded'))).toBeNull();
  });
});

describe('gmail adapter edge cases (scripted responses)', () => {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  function scripted(handler: (url: URL) => Response) {
    const urls: URL[] = [];
    const adapter = createGmailAdapter({
      credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve('token') },
      fetch: (input) => {
        const url = new URL(typeof input === 'string' ? input : (input as Request).url);
        urls.push(url);
        return Promise.resolve(handler(url));
      },
    });
    return { adapter, urls };
  }

  it('follows an empty history page instead of skipping to the latest historyId', async () => {
    const { adapter, urls } = scripted((url) => {
      if (url.pathname.endsWith('/history') && !url.searchParams.has('pageToken'))
        return json({ historyId: '900', nextPageToken: 'p2' });
      if (url.pathname.endsWith('/history'))
        return json({
          historyId: '900',
          history: [
            {
              id: '150',
              labelsAdded: [{ message: { id: 'm1', threadId: 't1' }, labelIds: ['STARRED'] }],
            },
          ],
        });
      return json({ id: 'm1', threadId: 't1', labelIds: ['INBOX', 'STARRED'] });
    });
    const result = await adapter.sync('100');
    expect(result).toEqual({
      status: 'ok',
      hasMore: false,
      cursor: '900',
      changes: [
        {
          type: 'update',
          providerMessageId: 'm1',
          unread: false,
          starred: true,
          placements: [{ folderProviderId: 'INBOX' }, { folderProviderId: 'STARRED' }],
        },
      ],
    });
    expect(
      urls
        .filter((u) => u.pathname.endsWith('/history'))
        .map((u) => u.searchParams.get('pageToken')),
    ).toEqual([null, 'p2']);
  });

  it('keeps provider free text out of error messages', async () => {
    const { adapter } = scripted(() =>
      json({ error: { errors: [{ reason: 'Subject: quarterly layoffs list' }] } }, 400),
    );
    const error = (await adapter.getProfile().catch((e: unknown) => e)) as ProviderError;
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.message).toBe('Gmail profile: 400');
  });

  it('only ever calls the configured base URL', async () => {
    const { adapter, urls } = scripted((url) =>
      url.pathname.endsWith('/profile')
        ? json({ emailAddress: address, historyId: '1' })
        : json({ id: '..', threadId: 't', labelIds: [] }),
    );
    await adapter.getProfile();
    await adapter.getMessages(['m/../../../evil', '%2F%2Fevil.example', '..']);
    expect(new Set(urls.map((u) => u.origin))).toEqual(new Set(['https://gmail.googleapis.com']));
    expect(urls.every((u) => u.pathname.startsWith('/gmail/v1/users/me/'))).toBe(true);
  });
});
