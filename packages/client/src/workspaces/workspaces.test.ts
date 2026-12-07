// SPDX-License-Identifier: AGPL-3.0-only

import {
  WORKSPACE_HEADER,
  type ServerEvent,
  type Transport,
  type TransportRequest,
  type WorkspaceSummary,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiClient } from '../api.ts';
import { createNotificationsCollection, type NotificationsCollection } from '../settings.ts';
import { FakeServer } from '../testing/fake-server.ts';
import type { ConnectionState } from '../connection.ts';
import { createMergedFeed, invalidateOnWorkspaceChange } from './merged-feed.ts';
import { eventForWorkspace, withWorkspaceParam, workspaceApi } from './workspace-api.ts';
import { createWorkspaceSet, type WorkspaceSet } from './workspace-set.ts';

/**
 * One shared transport in front of a server per workspace: requests go to the workspace their
 * header names (the home without one), and every server's events arrive on one stream, stamped
 * with that server's workspace, as `GET /v1/events` sends them.
 */
function multiplex(servers: readonly FakeServer[]) {
  const listeners = new Set<(event: ServerEvent) => void>();
  const requests: TransportRequest[] = [];
  for (const server of servers) {
    server.transport().subscribe((event) => {
      const stamped = { ...event, organizationId: server.organizationId } as ServerEvent;
      for (const listener of listeners) listener(stamped);
    });
  }
  const transport: Transport = {
    request(request) {
      requests.push(request);
      const id = request.headers?.[WORKSPACE_HEADER];
      const server = servers.find((s) => s.organizationId === id) ?? servers[0]!;
      return server.handle(request);
    },
    subscribe(onEvent) {
      listeners.add(onEvent);
      return () => listeners.delete(onEvent);
    },
    blobUrl: (path) => `https://mail.example${path}`,
  };
  const emit = (event: ServerEvent) => {
    for (const listener of listeners) listener(event);
  };
  return { transport, requests, emit };
}

const collections: NotificationsCollection[] = [];
const sets: WorkspaceSet<unknown>[] = [];
afterEach(async () => {
  for (const set of sets.splice(0)) set.dispose();
  for (const c of collections.splice(0)) await c.cleanup();
});

describe('workspaceApi', () => {
  it('names its workspace on every request and on blob URLs', async () => {
    const server = new FakeServer();
    const { transport, requests } = multiplex([server]);
    const scoped = workspaceApi(createApiClient(transport), server.organizationId);

    await scoped.session.get();
    await scoped.commands.send({
      type: 'demo.note.upsert',
      payload: { id: newId('dmn'), text: 'x' },
    });
    expect(requests.map((r) => r.headers?.[WORKSPACE_HEADER])).toEqual([
      server.organizationId,
      server.organizationId,
    ]);
    expect(scoped.transport.blobUrl('/v1/mail/blobs/attachments/att_1')).toBe(
      `https://mail.example/v1/mail/blobs/attachments/att_1?workspace=${server.organizationId}`,
    );
    expect(scoped.transport.blobUrl('/v1/blobs/b_1?download=1#page')).toBe(
      `https://mail.example/v1/blobs/b_1?download=1&workspace=${server.organizationId}#page`,
    );
  });

  it('sends no header without a workspace (single mode)', async () => {
    const server = new FakeServer();
    const { transport, requests } = multiplex([server]);
    const scoped = workspaceApi(createApiClient(transport), null);
    await scoped.session.get();
    expect(requests[0]!.headers?.[WORKSPACE_HEADER]).toBeUndefined();
    expect(scoped.transport.blobUrl('/v1/blobs/b_1')).toBe('https://mail.example/v1/blobs/b_1');
  });

  it('routes events by workspace, unstamped events to the home, chat by user', () => {
    const a = newId('org');
    const b = newId('org');
    const me = newId('usr');
    const changes = (organizationId?: Id<'org'>): ServerEvent => ({
      type: 'changes',
      seq: '5',
      ...(organizationId ? { organizationId } : {}),
    });
    expect(eventForWorkspace(changes(a), a)).toBe(true);
    expect(eventForWorkspace(changes(b), a)).toBe(false);
    expect(eventForWorkspace(changes(), a, { home: true })).toBe(true);
    expect(eventForWorkspace(changes(), b, { home: false })).toBe(false);
    expect(eventForWorkspace(changes(b), null)).toBe(true);

    const chat = (userId: Id<'usr'>): ServerEvent => ({
      type: 'ai_chat',
      organizationId: b,
      userId,
      runId: newId('run'),
      seq: 0,
      chunk: { type: 'start' },
    });
    expect(eventForWorkspace(chat(me), a, { userId: me })).toBe(true);
    expect(eventForWorkspace(chat(newId('usr')), a, { userId: me })).toBe(false);
    expect(eventForWorkspace({ type: 'workspace_added', organizationId: a }, a)).toBe(false);
    // Without a user, chat is routed by workspace: each run reaches one workspace client.
    expect(eventForWorkspace(chat(me), b)).toBe(true);
    expect(eventForWorkspace(chat(me), a)).toBe(false);
  });

  it('adds the workspace to server paths only, once', () => {
    const org = 'org_1';
    expect(withWorkspaceParam('/v1/blobs/b_1', org)).toBe('/v1/blobs/b_1?workspace=org_1');
    expect(withWorkspaceParam('/v1/blobs/b_1?', org)).toBe('/v1/blobs/b_1?workspace=org_1');
    expect(withWorkspaceParam('/v1/blobs/b_1?a=1&', org)).toBe('/v1/blobs/b_1?a=1&workspace=org_1');
    expect(withWorkspaceParam('/v1/blobs/b_1#x', org)).toBe('/v1/blobs/b_1?workspace=org_1#x');
    // Already named (another workspace's blob): left alone.
    expect(withWorkspaceParam('/v1/blobs/b_1?workspace=org_2', org)).toBe(
      '/v1/blobs/b_1?workspace=org_2',
    );
    // Not a server path.
    for (const url of [
      'https://cdn.example/a.png',
      '//cdn.example/a.png',
      'blob:https://app.example/123',
      'data:image/png;base64,AAAA',
    ])
      expect(withWorkspaceParam(url, org)).toBe(url);
    // Through a scoped transport the URL is wrapped once.
    const server = new FakeServer();
    const { transport } = multiplex([server]);
    const scoped = workspaceApi(createApiClient(transport), server.organizationId);
    const once = scoped.transport.blobUrl('/v1/blobs/b_1');
    expect(once.match(/workspace=/g)).toHaveLength(1);
  });

  it('a scopes_revoked in one workspace leaves the other intact', async () => {
    const a = new FakeServer({ organizationName: 'Home' });
    const b = new FakeServer({ organizationName: 'Acme' });
    // One person in both workspaces: the same user scope exists in each.
    (b as { userId: Id<'usr'> }).userId = a.userId;
    a.notify({ kind: 'check_in', count: 1, checkpoint: new Date().toISOString() });
    b.notify({ kind: 'check_in', count: 2, checkpoint: new Date().toISOString() });
    const { transport } = multiplex([a, b]);
    const api = createApiClient(transport);
    const scope = [{ type: 'user' as const, id: a.userId }];
    const open = (organizationId: Id<'org'>, home: boolean) => {
      const collection = createNotificationsCollection(
        workspaceApi(api, organizationId, { home }),
        scope,
        { pollIntervalMs: 0, retryBaseMs: 10, retryMaxMs: 20 },
      );
      collections.push(collection);
      return collection;
    };
    const inA = open(a.organizationId, true);
    const inB = open(b.organizationId, false);
    await Promise.all([inA.preload(), inB.preload()]);
    expect(inA.toArray).toHaveLength(1);
    expect(inB.toArray).toHaveLength(1);

    a.revoke({ type: 'user', id: a.userId });
    await vi.waitFor(() => expect(inA.utils.stats().snapshots).toBe(2));
    expect(inA.toArray).toEqual([]);
    expect(inB.utils.stats().snapshots).toBe(1);
    expect(inB.toArray).toHaveLength(1);
  });
});

function summary(
  organizationId: Id<'org'>,
  name: string,
  options: { home?: boolean; suspended?: boolean } = {},
): WorkspaceSummary {
  return {
    organization: { id: organizationId, name, slug: name.toLowerCase() },
    home: options.home ?? false,
    access: options.suspended
      ? { state: 'suspended', reason: 'blocked', until: null }
      : { state: 'ok', reason: '', until: null },
    role: 'owner',
    memberCount: 1,
  };
}

function setFixture(initial: WorkspaceSummary[] | null) {
  let list = initial;
  const listeners = new Set<(event: ServerEvent) => void>();
  const requests: TransportRequest[] = [];
  const singleOrg = newId('org');
  const transport: Transport = {
    async request(request) {
      requests.push(request);
      await Promise.resolve();
      if (request.path === '/v1/workspaces') {
        if (list === null)
          return { status: 404, headers: {}, body: { code: 'not_found', message: 'No route' } };
        return { status: 200, headers: {}, body: { workspaces: list } };
      }
      if (request.path === '/v1/session')
        return {
          status: 200,
          headers: {},
          body: {
            user: { id: newId('usr'), name: 'P', email: 'p@example.com' },
            organization: { id: singleOrg, name: 'Only', slug: 'only' },
            scopes: [],
          },
        };
      return { status: 404, headers: {}, body: { code: 'not_found', message: 'No route' } };
    },
    subscribe(onEvent) {
      listeners.add(onEvent);
      return () => listeners.delete(onEvent);
    },
    blobUrl: (path) => path,
  };
  const disposed: string[] = [];
  const created: string[] = [];
  const set = createWorkspaceSet({
    api: createApiClient(transport),
    create: ({ organizationId, api }) => {
      created.push(organizationId);
      return { api, unread: 2, rows: [{ id: `row-${organizationId}` }] };
    },
    dispose: (_stores, entry) => disposed.push(entry.organizationId),
  });
  sets.push(set);
  const emit = (event: ServerEvent) => {
    for (const listener of listeners) listener(event);
  };
  return {
    set,
    emit,
    created,
    disposed,
    requests,
    singleOrg,
    setList: (next: WorkspaceSummary[]) => (list = next),
  };
}

describe('workspace set', () => {
  it('opens a store set per usable workspace and exposes the union', async () => {
    const home = newId('org');
    const team = newId('org');
    const locked = newId('org');
    const { set } = setFixture([
      summary(home, 'Me', { home: true }),
      summary(team, 'Acme'),
      summary(locked, 'Old', { suspended: true }),
    ]);
    await set.start();
    expect(set.entries().map((e) => e.organizationId)).toEqual([home, team]);
    expect(set.workspaces()).toHaveLength(3);
    expect(set.home()?.organizationId).toBe(home);
    expect(set.single()).toBe(false);
    expect(set.union((stores) => stores.rows)).toEqual([
      { id: `row-${home}`, organizationId: home },
      { id: `row-${team}`, organizationId: team },
    ]);
    expect(set.sum((stores) => stores.unread)).toBe(4);
    expect(set.get(team)?.api.organizationId).toBe(team);
  });

  it('creates on workspace_added and destroys on workspace_removed', async () => {
    const home = newId('org');
    const team = newId('org');
    const fixture = setFixture([summary(home, 'Me', { home: true })]);
    const { set, emit, created, disposed } = fixture;
    await set.start();
    expect(set.single()).toBe(true);
    const seen = vi.fn();
    set.subscribe(seen);

    fixture.setList([summary(home, 'Me', { home: true }), summary(team, 'Acme')]);
    emit({ type: 'workspace_added', organizationId: team });
    await vi.waitFor(() => expect(set.get(team)).toBeDefined());
    expect(created).toEqual([home, team]);
    expect(seen).toHaveBeenCalled();

    fixture.setList([summary(home, 'Me', { home: true })]);
    emit({ type: 'workspace_removed', organizationId: team });
    expect(set.get(team)).toBeUndefined();
    expect(disposed).toEqual([team]);
    expect(set.entries().map((e) => e.organizationId)).toEqual([home]);
    // The home's stores were never recreated.
    await set.refresh();
    expect(created).toEqual([home, team]);
  });

  it('runs one store with no header on a server without workspaces', async () => {
    const { set, singleOrg } = setFixture(null);
    await set.start();
    expect(set.single()).toBe(true);
    const entry = set.entries()[0]!;
    expect(entry.organizationId).toBe(singleOrg);
    expect(entry.summary).toBeNull();
    expect(entry.api.organizationId).toBeNull();
  });
});

/** A promise and the functions that settle it. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * A set over a controllable `loadWorkspaces`: each call takes the next queued answer, or waits
 * for one; `connection` and `focus` fire the reconnect and focus triggers.
 */
function controlledSet(options: { create?: (id: Id<'org'>) => void } = {}) {
  const listeners = new Set<(event: ServerEvent) => void>();
  const connection = new Set<(state: ConnectionState) => void>();
  const focus = new Set<() => void>();
  const pending: ReturnType<typeof deferred<WorkspaceSummary[]>>[] = [];
  let loads = 0;
  const transport = {
    request: () => Promise.reject(new Error('unused')),
    subscribe(onEvent: (event: ServerEvent) => void) {
      listeners.add(onEvent);
      return () => listeners.delete(onEvent);
    },
    onConnection(listener: (state: ConnectionState) => void) {
      connection.add(listener);
      return () => connection.delete(listener);
    },
    blobUrl: (path: string) => path,
  } satisfies Transport & { onConnection: unknown };
  const created: string[] = [];
  const disposed: string[] = [];
  const set = createWorkspaceSet({
    api: createApiClient(transport),
    create: ({ organizationId }) => {
      options.create?.(organizationId);
      created.push(organizationId);
      return { id: organizationId };
    },
    dispose: (_stores, entry) => disposed.push(entry.organizationId),
    loadWorkspaces: () => {
      loads++;
      const next = deferred<WorkspaceSummary[]>();
      pending.push(next);
      return next.promise.then((workspaces) => ({ workspaces }));
    },
    retry: { baseMs: 5, maxMs: 10, attempts: 2 },
    onFocus: (listener) => {
      focus.add(listener);
      return () => focus.delete(listener);
    },
  });
  sets.push(set);
  /** Answers the oldest waiting load. */
  const answer = async (workspaces: WorkspaceSummary[] | Error) => {
    await vi.waitFor(() => expect(pending.length).toBeGreaterThan(0));
    const next = pending.shift()!;
    if (workspaces instanceof Error) next.reject(workspaces);
    else next.resolve(workspaces);
  };
  return {
    set,
    created,
    disposed,
    answer,
    loads: () => loads,
    waiting: () => pending.length,
    emit: (event: ServerEvent) => {
      for (const listener of [...listeners]) listener(event);
    },
    reconnect: () => {
      for (const listener of [...connection]) listener('open');
    },
    focus: () => {
      for (const listener of [...focus]) listener();
    },
    subscribers: () => listeners.size,
  };
}

describe('workspace set over time', () => {
  const home = newId('org');
  const team = newId('org');
  const both = () => [summary(home, 'Me', { home: true }), summary(team, 'Acme')];
  const onlyHome = () => [summary(home, 'Me', { home: true })];

  it('keeps a removed workspace removed when an older list arrives', async () => {
    const c = controlledSet();
    const started = c.set.start();
    await c.answer(both());
    await started;
    // A refresh is in flight when the workspace is removed; its list still names it.
    const inFlight = c.set.refresh();
    c.emit({ type: 'workspace_removed', organizationId: team });
    expect(c.set.get(team)).toBeUndefined();
    await c.answer(both());
    // The list asked for after the event confirms the removal.
    await c.answer(onlyHome());
    await inFlight;
    expect(c.set.get(team)).toBeUndefined();
    expect(c.set.workspaces().map((w) => w.organization.id)).toEqual([home]);
    expect(c.created).toEqual([home, team]);

    // Added back later: a list read after that brings it back.
    c.emit({ type: 'workspace_added', organizationId: team });
    await c.answer(both());
    await vi.waitFor(() => expect(c.set.get(team)).toBeDefined());
  });

  it('re-reads the list when a workspace is renamed or its members change', async () => {
    const c = controlledSet();
    const started = c.set.start();
    await c.answer(both());
    await started;
    const loads = c.loads();
    c.emit({ type: 'workspace_changed', organizationId: team });
    await c.answer([summary(home, 'Me', { home: true }), summary(team, 'Acme Inc')]);
    await vi.waitFor(() =>
      expect(c.set.workspaces().map((w) => w.organization.name)).toEqual(['Me', 'Acme Inc']),
    );
    expect(c.loads()).toBe(loads + 1);
  });

  it('opens a workspace added while a refresh is in flight', async () => {
    const c = controlledSet();
    const started = c.set.start();
    await c.answer(onlyHome());
    await started;
    const inFlight = c.set.refresh();
    c.emit({ type: 'workspace_added', organizationId: team });
    await c.answer(onlyHome()); // Read before the add.
    await c.answer(both());
    await inFlight;
    expect(c.set.entries().map((e) => e.organizationId)).toEqual([home, team]);
  });

  it('re-reads the list when the stream reconnects and on focus', async () => {
    const c = controlledSet();
    const started = c.set.start();
    await c.answer(onlyHome());
    await started;
    c.reconnect();
    await c.answer(both());
    await vi.waitFor(() => expect(c.set.get(team)).toBeDefined());
    c.focus();
    await c.answer(onlyHome());
    await vi.waitFor(() => expect(c.set.get(team)).toBeUndefined());
    expect(c.loads()).toBe(3);
  });

  it('retries a failed background refresh with bounded backoff', async () => {
    const c = controlledSet();
    const started = c.set.start();
    await c.answer(onlyHome());
    await started;
    c.emit({ type: 'workspace_added', organizationId: team });
    await c.answer(new Error('offline'));
    await c.answer(new Error('offline'));
    await c.answer(both());
    await vi.waitFor(() => expect(c.set.get(team)).toBeDefined());
    expect(c.loads()).toBe(4);

    // After `attempts` retries it waits for the next trigger.
    c.emit({ type: 'workspace_added', organizationId: newId('org') });
    for (let i = 0; i < 3; i++) await c.answer(new Error('offline'));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(c.waiting()).toBe(0);
    expect(c.loads()).toBe(7);
  });

  it('can start again after a failed start', async () => {
    const c = controlledSet();
    const first = c.set.start();
    await c.answer(new Error('offline'));
    await expect(first).rejects.toThrow('offline');
    expect(c.subscribers()).toBe(0);
    const second = c.set.start();
    await c.answer(both());
    await second;
    expect(c.set.entries()).toHaveLength(2);
    expect(c.subscribers()).toBe(1);
  });

  it('opens nothing when disposed during a refresh, and does not start after', async () => {
    const c = controlledSet();
    const started = c.set.start();
    c.set.dispose();
    await c.answer(both());
    await started;
    expect(c.created).toEqual([]);
    await c.set.start();
    expect(c.loads()).toBe(1);
  });

  it('opens the rest when one workspace fails to open, and that one on the next refresh', async () => {
    let failTeam = true;
    const c = controlledSet({
      create: (id) => {
        if (id === team && failTeam) throw new Error('store failed');
      },
    });
    const started = c.set.start();
    await c.answer(both());
    await expect(started).rejects.toThrow('store failed');
    failTeam = false;
    const again = c.set.start();
    await c.answer(both());
    await again;
    expect(c.set.entries().map((e) => e.organizationId)).toEqual([home, team]);
    expect(c.created).toEqual([home, team]);
  });

  it('keeps entries and the union stable while nothing changes', async () => {
    const c = controlledSet();
    const started = c.set.start();
    await c.answer(both());
    await started;
    const entry = c.set.get(team);
    const rows = new Map<string, { id: string }[]>();
    const select = (stores: { id: string }) => {
      let list = rows.get(stores.id);
      if (!list) rows.set(stores.id, (list = [{ id: `row-${stores.id}` }]));
      return list;
    };
    const union = c.set.union(select);
    const version = c.set.version();
    const refreshed = c.set.refresh();
    await c.answer(both());
    await refreshed;
    expect(c.set.version()).toBe(version);
    expect(c.set.get(team)).toBe(entry);
    expect(c.set.union(select)).toBe(union);
    rows.set(team, [{ id: 'changed' }]);
    expect(c.set.union(select)).not.toBe(union);
  });

  it('invalidates thread windows when its workspaces change', async () => {
    const c = controlledSet();
    const started = c.set.start();
    await c.answer(onlyHome());
    await started;
    const target = { invalidate: vi.fn() };
    const stop = invalidateOnWorkspaceChange(c.set, target);
    c.emit({ type: 'capabilities' });
    c.emit({ type: 'workspace_added', organizationId: team });
    await c.answer(both());
    await vi.waitFor(() => expect(target.invalidate).toHaveBeenCalledTimes(1));
    stop();
  });
});

describe('merged change feed', () => {
  it('reads every workspace’s feed from one cursor, and a workspace that joins later', async () => {
    const a = new FakeServer();
    const b = new FakeServer();
    const { transport } = multiplex([a, b]);
    const api = createApiClient(transport);
    const servers = [a];
    const feed = createMergedFeed({
      api,
      workspaces: () =>
        servers.map((s) => ({
          organizationId: s.organizationId,
          api: workspaceApi(api, s.organizationId),
        })),
      initialCursor: (id) => Promise.resolve(id === a.organizationId ? a.seq : b.seq),
    });
    let cursor = await feed.initialCursor();
    a.notify({ kind: 'check_in', count: 1, checkpoint: new Date().toISOString() });
    let page = await feed.api.changes.read({ cursor });
    expect(page.changes).toHaveLength(1);
    cursor = page.cursor;

    servers.push(b);
    b.notify({ kind: 'check_in', count: 2, checkpoint: new Date().toISOString() });
    page = await feed.api.changes.read({ cursor });
    // b joins at its current position: its earlier change is not replayed.
    expect(page.changes).toHaveLength(0);
    cursor = page.cursor;
    b.notify({ kind: 'check_in', count: 3, checkpoint: new Date().toISOString() });
    a.notify({ kind: 'check_in', count: 4, checkpoint: new Date().toISOString() });
    page = await feed.api.changes.read({ cursor });
    expect(page.changes).toHaveLength(2);
    expect(feed.api.transport).toBe(api.transport);
    await expect(feed.api.changes.read({ cursor: 'nonsense' })).rejects.toMatchObject({
      code: 'cursor_expired',
    });
  });
});
