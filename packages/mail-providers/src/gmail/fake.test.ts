// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { ProviderError, type MailAdapter } from '../adapter.ts';
import { createGmailAdapter } from './adapter.ts';
import { FAKE_ACCESS_TOKEN, GmailFake, populateLargeMailbox } from './fake.ts';
import { RequestGate } from '../gate.ts';

const auth = (fake: GmailFake) => ({
  headers: { authorization: `Bearer ${FAKE_ACCESS_TOKEN}` },
  fetch: fake.fetch,
});

describe('gmail fake', () => {
  // Large-mailbox generation runs only with PERF=1 (machine resource rules).
  it.runIf(process.env.PERF === '1')(
    'generates a deterministic 100k mailbox quickly and serves first paint from it',
    async () => {
      const fake = new GmailFake();
      const started = performance.now();
      const summary = populateLargeMailbox(fake);
      const elapsed = performance.now() - started;
      expect(summary.count).toBe(100_000);
      expect(fake.messageCount).toBe(100_000);
      expect(elapsed).toBeLessThan(5_000);
      expect(summary.inbox).toBeGreaterThan(20_000);
      expect(summary.threads).toBeLessThan(summary.count);

      const adapter = createGmailAdapter({
        credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve(FAKE_ACCESS_TOKEN) },
        fetch: fake.fetch,
      });
      const paintStarted = performance.now();
      const inbox = await adapter.listMessages({ limit: 50 }, 'INBOX');
      expect(performance.now() - paintStarted).toBeLessThan(2_000);
      expect(inbox.messages).toHaveLength(50);
      expect(inbox.nextPageToken).not.toBeNull();
      const times = inbox.messages.map((m) => m.internalDate.getTime());
      expect([...times].sort((a, b) => b - a)).toEqual(times);
      expect(inbox.messages.every((m) => m.placements.some((p) => p.folderProviderId === 'INBOX')));

      const again = new GmailFake();
      populateLargeMailbox(again);
      const firstIds = inbox.messages.map((m) => m.providerMessageId);
      const response = await again.fetch(
        'https://gmail.googleapis.com/gmail/v1/users/me/messages?labelIds=INBOX&maxResults=50',
        auth(again),
      );
      const body = (await response.json()) as { messages: Array<{ id: string }> };
      expect(body.messages.map((m) => m.id)).toEqual(firstIds);
      expect(again.rawMessage(firstIds[0] as string)).toBe(fake.rawMessage(firstIds[0] as string));
    },
    30_000,
  );

  it('creates user labels through labels.create, refusing a name that exists', async () => {
    const fake = new GmailFake();
    const create = (name: unknown) =>
      fake.fetch('https://gmail.googleapis.com/gmail/v1/users/me/labels', {
        method: 'POST',
        headers: { ...auth(fake).headers, 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
    const parent = await create('AI');
    expect(parent.status).toBe(200);
    const nested = await create('AI/Receipts');
    expect(nested.status).toBe(200);
    const label = (await nested.json()) as { id: string; name: string; type: string };
    expect(label).toMatchObject({ name: 'AI/Receipts', type: 'user' });
    expect(fake.labelIdByName('AI/Receipts')).toBe(label.id);
    const list = (await (
      await fake.fetch('https://gmail.googleapis.com/gmail/v1/users/me/labels', auth(fake))
    ).json()) as { labels: { id: string }[] };
    expect(list.labels.map((l) => l.id)).toContain(label.id);

    const taken = await create('ai/receipts');
    expect(taken.status).toBe(409);
    expect(await taken.json()).toMatchObject({
      error: { code: 409, errors: [{ reason: 'duplicate' }] },
    });
    expect((await create('')).status).toBe(400);
    expect((await create(42)).status).toBe(400);
    // The adapter seam: optional, and a taken name is the `name_taken` provider error.
    const seam: MailAdapter['createLabel'] = undefined;
    expect(seam).toBeUndefined();
    expect(new ProviderError('name_taken', 'Label name exists').code).toBe('name_taken');
  });

  it('varies with the seed and supports small mailboxes', () => {
    const a = new GmailFake();
    const b = new GmailFake();
    const sa = populateLargeMailbox(a, { count: 500, seed: 1 });
    const sb = populateLargeMailbox(b, { count: 500, seed: 2 });
    expect(sa.count).toBe(500);
    expect([sa.inbox, sa.unread, sa.threads]).not.toEqual([sb.inbox, sb.unread, sb.threads]);
  });

  it('rejects requests without the bearer token', async () => {
    const fake = new GmailFake();
    const response = await fake.fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile');
    expect(response.status).toBe(401);
    const ok = await fake.fetch(
      'https://gmail.googleapis.com/gmail/v1/users/me/profile',
      auth(fake),
    );
    expect(await ok.json()).toMatchObject({ emailAddress: 'user@cophrase.test' });
  });

  it('keeps refusing during a quota penalty, then lets requests in again', async () => {
    let now = 0;
    const fake = new GmailFake({
      quota: {
        unitsPerSecond: 1,
        windowMs: 10_000,
        penaltyMs: 12_000,
        status: 403,
        retryHint: true,
        now: () => now,
      },
    });
    const profile = () =>
      fake.fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', auth(fake));
    for (let index = 0; index < 10; index += 1) expect((await profile()).status).toBe(200);
    const refused = await profile();
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({
      error: {
        status: 'PERMISSION_DENIED',
        errors: [{ reason: 'rateLimitExceeded' }],
        message: `User-rate limit exceeded.  Retry after ${new Date(12_000).toISOString()}`,
      },
    });
    // The window emptied after 10 s, but the penalty runs 12 s (refusals do not extend it).
    now = 11_000;
    expect((await profile()).status).toBe(403);
    now = 12_000;
    expect((await profile()).status).toBe(200);
    expect(fake.penalties).toBe(1);
  });

  it('pages messages.list stably while new mail arrives', async () => {
    const fake = new GmailFake();
    populateLargeMailbox(fake, { count: 300 });
    const base = 'https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=100';
    const seen: string[] = [];
    let token: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const url = token ? `${base}&pageToken=${token}` : base;
      const body = (await (await fake.fetch(url, auth(fake))).json()) as {
        messages?: Array<{ id: string }>;
        nextPageToken?: string;
      };
      seen.push(...(body.messages ?? []).map((m) => m.id));
      if (page === 0) {
        fake.insertMessage({
          from: { email: 'late@example.test' },
          to: [{ email: fake.address }],
          subject: 'Late',
          date: new Date(Date.UTC(2027, 0, 1)),
        });
      }
      token = body.nextPageToken;
      if (!token) break;
    }
    // The late message sorts before page one's boundary, so later pages neither repeat nor skip.
    expect(new Set(seen).size).toBe(seen.length);
    const everything = (await (
      await fake.fetch(`${base.replace('100', '500')}`, auth(fake))
    ).json()) as { messages: Array<{ id: string }> };
    expect(everything.messages).toHaveLength(seen.length + 1);
    expect(everything.messages.slice(1).map((m) => m.id)).toEqual(seen);
  });

  it('serves threads, label counts, metadata headers and history type filters', async () => {
    const fake = new GmailFake();
    const root = fake.insertMessage({
      from: { email: 'a@example.test' },
      to: [{ email: fake.address }],
      subject: 'Hello',
      date: new Date(Date.UTC(2026, 0, 1)),
      text: 'first',
      messageId: '<h1@x.test>',
    });
    const start = fake.historyId;
    fake.insertMessage({
      from: { email: 'b@example.test' },
      to: [{ email: fake.address }],
      subject: 'Re: Hello',
      date: new Date(Date.UTC(2026, 0, 2)),
      text: 'second',
      inReplyTo: '<h1@x.test>',
    });
    fake.modifyMessage(root, { remove: ['UNREAD'] });
    const get = async (path: string) =>
      (
        await fake.fetch(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, auth(fake))
      ).json();

    const thread = (await get(`threads/${root}?format=minimal`)) as { messages: unknown[] };
    expect(thread.messages).toHaveLength(2);
    expect(await get('labels/INBOX')).toMatchObject({
      messagesTotal: 2,
      messagesUnread: 1,
      threadsTotal: 1,
      threadsUnread: 1,
    });
    const metadata = (await get(`messages/${root}?format=metadata&metadataHeaders=Subject`)) as {
      payload: { headers: unknown[] };
    };
    expect(metadata.payload.headers).toEqual([{ name: 'Subject', value: 'Hello' }]);
    const history = (await get(`history?startHistoryId=${start}&historyTypes=labelRemoved`)) as {
      history: Array<Record<string, unknown>>;
    };
    expect(history.history).toHaveLength(1);
    expect(history.history[0]).toHaveProperty('labelsRemoved');
    expect(history.history[0]).not.toHaveProperty('messagesAdded');
  });

  it('refuses requests over its concurrency limit; batch parts count one by one', async () => {
    const fake = new GmailFake({ concurrentRequests: 2, latency: () => 30 });
    const ids = Array.from({ length: 3 }, (_, i) =>
      fake.insertMessage({
        from: { email: 'a@example.test' },
        to: [{ email: fake.address }],
        subject: `M${i}`,
        date: new Date(Date.UTC(2026, 0, 1 + i)),
      }),
    );
    const get = (id: string) =>
      fake.fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}`, auth(fake));
    const statuses = await Promise.all(ids.map(async (id) => (await get(id)).status));
    expect(statuses.sort()).toEqual([200, 200, 429]);
    expect(fake.throttledConcurrent).toBe(1);
    const refused = await Promise.all([get(ids[0]!), get(ids[1]!), get(ids[2]!)]).then((r) =>
      r.find((response) => response.status === 429)!.json(),
    );
    expect(refused).toMatchObject({
      error: {
        code: 429,
        status: 'RESOURCE_EXHAUSTED',
        errors: [
          { reason: 'rateLimitExceeded', message: 'Too many concurrent requests for user.' },
        ],
      },
    });

    // An HTTP batch of three parts: the parts run in parallel and one is refused.
    const adapter = createGmailAdapter(
      {
        credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve(FAKE_ACCESS_TOKEN) },
        fetch: fake.fetch,
      },
      { gate: false, writeRetry: { maxAttempts: 1 } },
    );
    const before = fake.throttledConcurrent;
    await adapter
      .getWriteState(ids.map((providerMessageId) => ({ providerMessageId })))
      .catch(() => null);
    expect(fake.throttledConcurrent).toBe(before + 1);
  });

  it('keeps reads under the gate: a concurrency refusal narrows them, never slows the rate', async () => {
    const fake = new GmailFake({ concurrentRequests: 3, latency: () => 10 });
    const ids = Array.from({ length: 30 }, (_, i) =>
      fake.insertMessage({
        from: { email: 'a@example.test' },
        to: [{ email: fake.address }],
        subject: `M${i}`,
        date: new Date(Date.UTC(2026, 0, 1, i)),
      }),
    );
    const rateLimited: Array<number | null> = [];
    const gate = new RequestGate();
    const adapter = createGmailAdapter(
      {
        credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve(FAKE_ACCESS_TOKEN) },
        fetch: fake.fetch,
      },
      {
        concurrency: 8,
        // Retries spread over seconds, as with the default policy: the gate cuts once a second.
        retry: { baseDelayMs: 400 },
        gate,
        onRateLimited: (ms) => rateLimited.push(ms),
      },
    );
    const messages = await adapter.getMessages(ids);
    expect(messages).toHaveLength(30);
    expect(fake.throttledConcurrent).toBeGreaterThan(0);
    // Refusals within a second count once: reads narrowed from 8 (to 4, or 2 a second later).
    expect(gate.readLimit).toBeLessThanOrEqual(4);
    expect(gate.refusals).toBe(fake.throttledConcurrent);
    expect(fake.throttledConcurrent).toBeLessThan(20);
    expect(rateLimited).toEqual([]);
  }, 20_000);
});
