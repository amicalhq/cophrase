// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { WriteStateIncomplete, type WriteOp } from '../adapter.ts';
import type { TestMessageInput } from '../mime.ts';
import { GMAIL_SCOPES, GMAIL_SMALL_SET_LIMIT } from '../scopes.ts';
import { createGmailAdapter } from './adapter.ts';
import type { GmailAdapterOptions } from './adapter.ts';
import { FAKE_ACCESS_TOKEN, GmailFake } from './fake.ts';
import type { FakeRequest } from './fake.ts';
import type { GmailHistoryRecord } from './types.ts';

/** A write op without its id (distributes over the union). */
type OpInput = WriteOp extends infer T ? (T extends WriteOp ? Omit<T, 'id'> : never) : never;

const address = 'user@cophrase.test';

function message(n: number): TestMessageInput {
  return {
    from: { name: 'Alice', email: 'alice@example.test' },
    to: [{ email: address }],
    subject: `Message ${n}`,
    date: new Date(Date.UTC(2026, 0, 1) + n * 60_000),
    text: `Body ${n}`,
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
      scopes: GMAIL_SCOPES.modify,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      random: () => 0.5,
      ...options,
    },
  );
  const ids = (count: number) =>
    Array.from({ length: count }, (_, i) => fake.insertMessage(message(i + 1)));
  const targets = (list: string[]) => list.map((providerMessageId) => ({ providerMessageId }));
  /** Requests the adapter sent from now on (top-level and batch parts). */
  const track = () => {
    const from = fake.requests.length;
    return () => fake.requests.slice(from);
  };
  return { fake, adapter, sleeps, ids, targets, track };
}

const writes = (requests: FakeRequest[]) => requests.filter((r) => r.method === 'POST');
const outer = (requests: FakeRequest[]) => requests.filter((r) => !r.batched);

/** A set too large for per-message requests (batchModify / HTTP batch). */
const LARGE = GMAIL_SMALL_SET_LIMIT + 2;

let n = 0;
const op = (value: OpInput): WriteOp => ({ ...value, id: `op-${(n += 1)}` });

describe('gmail writes', () => {
  it('derives capabilities.write from the grant scope', () => {
    const write = (scopes: GmailAdapterOptions['scopes']) =>
      setup({ scopes }).adapter.capabilities.write;
    expect(write(GMAIL_SCOPES.modify)).toBe(true);
    expect(write(`openid ${GMAIL_SCOPES.full}`)).toBe(true);
    expect(write(GMAIL_SCOPES.readonly)).toBe(false);
    expect(write(undefined)).toBe(false);
  });

  it('writes a small set with one messages.modify per message, with state', async () => {
    const { fake, adapter, ids, targets, track } = setup();
    expect(GMAIL_SMALL_SET_LIMIT).toBe(10);
    const list = ids(3);
    const sent = track();
    const [result] = await adapter.applyChanges([
      op({ kind: 'set_flags', targets: targets(list), unread: false, starred: true }),
    ]);
    expect(result?.items.map((item) => item.status)).toEqual(['ok', 'ok', 'ok']);
    expect(sent().map((r) => [r.path, r.batched])).toEqual(
      list.map((id) => [`messages/${id}/modify`, false]),
    );
    expect(sent()[0]?.body).toEqual({ addLabelIds: ['STARRED'], removeLabelIds: ['UNREAD'] });
    expect(result?.items[0]).toMatchObject({
      state: { flags: { unread: false, starred: true }, placementsComplete: true },
    });
    for (const id of list) expect(fake.getMessage(id)?.labelIds).toEqual(['INBOX', 'STARRED']);
  });

  it('sets flags on a larger set with one batchModify and no thread calls', async () => {
    const { fake, adapter, ids, targets, track } = setup();
    const list = ids(LARGE);
    const sent = track();
    const [result] = await adapter.applyChanges([
      op({ kind: 'set_flags', targets: targets(list), unread: false, starred: true }),
    ]);
    expect(result?.items.every((item) => item.status === 'ok')).toBe(true);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({
      method: 'POST',
      path: 'messages/batchModify',
      body: { ids: list, addLabelIds: ['STARRED'], removeLabelIds: ['UNREAD'] },
    });
    expect(fake.requests.some((r) => r.path.startsWith('threads'))).toBe(false);
    for (const id of list) expect(fake.getMessage(id)?.labelIds).toEqual(['INBOX', 'STARRED']);
  });

  it('emits labelsRemoved and labelsAdded history per message, echoed by sync', async () => {
    const { fake, adapter, ids, targets } = setup();
    const list = ids(2);
    const cursor = await adapter.getStartCursor();
    await adapter.applyChanges([
      op({
        kind: 'move',
        targets: targets(list),
        fromFolderProviderId: 'INBOX',
        toFolderProviderId: 'SPAM',
      }),
    ]);
    const response = await fake.fetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/history?startHistoryId=${cursor}`,
      { headers: { authorization: `Bearer ${FAKE_ACCESS_TOKEN}` } },
    );
    const { history } = (await response.json()) as { history: GmailHistoryRecord[] };
    for (const id of list) {
      const records = history.filter((record) => record.messages?.[0]?.id === id);
      expect(
        records.map((r) => [r.labelsRemoved?.[0]?.labelIds, r.labelsAdded?.[0]?.labelIds]),
      ).toEqual([
        [['INBOX'], undefined],
        [undefined, ['SPAM']],
      ]);
    }
    const result = await adapter.sync(cursor);
    expect(result.status).toBe('ok');
    const changes = result.status === 'ok' ? result.changes : [];
    for (const id of list) {
      expect(changes).toContainEqual({
        type: 'update',
        providerMessageId: id,
        unread: true,
        starred: false,
        placements: [{ folderProviderId: 'SPAM' }],
      });
    }
  });

  it('splits more than 1000 IDs into several batchModify calls; the fake rejects 1001', async () => {
    const { fake, adapter, targets, track } = setup();
    const list = Array.from({ length: 1001 }, (_, i) => fake.loadMessage(message(i)));
    fake.finishLoad();
    const tooMany = await fake.fetch(
      'https://gmail.googleapis.com/gmail/v1/users/me/messages/batchModify',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${FAKE_ACCESS_TOKEN}` },
        body: JSON.stringify({ ids: list, removeLabelIds: ['UNREAD'] }),
      },
    );
    expect(tooMany.status).toBe(400);
    expect(fake.getMessage(list[0]!)?.labelIds).toContain('UNREAD');

    const sent = track();
    const [result] = await adapter.applyChanges([
      op({ kind: 'set_flags', targets: targets(list), unread: false }),
    ]);
    expect(result?.items.every((item) => item.status === 'ok')).toBe(true);
    expect(sent().map((r) => (r.body as { ids: string[] }).ids.length)).toEqual([1000, 1]);
    expect(fake.getMessage(list[1000]!)?.labelIds).not.toContain('UNREAD');
  });

  it('reports a deleted message of a small set as gone and still applies the rest', async () => {
    const { fake, adapter, ids, targets, track } = setup();
    const [a, b, c] = ids(3) as [string, string, string];
    fake.deleteMessage(b);
    const sent = track();
    const [result] = await adapter.applyChanges([
      op({ kind: 'add_labels', targets: targets([a, b, c]), labelProviderIds: ['STARRED'] }),
    ]);
    expect(result?.items.map((item) => item.status)).toEqual(['ok', 'gone', 'ok']);
    expect(sent().some((r) => r.path === 'messages/batchModify')).toBe(false);
    expect(fake.getMessage(c)?.labelIds).toContain('STARRED');
  });

  it('reports a deleted message of a larger set as gone and still applies the rest', async () => {
    const { fake, adapter, ids, targets, track } = setup();
    const list = ids(LARGE);
    const [a, b] = list as [string, string];
    const c = list.at(-1)!;
    fake.deleteMessage(b);
    const sent = track();
    const [result] = await adapter.applyChanges([
      op({ kind: 'add_labels', targets: targets(list), labelProviderIds: ['STARRED'] }),
    ]);
    expect(result?.items.map((item) => item.status)).toEqual(
      list.map((id) => (id === b ? 'gone' : 'ok')),
    );
    // batchModify refused the set (atomic 404); per-message modify through the HTTP batch, in
    // chunks of at most the gate's 10 write slots.
    expect(outer(sent()).map((r) => r.path)).toEqual([
      'messages/batchModify',
      '/batch/gmail/v1',
      '/batch/gmail/v1',
    ]);
    expect(result?.items[0]).toMatchObject({
      status: 'ok',
      state: { providerMessageId: a, flags: { starred: true }, placementsComplete: true },
    });
    expect(fake.getMessage(c)?.labelIds).toContain('STARRED');
  });

  it('reports a label deleted at the provider as a missing target', async () => {
    for (const count of [2, LARGE]) {
      const { fake, adapter, ids, targets } = setup();
      const list = ids(count);
      const [result] = await adapter.applyChanges([
        op({ kind: 'add_labels', targets: targets(list), labelProviderIds: ['Label_404'] }),
      ]);
      expect(result?.items.every((item) => item.status === 'error')).toBe(true);
      expect(result?.items[0]).toMatchObject({ error: { code: 'missing_target' } });
      expect(fake.getMessage(list[0]!)?.labelIds).toEqual(['INBOX', 'UNREAD']);
    }
  });

  it('trashes and untrashes a small set with one request per message', async () => {
    const { fake, adapter, ids, targets, track } = setup();
    const list = ids(2);
    const sent = track();
    const [trashed] = await adapter.applyChanges([op({ kind: 'trash', targets: targets(list) })]);
    expect(sent().map((r) => [r.path, r.batched])).toEqual(
      list.map((id) => [`messages/${id}/trash`, false]),
    );
    expect(trashed?.items[0]).toMatchObject({
      status: 'ok',
      state: { placements: [{ folderProviderId: 'TRASH' }] },
    });
    await adapter.applyChanges([op({ kind: 'untrash', targets: targets(list) })]);
    expect(fake.getMessage(list[1]!)?.labelIds).toEqual(['UNREAD']);
  });

  it('trashes and untrashes a larger set per message through the HTTP batch, with state', async () => {
    const { fake, adapter, ids, targets, track } = setup();
    const list = ids(LARGE);
    const cursor = await adapter.getStartCursor();
    const sent = track();
    const [trashed] = await adapter.applyChanges([op({ kind: 'trash', targets: targets(list) })]);
    // Chunks of at most the gate's 10 write slots, one after the other.
    expect(outer(sent())).toHaveLength(2);
    expect(
      writes(sent())
        .filter((r) => r.batched)
        .map((r) => r.path),
    ).toEqual(list.map((id) => `messages/${id}/trash`));
    for (const item of trashed?.items ?? []) {
      expect(item).toMatchObject({ status: 'ok', state: { placementsComplete: true } });
      const folders = item.status === 'ok' ? item.state?.placements : [];
      expect(folders?.map((p) => p.folderProviderId)).toEqual(['TRASH']);
    }
    // History: TRASH added and INBOX removed, as a label change rather than a deletion.
    const result = await adapter.sync(cursor);
    const changes = result.status === 'ok' ? result.changes : [];
    expect(changes.some((change) => change.type === 'delete')).toBe(false);
    expect(changes).toContainEqual(
      expect.objectContaining({
        providerMessageId: list[0],
        placements: [{ folderProviderId: 'TRASH' }],
      }),
    );

    await adapter.applyChanges([op({ kind: 'untrash', targets: targets(list) })]);
    // Untrash only removes TRASH: the inbox comes back with an explicit add_labels.
    expect(fake.getMessage(list[0]!)?.labelIds).toEqual(['UNREAD']);
  });

  it('returns per-message failures and completes on a retry of the same op', async () => {
    for (const count of [3, LARGE]) {
      const { fake, adapter, ids, targets, sleeps } = setup();
      const list = ids(count);
      const b = list[1]!;
      fake.injectFault({
        status: 500,
        times: 5,
        match: (request) => request.path === `messages/${b}/trash`,
      });
      const write = op({ kind: 'trash', targets: targets(list) });
      const [first] = await adapter.applyChanges([write]);
      expect(first?.items.map((item) => item.status)).toEqual(
        list.map((id) => (id === b ? 'error' : 'ok')),
      );
      expect(first?.items[1]).toMatchObject({ error: { code: 'provider' } });
      // The failing request alone was retried with backoff.
      expect(sleeps.length).toBe(4);
      expect(fake.getMessage(b)?.labelIds).toContain('INBOX');

      const [second] = await adapter.applyChanges([write]);
      expect(second?.items.every((item) => item.status === 'ok')).toBe(true);
      expect(fake.getMessage(b)?.labelIds).toContain('TRASH');
    }
  });

  it('surfaces a rate-limited part at once with its refusal (the caller paces writes)', async () => {
    const { fake, adapter, ids, targets, sleeps } = setup();
    const list = ids(LARGE);
    fake.injectFault({
      status: 429,
      retryAfterSeconds: 3,
      match: (request) => request.batched && request.path === `messages/${list[1]}/untrash`,
    });
    const [result] = await adapter.applyChanges([op({ kind: 'untrash', targets: targets(list) })]);
    expect(result?.items.filter((item) => item.status === 'error')).toHaveLength(1);
    expect(result?.items[1]).toMatchObject({
      error: {
        code: 'rate_limited',
        retryAfterMs: 3000,
        refusal: {
          status: 429,
          reason: 'rateLimitExceeded',
          apiStatus: 'RESOURCE_EXHAUSTED',
          retryAfterMs: 3000,
          throttle: 'rate',
        },
      },
    });
    expect(sleeps).toEqual([]);
  });

  it('stops a small set at its first throttled request; the rest report the same refusal', async () => {
    const { fake, adapter, ids, targets, sleeps, track } = setup();
    const list = ids(4);
    fake.injectFault({ status: 429, match: `messages/${list[0]}/modify` });
    const sent = track();
    const [result] = await adapter.applyChanges([
      op({ kind: 'set_flags', targets: targets(list), unread: false }),
    ]);
    // Two in flight: the first was throttled, the second landed, the others were not sent.
    expect(result?.items.map((item) => item.status)).toEqual(['error', 'ok', 'error', 'error']);
    expect(sent().map((r) => r.path)).toEqual(
      list.slice(0, 2).map((id) => `messages/${id}/modify`),
    );
    expect(result?.items[0]).toMatchObject({
      error: { code: 'rate_limited', retryAfterMs: null, refusal: { throttle: 'rate' } },
    });
    expect(result?.items[0]).not.toHaveProperty('notSent');
    // Never sent: retried with the op, marked as such, with no provider refusal of their own.
    for (const index of [2, 3]) {
      expect(result?.items[index]).toMatchObject({
        status: 'error',
        notSent: true,
        error: { code: 'rate_limited', refusal: undefined },
      });
    }
    expect(sleeps).toEqual([]);
  });

  it('stops sending a small set when a request fails the whole call', async () => {
    const { fake, adapter, ids, targets, track } = setup();
    const list = ids(6);
    // The first request's token is refused twice (after one refresh): auth_expired for the op.
    fake.injectFault({ status: 401, times: 2, match: `messages/${list[0]}/modify` });
    const sent = track();
    await expect(
      adapter.applyChanges([op({ kind: 'set_flags', targets: targets(list), unread: false })]),
    ).rejects.toMatchObject({ code: 'auth_expired' });
    // The other worker stopped too: at most the requests already in flight went out.
    expect(sent().filter((r) => r.path.endsWith('/modify')).length).toBeLessThanOrEqual(4);
    expect(fake.getMessage(list[5]!)?.labelIds).toContain('UNREAD');
  });

  it('tells a concurrent-request refusal from a rate refusal', async () => {
    const { fake, adapter, ids, targets } = setup();
    const [id] = ids(1) as [string];
    // Gmail's concurrency refusal is a 429 rateLimitExceeded told apart by its message only.
    fake.injectFault({ status: 429, match: `messages/${id}/modify` });
    const [rate] = await adapter.applyChanges([
      op({ kind: 'set_flags', targets: targets([id]), starred: true }),
    ]);
    expect(rate?.items[0]).toMatchObject({ error: { refusal: { throttle: 'rate' } } });
    const busy = new GmailFake({ address, concurrentRequests: 0 });
    const busyAdapter = createGmailAdapter(
      {
        credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve(FAKE_ACCESS_TOKEN) },
        fetch: busy.fetch,
      },
      { scopes: GMAIL_SCOPES.modify, sleep: () => Promise.resolve(), gate: false },
    );
    const [concurrent] = await busyAdapter.applyChanges([
      op({ kind: 'set_flags', targets: targets([id]), starred: true }),
    ]);
    expect(concurrent?.items[0]).toMatchObject({
      status: 'error',
      error: {
        code: 'rate_limited',
        refusal: { status: 429, reason: 'rateLimitExceeded', throttle: 'concurrency' },
      },
    });
    // No message text is kept.
    const error = concurrent?.items[0]?.status === 'error' ? concurrent.items[0].error : null;
    expect(JSON.stringify(error?.refusal)).not.toMatch(/concurrent requests/i);
    expect(busy.throttledConcurrent).toBe(1);
  });

  it('throws auth_expired when a request or a part is unauthorized', async () => {
    for (const count of [1, LARGE]) {
      const { fake, adapter, ids, targets } = setup();
      const list = ids(count);
      fake.injectFault({ status: 401, times: 2, match: '/trash' });
      await expect(
        adapter.applyChanges([op({ kind: 'trash', targets: targets(list) })]),
      ).rejects.toMatchObject({ code: 'auth_expired' });
    }
  });

  it('applies ops in order, including two on one message', async () => {
    const { fake, adapter, ids, targets } = setup();
    const [id] = ids(1) as [string];
    const results = await adapter.applyChanges([
      op({ kind: 'set_flags', targets: targets([id]), starred: true }),
      op({ kind: 'set_flags', targets: targets([id]), starred: false }),
      op({ kind: 'remove_labels', targets: targets([id, id]), labelProviderIds: ['INBOX'] }),
    ]);
    expect(results.map((r) => r.opId)).toHaveLength(3);
    expect(results[2]?.items).toHaveLength(2);
    expect(fake.getMessage(id)?.labelIds).toEqual(['UNREAD']);
  });

  it('reads write state in one HTTP batch and omits gone messages', async () => {
    const { fake, adapter, ids, targets, track } = setup();
    const [a, b] = ids(2) as [string, string];
    fake.modifyMessage(a, { add: ['STARRED', 'IMPORTANT'] });
    fake.deleteMessage(b);
    const sent = track();
    const states = await adapter.getWriteState(targets([a, b]));
    expect(outer(sent())).toHaveLength(1);
    expect(states).toEqual([
      {
        providerMessageId: a,
        flags: { unread: true, starred: true },
        placements: [
          { folderProviderId: 'INBOX' },
          { folderProviderId: 'STARRED' },
          { folderProviderId: 'IMPORTANT' },
        ],
        placementsComplete: true,
      },
    ]);
  });

  it('reports what it read when some parts fail, never taking them for gone', async () => {
    const { fake, adapter, ids, targets } = setup();
    const [a, b, c] = ids(3) as [string, string, string];
    fake.deleteMessage(c);
    fake.injectFault({ status: 429, match: (r) => r.batched && r.path === `messages/${b}` });
    const error = await adapter.getWriteState(targets([a, b, c])).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WriteStateIncomplete);
    expect(error).toMatchObject({ code: 'rate_limited', failed: [b] });
    expect((error as WriteStateIncomplete).states.map((s) => s.providerMessageId)).toEqual([a]);
  });

  it('a batch whose long Retry-After came with a 5xx fails as provider, not as a throttle', async () => {
    const { fake, adapter, ids, targets } = setup();
    const list = ids(LARGE);
    fake.injectFault({
      status: 503,
      retryAfterSeconds: 3600,
      match: (r) => r.batched && r.path === `messages/${list[0]}/trash`,
    });
    await expect(
      adapter.applyChanges([op({ kind: 'trash', targets: targets(list) })]),
    ).rejects.toMatchObject({
      code: 'provider',
      refusal: { status: 503, retryAfterMs: 3_600_000 },
    });
  });

  it('abandons a stalled request after the timeout and retries it', async () => {
    const fake = new GmailFake({ address });
    const id = fake.insertMessage(message(1));
    let stalls = 1;
    const fetch: typeof globalThis.fetch = (input, init) => {
      if (stalls > 0) {
        stalls -= 1;
        // Never answers; only the request's signal ends it.
        return new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error));
        });
      }
      return fake.fetch(input, init);
    };
    const adapter = createGmailAdapter(
      {
        credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve(FAKE_ACCESS_TOKEN) },
        fetch,
      },
      { scopes: GMAIL_SCOPES.modify, requestTimeoutMs: 50, sleep: () => Promise.resolve() },
    );
    const [result] = await adapter.applyChanges([
      op({ kind: 'set_flags', targets: [{ providerMessageId: id }], starred: true }),
    ]);
    expect(result?.items[0]?.status).toBe('ok');
    expect(fake.getMessage(id)?.labelIds).toContain('STARRED');
  });
});

describe('gmail writes under a concurrent-request limit', () => {
  /** Gmail allowing 6 requests in flight, each taking 20 ms (batch parts run in parallel). */
  function busy() {
    const fake = new GmailFake({ address, concurrentRequests: 6, latency: () => 20 });
    const adapter = createGmailAdapter(
      {
        credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve(FAKE_ACCESS_TOKEN) },
        fetch: fake.fetch,
      },
      { scopes: GMAIL_SCOPES.modify, retry: { baseDelayMs: 20 } },
    );
    const list = Array.from({ length: 30 }, (_, i) => fake.insertMessage(message(i + 1)));
    return { fake, adapter, list };
  }

  it('reads the write state of 30 messages: chunked, refused parts retried', async () => {
    const { fake, adapter, list } = busy();
    const states = await adapter.getWriteState(
      list.map((providerMessageId) => ({ providerMessageId })),
    );
    expect(states.map((s) => s.providerMessageId).sort()).toEqual([...list].sort());
    // The first chunk (10 parts) met the limit; later chunks shrank to what Gmail accepted.
    expect(fake.throttledConcurrent).toBeGreaterThan(0);
    expect(fake.throttledConcurrent).toBeLessThanOrEqual(4);
  });

  it('trashes 30 messages in one call, every one landing', async () => {
    const { fake, adapter, list } = busy();
    const [result] = await adapter.applyChanges([
      op({ kind: 'trash', targets: list.map((providerMessageId) => ({ providerMessageId })) }),
    ]);
    expect(result?.items.every((item) => item.status === 'ok')).toBe(true);
    for (const id of list) expect(fake.getMessage(id)?.labelIds).toContain('TRASH');
    expect(fake.throttledConcurrent).toBeLessThanOrEqual(4);
  });
});
