// SPDX-License-Identifier: AGPL-3.0-only

import {
  DEMO_COMMANDS,
  DEMO_NOTE_ENTITY,
  type Change,
  type DemoNote,
  type Transport,
  type TransportResponse,
} from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiClient } from '../api.ts';
import {
  createDemoNotesCollection,
  demoNoteScope,
  type DemoNotesCollection,
} from '../demo-notes.ts';
import { FakeServer } from '../testing/fake-server.ts';

const collections: DemoNotesCollection[] = [];

function setup(
  server = new FakeServer(),
  overrides: Parameters<typeof createDemoNotesCollection>[2] = {},
  transport: Transport = server.transport(),
) {
  const api = createApiClient(transport);
  const collection = createDemoNotesCollection(api, [demoNoteScope(server.organizationId)], {
    pollIntervalMs: 0,
    retryBaseMs: 10,
    retryMaxMs: 20,
    confirmTimeoutMs: 1000,
    ...overrides,
  });
  collections.push(collection);
  return { server, api, collection };
}

const texts = (collection: DemoNotesCollection) => collection.toArray.map((n) => n.text).sort();

afterEach(async () => {
  for (const c of collections.splice(0)) await c.cleanup();
});

/** Wrap a transport and rewrite responses. */
function tamper(
  inner: Transport,
  rewrite: (path: string, response: TransportResponse) => TransportResponse,
): Transport {
  return {
    ...inner,
    request: async (request) => rewrite(request.path, await inner.request(request)),
    subscribe: (fn) => inner.subscribe(fn),
    blobUrl: (p) => inner.blobUrl(p),
  };
}

describe('synced collection: bootstrap', () => {
  it('loads every snapshot page, then follows the feed from the watermark', async () => {
    const server = new FakeServer();
    for (let i = 0; i < 5; i++) server.seedNote(`note ${i}`);
    const { collection } = setup(server, { pageSize: 2 });

    await collection.preload();
    await collection.utils.pull();
    expect(texts(collection)).toEqual(['note 0', 'note 1', 'note 2', 'note 3', 'note 4']);
    const snapshotCalls = server.requests.filter((r) => r.path.startsWith('/v1/snapshot'));
    expect(snapshotCalls).toHaveLength(3);
    const firstFeed = server.requests.find((r) => r.path.startsWith('/v1/changes'));
    expect(firstFeed?.path).toContain(`cursor=${server.seq}`);
    expect(collection.utils.status.get()).toMatchObject({ state: 'live', ready: true });
  });

  it('starts the feed from the lowest watermark across scopes', async () => {
    const server = new FakeServer();
    server.seedNote('a');
    let call = 0;
    const transport = tamper(server.transport(), (path, response) => {
      if (!path.startsWith('/v1/snapshot')) return response;
      call++;
      // Second scope page reports an older watermark.
      return {
        ...response,
        body: { ...(response.body as object), watermark: call === 1 ? '9' : '0' },
      };
    });
    const api = createApiClient(transport);
    const collection = createDemoNotesCollection(
      api,
      [demoNoteScope(server.organizationId), demoNoteScope(server.organizationId)],
      { pollIntervalMs: 0 },
    );
    collections.push(collection);
    await collection.preload();
    await collection.utils.pull();
    const firstFeed = server.requests.find((r) => r.path.startsWith('/v1/changes'));
    expect(firstFeed?.path).toContain('cursor=0');
    expect(texts(collection)).toEqual(['a']);
    expect(collection.utils.stats().skippedStale).toBe(1);
  });

  it('skips scopes whose entity list leaves the entity out', async () => {
    const server = new FakeServer();
    server.seedNote('mine');
    const api = createApiClient(server.transport());
    const collection = createDemoNotesCollection(
      api,
      [
        { ...demoNoteScope(server.organizationId), entities: [DEMO_NOTE_ENTITY] },
        // Served only for other entities: asking for notes would be refused.
        { type: 'mailbox', id: 'mbx_elsewhere', entities: ['thread'] },
      ],
      { pollIntervalMs: 0 },
    );
    collections.push(collection);
    await collection.preload();
    expect(texts(collection)).toEqual(['mine']);
    const snapshots = server.requests.filter((r) => r.path.startsWith('/v1/snapshot'));
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.path).toContain('scopeType=organization');
  });

  it('keeps retrying calmly while the server is unreachable', async () => {
    const server = new FakeServer();
    server.seedNote('hello');
    server.setOffline(true);
    const { collection } = setup(server);
    void collection.preload();
    await vi.waitFor(() => expect(collection.utils.status.get().state).toBe('offline'));
    expect(collection.utils.status.get().ready).toBe(false);
    server.setOffline(false);
    await vi.waitFor(() =>
      expect(collection.utils.status.get()).toMatchObject({ state: 'live', ready: true }),
    );
    expect(texts(collection)).toEqual(['hello']);
  });
});

describe('synced collection: feed', () => {
  it('applies remote creates, updates and deletes after a changes event', async () => {
    const { server, collection } = setup();
    const remote: Change[] = [];
    const { collection: watched } = setup(server, { onRemoteChange: (c) => remote.push(c) });
    await Promise.all([collection.preload(), watched.preload()]);

    const id = newId('dmn');
    await server.externalCommand(DEMO_COMMANDS.create, { id, text: 'from elsewhere' });
    await vi.waitFor(() => expect(collection.get(id)?.text).toBe('from elsewhere'));

    await server.externalCommand(DEMO_COMMANDS.update, { id, text: 'edited elsewhere' });
    await vi.waitFor(() => expect(collection.get(id)?.text).toBe('edited elsewhere'));
    expect(collection.get(id)?.revision).toBe(2);

    await server.externalCommand(DEMO_COMMANDS.delete, { id });
    await vi.waitFor(() => expect(collection.has(id)).toBe(false));
    await vi.waitFor(() => expect(remote.map((c) => c.op)).toEqual(['upsert', 'upsert', 'delete']));
  });

  it('ignores upserts whose revision is not newer, and does not resurrect deleted rows', async () => {
    const server = new FakeServer();
    const note = server.seedNote('current');
    let replay: Change[] = [];
    const transport = tamper(server.transport(), (path, response) => {
      if (!path.startsWith('/v1/changes') || replay.length === 0) return response;
      const body = response.body as { changes: Change[] };
      const injected = replay;
      replay = [];
      return { ...response, body: { ...body, changes: [...injected, ...body.changes] } };
    });
    const { collection } = setup(server, {}, transport);
    await collection.preload();

    const stale: Change = {
      seq: '1',
      scopeType: 'organization',
      scopeId: server.organizationId,
      entity: DEMO_NOTE_ENTITY,
      entityId: note.id,
      op: 'upsert',
      revision: 1,
      actor: 'user:old',
      data: { ...note, text: 'stale' },
    };
    replay = [stale];
    await collection.utils.pull();
    expect(collection.get(note.id)?.text).toBe('current');

    await server.externalCommand(DEMO_COMMANDS.delete, { id: note.id });
    await vi.waitFor(() => expect(collection.has(note.id)).toBe(false));
    replay = [{ ...stale, revision: 1, seq: '2' }];
    await collection.utils.pull();
    expect(collection.has(note.id)).toBe(false);
    expect(collection.utils.stats().skippedStale).toBe(2);
  });

  it('re-snapshots when the cursor has expired', async () => {
    const server = new FakeServer({ autoEmit: false });
    server.seedNote('one');
    const { collection } = setup(server);
    await collection.preload();
    await collection.utils.pull();
    expect(collection.utils.stats().snapshots).toBe(1);

    const id = newId('dmn');
    await server.externalCommand(DEMO_COMMANDS.create, { id, text: 'two' });
    server.prune();
    server.emit({ type: 'changes', seq: server.seq });

    await vi.waitFor(() => expect(texts(collection)).toEqual(['one', 'two']));
    expect(collection.utils.stats().snapshots).toBe(2);
    expect(collection.utils.status.get().state).toBe('live');
  });

  it('falls back to polling when no events arrive', async () => {
    const server = new FakeServer({ autoEmit: false });
    const { collection } = setup(server, { pollIntervalMs: 20 });
    await collection.preload();
    const id = newId('dmn');
    await server.externalCommand(DEMO_COMMANDS.create, { id, text: 'polled' });
    await vi.waitFor(() => expect(collection.get(id)?.text).toBe('polled'));
  });
});

describe('synced collection: optimistic mutations', () => {
  it('shows inserts immediately and confirms them through the feed', async () => {
    const remote: Change[] = [];
    const { server, collection } = setup(undefined, { onRemoteChange: (c) => remote.push(c) });
    await collection.preload();
    const note: DemoNote = {
      id: newId('dmn'),
      organizationId: server.organizationId,
      text: 'optimistic',
      revision: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const tx = collection.insert(note);
    expect(collection.get(note.id)?.text).toBe('optimistic');
    await tx.when('settled');

    expect(server.notes.map((n) => n.text)).toEqual(['optimistic']);
    expect(collection.get(note.id)?.revision).toBe(1); // confirmed server row replaced the optimistic one
    const command = server.requests.find((r) => r.path === '/v1/commands')?.body as { id: string };
    expect(command.id).toMatch(/^cmd_/);
    expect(collection.utils.isOwnCommand(command.id)).toBe(true);
    expect(collection.utils.stats().echoes).toBeGreaterThanOrEqual(1);
    expect(remote).toEqual([]);
  });

  it('does not report echoes of its own commands as remote changes', async () => {
    const server = new FakeServer();
    const remote: Change[] = [];
    const { collection } = setup(server, { onRemoteChange: (c) => remote.push(c) });
    await collection.preload();
    const note = server.seedNote('seeded');
    await collection.utils.pull();
    expect(remote).toHaveLength(1);

    const tx = collection.update(note.id, (draft) => {
      draft.text = 'mine';
    });
    await tx.when('settled');
    expect(collection.get(note.id)?.text).toBe('mine');
    expect(remote).toHaveLength(1);
  });

  it('rolls back when the server rejects the command', async () => {
    const { server, collection } = setup();
    await collection.preload();
    server.rejectNextCommand('forbidden', 'Not allowed');
    const id = newId('dmn');
    const tx = collection.insert({
      id,
      organizationId: server.organizationId,
      text: 'will fail',
      revision: 0,
      createdAt: '',
      updatedAt: '',
    });
    expect(collection.has(id)).toBe(true);
    await expect(tx.when('settled')).rejects.toMatchObject({
      name: 'ApiClientError',
      code: 'forbidden',
    });
    expect(collection.has(id)).toBe(false);
  });

  it('deletes optimistically and confirms', async () => {
    const server = new FakeServer();
    const note = server.seedNote('bye');
    const { collection } = setup(server);
    await collection.preload();
    const tx = collection.delete(note.id);
    expect(collection.has(note.id)).toBe(false);
    await tx.when('settled');
    expect(server.notes).toEqual([]);
    expect(collection.has(note.id)).toBe(false);
  });
});

describe('synced collection: robustness', () => {
  const changesReads = (server: FakeServer) =>
    server.requests.filter((r) => r.path.startsWith('/v1/changes')).length;

  it('drops a revoked scope and re-snapshots without it', async () => {
    const server = new FakeServer();
    server.seedNote('secret');
    const remote: Change[] = [];
    const { collection } = setup(server, { onRemoteChange: (c) => remote.push(c) });
    await collection.preload();
    await collection.utils.pull();
    expect(texts(collection)).toEqual(['secret']);
    const reads = changesReads(server);

    server.revoke({ type: 'organization', id: server.organizationId });
    await vi.waitFor(() => expect(collection.utils.stats().snapshots).toBe(2));
    expect(texts(collection)).toEqual([]);
    expect(collection.utils.status.get().state).toBe('live');
    // With no scopes left the feed is not walked (and never from the start).
    expect(changesReads(server)).toBe(reads);
  });

  it('is ready with no rows for an empty scope list and does not read the feed', async () => {
    const server = new FakeServer();
    server.seedNote('not mine');
    const api = createApiClient(server.transport());
    const collection = createDemoNotesCollection(api, [], { pollIntervalMs: 0 });
    collections.push(collection);
    await collection.preload();
    await collection.utils.pull();
    expect(collection.toArray).toEqual([]);
    expect(changesReads(server)).toBe(0);
  });

  it('applies a delete whose revision equals the known revision', async () => {
    const server = new FakeServer();
    const note = server.seedNote('gone soon');
    let inject: Change[] = [];
    const transport = tamper(server.transport(), (path, response) => {
      if (!path.startsWith('/v1/changes') || inject.length === 0) return response;
      const body = response.body as { changes: Change[] };
      const extra = inject;
      inject = [];
      return { ...response, body: { ...body, changes: [...body.changes, ...extra] } };
    });
    const { collection } = setup(server, {}, transport);
    await collection.preload();
    inject = [
      {
        seq: '99',
        scopeType: 'organization',
        scopeId: server.organizationId,
        entity: DEMO_NOTE_ENTITY,
        entityId: note.id,
        op: 'delete',
        revision: note.revision,
        actor: 'user:other',
      },
    ];
    await collection.utils.pull();
    expect(collection.has(note.id)).toBe(false);
  });

  it('confirms commands that carry no seq by pulling the feed', async () => {
    const server = new FakeServer({ omitCommandSeq: true, autoEmit: false });
    const { collection } = setup(server);
    await collection.preload();
    const id = newId('dmn');
    const tx = collection.insert({
      id,
      organizationId: server.organizationId,
      text: 'no seq',
      revision: 0,
      createdAt: '',
      updatedAt: '',
    });
    await tx.when('settled');
    expect(collection.get(id)?.revision).toBe(1);
  });

  it('settles after the confirm timeout when the feed never shows the change', async () => {
    const server = new FakeServer({ autoEmit: false });
    // The feed hides every change, so the command's seq is never observed.
    const transport = tamper(server.transport(), (path, response) =>
      path.startsWith('/v1/changes')
        ? { ...response, body: { changes: [], cursor: '0', hasMore: false } }
        : response,
    );
    const { collection } = setup(server, { confirmTimeoutMs: 60 }, transport);
    await collection.preload();
    const started = Date.now();
    const tx = collection.insert({
      id: newId('dmn'),
      organizationId: server.organizationId,
      text: 'unconfirmed',
      revision: 0,
      createdAt: '',
      updatedAt: '',
    });
    await tx.when('settled');
    expect(Date.now() - started).toBeGreaterThanOrEqual(55);
    expect(server.notes).toHaveLength(1);
  });

  it('retries a command after a network failure with the same command id', async () => {
    const server = new FakeServer();
    const inner = server.transport();
    let failNext = true;
    const transport: Transport = {
      ...inner,
      request: (request) => {
        if (request.path === '/v1/commands' && failNext) {
          failNext = false;
          return Promise.reject(new Error('connection reset'));
        }
        return inner.request(request);
      },
    };
    const sent: string[] = [];
    const spy: Transport = {
      ...transport,
      request: (request) => {
        if (request.path === '/v1/commands') sent.push((request.body as { id: string }).id);
        return transport.request(request);
      },
    };
    const { collection } = setup(server, {}, spy);
    await collection.preload();
    const tx = collection.insert({
      id: newId('dmn'),
      organizationId: server.organizationId,
      text: 'retried',
      revision: 0,
      createdAt: '',
      updatedAt: '',
    });
    await tx.when('settled');
    expect(sent).toHaveLength(2);
    expect(sent[0]).toBe(sent[1]);
    expect(server.notes.map((n) => n.text)).toEqual(['retried']);
  });

  it('coalesces concurrent pulls into at most one follow-up cycle', async () => {
    const { server, collection } = setup();
    await collection.preload();
    await collection.utils.pull();
    const before = collection.utils.stats().feedReads;
    await Promise.all([1, 2, 3, 4, 5].map(() => collection.utils.pull()));
    expect(collection.utils.stats().feedReads - before).toBeLessThanOrEqual(2);
    expect(changesReads(server)).toBeGreaterThan(0);
  });

  it('does not let events bypass the retry backoff', async () => {
    const server = new FakeServer({ autoEmit: false });
    const { collection } = setup(server, { retryBaseMs: 10_000, retryMaxMs: 10_000 });
    await collection.preload();
    await collection.utils.pull();
    server.setOffline(true);
    server.emit({ type: 'changes', seq: '50' });
    await vi.waitFor(() => expect(collection.utils.status.get().state).toBe('offline'));
    const requests = server.requests.length;
    for (let i = 0; i < 5; i++) server.emit({ type: 'changes', seq: String(60 + i) });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(server.requests.length).toBe(requests);

    // An explicit pull still forces a cycle.
    server.setOffline(false);
    await collection.utils.pull();
    expect(collection.utils.status.get().state).toBe('live');
  });

  it('abandons a hung cycle after the watchdog and recovers', async () => {
    const server = new FakeServer({ autoEmit: false });
    const inner = server.transport();
    let hang = false;
    const transport: Transport = {
      ...inner,
      request: (request) =>
        hang && request.path.startsWith('/v1/changes')
          ? new Promise(() => {})
          : inner.request(request),
    };
    const { collection } = setup(server, { cycleTimeoutMs: 50, retryBaseMs: 20 }, transport);
    await collection.preload();
    await collection.utils.pull();
    hang = true;
    void collection.utils.pull();
    await vi.waitFor(() => expect(collection.utils.status.get().state).toBe('offline'));
    expect(String(collection.utils.status.get().lastError)).toMatch(/exceeded 50 ms/);
    hang = false;
    server.seedNote('after recovery');
    await vi.waitFor(() => expect(texts(collection)).toEqual(['after recovery']));
    expect(collection.utils.status.get().state).toBe('live');
  });
});

describe('synced collection: scopes granted', () => {
  it('re-snapshots when a scope of a followed type is granted, and only then', async () => {
    // A grant writes nothing to the collection's feed: only the event says to look again.
    const server = new FakeServer({ autoEmit: false });
    server.seedNote('granted to me');
    const scope = demoNoteScope(server.organizationId);
    let granted = false;
    const api = createApiClient(server.transport());
    const collection = createDemoNotesCollection(
      api,
      () => Promise.resolve(granted ? [scope] : []),
      {
        pollIntervalMs: 0,
        retryBaseMs: 10,
        retryMaxMs: 20,
        resyncOnUnknownScope: 'organization',
      },
    );
    collections.push(collection);
    await collection.preload();
    expect(texts(collection)).toEqual([]);

    granted = true;
    server.emit({ type: 'scopes_granted', scopes: [scope] });
    await vi.waitFor(() => expect(texts(collection)).toEqual(['granted to me']));
    const snapshots = collection.utils.stats().snapshots;

    // A scope it follows already, or of a type it doesn't follow, changes nothing.
    server.emit({ type: 'scopes_granted', scopes: [scope] });
    server.emit({ type: 'scopes_granted', scopes: [{ type: 'thread', id: 'thr_1' }] });
    await collection.utils.pull();
    expect(collection.utils.stats().snapshots).toBe(snapshots);
  });
});

describe('synced collection: first scope gained', () => {
  // No scopes means no feed to follow, so the feed can't say a scope appeared (a first
  // mailbox linked on this device or another): the scope function is asked again instead.
  function emptyAtFirst(server: FakeServer, overrides: { newScopeProbeMs?: number } = {}) {
    const scope = demoNoteScope(server.organizationId);
    const state = { linked: false, reads: 0 };
    const api = createApiClient(server.transport());
    const collection = createDemoNotesCollection(
      api,
      () => {
        state.reads++;
        return Promise.resolve(state.linked ? [scope] : []);
      },
      {
        pollIntervalMs: 0,
        retryBaseMs: 10,
        retryMaxMs: 20,
        resyncOnUnknownScope: 'organization',
        newScopeProbeMs: 0,
        ...overrides,
      },
    );
    collections.push(collection);
    return { collection, state };
  }

  it('picks up a scope gained while it had none, on the next change event', async () => {
    const server = new FakeServer();
    const { collection, state } = emptyAtFirst(server);
    await collection.preload();
    expect(texts(collection)).toEqual([]);

    // Linked: the scope now exists and its first rows are written (a change event follows).
    state.linked = true;
    server.seedNote('first mailbox');
    server.emit({ type: 'changes', seq: server.seq });
    await vi.waitFor(() => expect(texts(collection)).toEqual(['first mailbox']));

    // Followed from here on through the feed.
    server.seedNote('new mail');
    server.emit({ type: 'changes', seq: server.seq });
    await vi.waitFor(() => expect(texts(collection)).toEqual(['first mailbox', 'new mail']));
  });

  it('asks again on an explicit pull, and leaves an empty collection as it was', async () => {
    const server = new FakeServer({ autoEmit: false });
    const { collection, state } = emptyAtFirst(server);
    await collection.preload();
    const snapshots = collection.utils.stats().snapshots;
    const reads = state.reads;

    await collection.utils.pull();
    expect(state.reads).toBe(reads + 1);
    // Still nothing: no re-snapshot, and the status stays live and ready.
    expect(collection.utils.stats().snapshots).toBe(snapshots);
    expect(collection.utils.status.get()).toMatchObject({ state: 'live', ready: true });

    server.seedNote('linked elsewhere');
    state.linked = true;
    await collection.utils.pull();
    expect(texts(collection)).toEqual(['linked elsewhere']);
  });

  it('asks at most once per newScopeProbeMs, deferring a request made sooner', async () => {
    const server = new FakeServer({ autoEmit: false });
    const { collection, state } = emptyAtFirst(server, { newScopeProbeMs: 1000 });
    await collection.preload();
    const reads = state.reads;

    server.seedNote('linked');
    state.linked = true;
    server.emit({ type: 'changes', seq: server.seq });
    server.emit({ type: 'changes', seq: server.seq });
    await collection.utils.pull();
    // Too soon after the first snapshot read the scopes: deferred, not dropped.
    expect(state.reads).toBe(reads);
    await vi.waitFor(() => expect(texts(collection)).toEqual(['linked']), { timeout: 3000 });
    expect(state.reads).toBe(reads + 1); // one read, which the snapshot then uses
  });

  it('retries a failed snapshot of a gained scope as a snapshot, staying offline until it lands', async () => {
    const server = new FakeServer({ autoEmit: false });
    const { collection, state } = emptyAtFirst(server, { newScopeProbeMs: 150 });
    await collection.preload();
    await new Promise((resolve) => setTimeout(resolve, 200));

    server.seedNote('linked');
    state.linked = true;
    server.setOffline(true);
    await collection.utils.pull();
    await vi.waitFor(() => expect(collection.utils.status.get().state).toBe('offline'));
    // The retries (10-20 ms apart) are snapshots that fail: never "live" with no rows.
    const seen = new Set<string>();
    for (let i = 0; i < 30; i++) {
      seen.add(collection.utils.status.get().state);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(seen.has('live')).toBe(false);

    server.setOffline(false);
    await vi.waitFor(() => expect(texts(collection)).toEqual(['linked']));
    expect(collection.utils.status.get().state).toBe('live');
  });

  it('does not ask again for a fixed scope list', async () => {
    const server = new FakeServer();
    const api = createApiClient(server.transport());
    const collection = createDemoNotesCollection(api, [], {
      pollIntervalMs: 0,
      resyncOnUnknownScope: 'organization',
      newScopeProbeMs: 0,
    });
    collections.push(collection);
    await collection.preload();
    server.seedNote('not followed');
    await collection.utils.pull();
    expect(collection.toArray).toEqual([]);
    expect(collection.utils.stats().snapshots).toBe(1);
  });
});
