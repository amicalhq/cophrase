// SPDX-License-Identifier: AGPL-3.0-only

// The Postgres LISTEN/NOTIFY event fan-out, on Postgres only
// (TEST_DATABASE_URL): hubs on two connections to one database, then two whole servers, where a
// command on one reaches an SSE client on the other; a dropped listening connection reconnects
// and clients are told to pull; organizations and addressed users stay apart; unsigned, forged
// and tampered payloads are refused.
import { DEMO_COMMANDS, ServerEvent } from '@cophrase/contracts';
import { createDatabase, type DatabaseHandle } from '@cophrase/db';
import { createTestPostgres, testPostgresUrl, type TestPostgres } from '@cophrase/db/testing';
import { newId, type Id } from '@cophrase/ids';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bootServer, type BootedServer } from '../src/boot.ts';
import {
  NOTIFY_PAYLOAD_LIMIT,
  createPostgresEventFanout,
  encodeFanoutMessage,
  fanoutKeys,
  signFanoutPayload,
  verifyFanoutPayload,
  type PostgresEventFanout,
} from '../src/events-postgres.ts';
import { createEventHub, type EventHub } from '../src/events.ts';
import { DEMO_MODULES, sendCommand, testConfig } from './helpers.ts';

const enabled = testPostgresUrl() !== undefined;
const SECRET = 'fan-out test secret '.repeat(3);

describe('fan-out wire format', () => {
  it('keeps every payload under the NOTIFY limit, fragmenting large events', () => {
    const organizationId = newId('org');
    const small = encodeFanoutMessage('origin', 1, {
      organizationId,
      event: { type: 'changes', seq: '42' },
    });
    expect(small).toHaveLength(1);
    const chunk = { type: 'text-delta', delta: 'é'.repeat(30_000) };
    const large = encodeFanoutMessage('origin', 2, {
      organizationId,
      event: { type: 'ai_chat', userId: newId('usr'), runId: newId('run'), seq: 0, chunk },
    });
    expect(large!.length).toBeGreaterThan(5);
    const { key } = fanoutKeys(SECRET);
    for (const payload of large!) {
      expect(Buffer.byteLength(signFanoutPayload(key, payload))).toBeLessThanOrEqual(
        NOTIFY_PAYLOAD_LIMIT,
      );
    }
    const huge = { type: 'text-delta', delta: 'x'.repeat(5 * 1024 * 1024) };
    expect(
      encodeFanoutMessage('origin', 3, {
        organizationId,
        event: { type: 'ai_chat', userId: newId('usr'), runId: newId('run'), seq: 0, chunk: huge },
      }),
    ).toBeUndefined();
  });
});

/** Ends a listening connection from the server side, as a network failure or failover would. */
async function terminate(databaseUrl: string, pid: number): Promise<void> {
  const admin = new pg.Client({ connectionString: databaseUrl });
  await admin.connect();
  try {
    await admin.query('select pg_terminate_backend($1)', [pid]);
  } finally {
    await admin.end();
  }
}

describe('fan-out signatures and channel', () => {
  it('derives a per-deployment key and channel, and verifies only untouched payloads', () => {
    const ours = fanoutKeys(SECRET);
    const theirs = fanoutKeys('another deployment secret value');
    expect(ours.channel).toMatch(/^cophrase_events_[0-9a-f]{16}$/);
    expect(fanoutKeys(SECRET)).toEqual(ours);
    expect(theirs.channel).not.toBe(ours.channel);
    const signed = signFanoutPayload(ours.key, '{"v":1}');
    expect(verifyFanoutPayload(ours.key, signed)).toBe('{"v":1}');
    expect(verifyFanoutPayload(theirs.key, signed)).toBeUndefined();
    expect(verifyFanoutPayload(ours.key, `${signed} `)).toBeUndefined();
    expect(verifyFanoutPayload(ours.key, '{"v":1}')).toBeUndefined();
    expect(verifyFanoutPayload(ours.key, '')).toBeUndefined();
    expect(() => fanoutKeys('')).toThrow(/secret/);
  });
});

describe.skipIf(!enabled)('Postgres fan-out between hubs', () => {
  let database: TestPostgres;
  let fanoutA: PostgresEventFanout;
  let fanoutB: PostgresEventFanout;
  let hubA: EventHub;
  let hubB: EventHub;
  const latest = new Map<Id<'org'>, string>();

  beforeAll(async () => {
    database = await createTestPostgres({ migrate: false });
    const options = {
      connectionString: database.databaseUrl,
      secret: SECRET,
      minReconnectMs: 20,
    };
    fanoutA = await createPostgresEventFanout(options);
    fanoutB = await createPostgresEventFanout(options);
    const latestSeq = (organizationId: Id<'org'>) =>
      Promise.resolve(latest.get(organizationId) ?? '0');
    hubA = createEventHub({ fanout: fanoutA, debounceMs: 10, latestSeq });
    hubB = createEventHub({ fanout: fanoutB, debounceMs: 10, latestSeq });
  });
  afterAll(async () => {
    hubA?.close();
    hubB?.close();
    await fanoutA?.close();
    await fanoutB?.close();
    await database?.close();
  });

  it('delivers once in each process, only to the organization and user addressed', async () => {
    const org = newId('org');
    const otherOrg = newId('org');
    const user = newId('usr');
    const onA: ServerEvent[] = [];
    const onB: ServerEvent[] = [];
    const otherOnB: ServerEvent[] = [];
    const userOnB: ServerEvent[] = [];
    const subs = [
      hubA.subscribe(org, (event) => onA.push(event)),
      hubB.subscribe(org, (event) => onB.push(event)),
      hubB.subscribe(otherOrg, (event) => otherOnB.push(event)),
      hubB.subscribe(org, (event) => userOnB.push(event), { userId: user }),
    ];
    try {
      hubA.notifyChanges(org, '5');
      hubA.notifyChanges(org, '9');
      hubA.publish(org, { type: 'capabilities' }, { userId: user });
      const chunk = { type: 'text-delta', delta: 'long answer '.repeat(5000) };
      const aiEvent: ServerEvent = {
        type: 'ai_chat',
        userId: user,
        runId: newId('run'),
        seq: 0,
        chunk,
      };
      hubA.publish(org, aiEvent);
      await vi.waitFor(() => expect(userOnB).toHaveLength(3), { timeout: 5000, interval: 20 });
      expect(onB).toEqual([{ type: 'changes', seq: '9' }]);
      expect(userOnB).toEqual([{ type: 'capabilities' }, aiEvent, { type: 'changes', seq: '9' }]);
      // This process delivered its own once, at once, and skipped them coming back.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(onA).toEqual([{ type: 'changes', seq: '9' }]);
      expect(otherOnB).toEqual([]);
    } finally {
      for (const unsubscribe of subs) unsubscribe();
    }
  });

  it('carries control notes to every process, never to clients', async () => {
    const org = newId('org');
    const onB: ServerEvent[] = [];
    const notes: [Id<'org'>, string][] = [];
    const subs = [
      hubB.subscribe(org, (event) => onB.push(event)),
      hubB.onControl((organizationId, note) => notes.push([organizationId, note])),
    ];
    try {
      hubA.publishControl(org, 'organization_key_destroyed');
      await vi.waitFor(() => expect(notes).toEqual([[org, 'organization_key_destroyed']]), {
        timeout: 5000,
        interval: 20,
      });
      expect(onB).toEqual([]);
    } finally {
      for (const unsubscribe of subs) unsubscribe();
    }
  });

  it('reconnects a dropped listener and tells every process’s clients to pull', async () => {
    const org = newId('org');
    latest.set(org, '77');
    const onA: ServerEvent[] = [];
    const onB: ServerEvent[] = [];
    const subs = [
      hubA.subscribe(org, (event) => onA.push(event)),
      hubB.subscribe(org, (event) => onB.push(event)),
    ];
    try {
      const pid = fanoutB.backendPid!;
      await terminate(database.databaseUrl, pid);
      await vi.waitFor(() => expect(fanoutB.connected).toBe(false), { timeout: 5000 });
      // Published while B was away: lost for B's clients, who pull after the gap instead.
      hubA.publish(org, { type: 'capabilities' });
      await vi.waitFor(
        () => {
          expect(fanoutB.connected).toBe(true);
          expect(fanoutB.backendPid).not.toBe(pid);
          // B's own gap, and A told of it by B's gap message.
          expect(onB).toContainEqual({ type: 'changes', seq: '77' });
          expect(onA).toContainEqual({ type: 'changes', seq: '77' });
        },
        { timeout: 10_000, interval: 20 },
      );
      // Delivery works again both ways.
      hubB.publish(org, { type: 'scopes_revoked', scopes: [{ type: 'mailbox', id: 'mbx_1' }] });
      await vi.waitFor(() => expect(onA.at(-1)?.type).toBe('scopes_revoked'), { timeout: 5000 });
    } finally {
      for (const unsubscribe of subs) unsubscribe();
    }
  });

  it('refuses unsigned, forged and tampered payloads, and ignores signed ones it cannot read', async () => {
    const org = newId('org');
    const onB: ServerEvent[] = [];
    const unsubscribe = hubB.subscribe(org, (event) => onB.push(event));
    const sender = new pg.Client({ connectionString: database.databaseUrl });
    await sender.connect();
    const { key, channel } = fanoutKeys(SECRET);
    expect(fanoutB.channel).toBe(channel);
    const forger = fanoutKeys('a secret the attacker guessed wrong');
    const message = (seq: string) =>
      JSON.stringify({
        v: 1,
        o: 'x',
        k: 'm',
        m: { organizationId: org, event: { type: 'changes', seq } },
      });
    const notify = (payload: string) =>
      sender.query('select pg_notify($1, $2)', [channel, payload]);
    try {
      const before = fanoutB.rejected;
      const genuine = signFanoutPayload(key, message('1'));
      await notify(message('666')); // unsigned
      await notify(signFanoutPayload(forger.key, message('667'))); // forged
      await notify(genuine.replace('"seq":"1"', '"seq":"668"')); // tampered body
      await notify(`${'A'.repeat(43)}.${message('669')}`); // made-up signature
      for (const body of [
        'not json',
        JSON.stringify({ v: 2, o: 'x', k: 'm', m: {} }),
        JSON.stringify({ v: 1, o: 'x', k: 'm', m: { organizationId: org, event: { type: 'x' } } }),
        JSON.stringify({ v: 1, o: 'x', k: 'f', id: 1, i: 5, c: 2, d: 'AA==' }),
        JSON.stringify({ v: 1, o: 'x', k: 'm', m: { organizationId: 'bad', event: {} } }),
      ]) {
        await notify(signFanoutPayload(key, body));
      }
      await notify(signFanoutPayload(key, message('3')));
      await vi.waitFor(() => expect(onB).toEqual([{ type: 'changes', seq: '3' }]), {
        timeout: 5000,
      });
      expect(fanoutB.rejected - before).toBe(4);
    } finally {
      unsubscribe();
      await sender.end();
    }
  });
});

interface SseReader {
  events: ServerEvent[];
  close: () => void;
}

async function openSse(url: string): Promise<SseReader> {
  const abort = new AbortController();
  const response = await fetch(url, { signal: abort.signal });
  expect(response.status).toBe(200);
  const reader: SseReader = { events: [], close: () => abort.abort() };
  const decoder = new TextDecoder();
  let buffer = '';
  void (async () => {
    try {
      for await (const chunk of response.body!) {
        buffer += decoder.decode(chunk as Uint8Array, { stream: true });
        let index: number;
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          for (const line of block.split('\n')) {
            if (line.startsWith('data: ')) {
              reader.events.push(ServerEvent.parse(JSON.parse(line.slice(6))));
            }
          }
        }
      }
    } catch {
      // aborted
    }
  })();
  return reader;
}

describe.skipIf(!enabled)('two server processes on one database (Postgres fan-out)', () => {
  let database: TestPostgres;
  const handles: DatabaseHandle[] = [];
  const servers: BootedServer[] = [];
  const bases: string[] = [];

  beforeAll(async () => {
    database = await createTestPostgres({ migrate: false });
    const config = testConfig();
    const secret = 'x'.repeat(40);
    for (let i = 0; i < 2; i += 1) {
      // Each process has its own pool, as two instances would.
      const handle = await createDatabase({ databaseUrl: database.databaseUrl, poolMax: 4 });
      handles.push(handle);
      const server = await bootServer({
        config,
        deployment: 'remote',
        modules: DEMO_MODULES,
        database: handle,
        allowLocalIdentity: true,
        eventFanout: ({ log }) =>
          createPostgresEventFanout({
            connectionString: database.databaseUrl,
            secret,
            ...(log ? { log } : {}),
          }),
        listen: false,
        jobRunner: false,
        logger: false,
      });
      servers.push(server);
      bases.push(await server.app.listen({ host: '127.0.0.1', port: 0 }));
    }
  });
  afterAll(async () => {
    for (const server of servers) await server.close();
    for (const handle of handles) await handle.close();
    await database?.close();
  });

  it('a command on one reaches an SSE client on the other, and a dropped listener resyncs', async () => {
    const [first] = servers as [BootedServer, BootedServer];
    const sse = await openSse(`${bases[1]!}/v1/events`);
    try {
      const response = await sendCommand(first.app, DEMO_COMMANDS.create, {
        id: newId('dmn'),
        text: 'from the first process',
      });
      expect(response.status).toBe(200);
      const seq = response.body.status === 'applied' ? response.body.seq! : '';
      // The stream names each event's workspace (a stream may carry several).
      const changes = () =>
        sse.events
          .filter((event) => event.type === 'changes')
          .map(({ seq: eventSeq, organizationId }) => ({ seq: eventSeq, named: !!organizationId }));
      await vi.waitFor(() => expect(changes()).toContainEqual({ seq, named: true }), {
        timeout: 5000,
        interval: 20,
      });

      // Both processes' listeners drop (a failover); a command meanwhile still reaches the
      // client: as its event, or as the pull it is told to make after the reconnect.
      const admin = new pg.Client({ connectionString: database.databaseUrl });
      await admin.connect();
      try {
        const { rows } = await admin.query<{ pid: number }>(
          "select pid from pg_stat_activity where application_name = 'cophrase-events' and datname = current_database()",
        );
        expect(rows).toHaveLength(2);
        for (const row of rows) await admin.query('select pg_terminate_backend($1)', [row.pid]);
      } finally {
        await admin.end();
      }
      const later = await sendCommand(first.app, DEMO_COMMANDS.create, {
        id: newId('dmn'),
        text: 'while the listener was away',
      });
      const laterSeq = later.body.status === 'applied' ? later.body.seq! : '';
      await vi.waitFor(() => expect(changes()).toContainEqual({ seq: laterSeq, named: true }), {
        timeout: 10_000,
        interval: 20,
      });
    } finally {
      sse.close();
    }
  });
});
