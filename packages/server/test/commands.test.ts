// SPDX-License-Identifier: AGPL-3.0-only

// Command pipeline edge cases: concurrent duplicates, cross-tenant replays, database errors
// raised by handlers, and expectedRevision on commands that do not take it.
import {
  DEMO_COMMANDS,
  DEMO_NOTE_ENTITY,
  type ChangesResponse,
  type SnapshotResponse,
} from '@cophrase/contracts';
import { commands, type Database, type DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { executeCommand, type CommandOutcome } from '../src/commands.ts';
import { ServerError } from '../src/errors.ts';
import { sha256Hex } from '../src/hash.ts';
import { defineCommand, defineModule, type RequestContext } from '../src/module.ts';
import { notes } from '../src/modules/notes-demo/schema.ts';
import { DEMO_TAG_COMMANDS } from '../src/modules/tags-demo/index.ts';
import {
  DEMO_MODULES,
  DRIVERS,
  createIdentity,
  createTestApp,
  createTestDatabase,
  getJson,
  sendCommand,
  type TestApp,
} from './helpers.ts';

let deadlockCalls = 0;
let prepareCalls = 0;

/** Commands that make the database fail the way real handlers can. */
const faultyModule = defineModule({
  id: 'faulty-test',
  commands: [
    defineCommand({
      type: 'faulty_test.duplicate_note',
      payload: z.object({ id: z.string() }),
      async handle(ctx, payload, tx) {
        // A plain insert of an existing id: unique violation (23505).
        await tx.insert(notes).values({
          id: payload.id as `dmn_${string}`,
          organizationId: ctx.organizationId,
          text: 'dup',
          revision: 1,
        });
        return null;
      },
    }),
    defineCommand({
      type: 'faulty_test.deadlock',
      payload: z.object({}),
      handle() {
        deadlockCalls += 1;
        const error = new Error('deadlock detected');
        return Promise.reject(
          Object.assign(new Error('Failed query'), {
            cause: Object.assign(error, { code: '40P01' }),
          }),
        );
      },
    }),
    defineCommand({
      type: 'faulty_test.prepared',
      payload: z.object({ value: z.string(), secret: z.string() }),
      secretPayloadFields: ['secret'],
      prepare(_ctx, payload) {
        prepareCalls += 1;
        if (payload.value === 'reject') {
          return Promise.reject(new ServerError('bad_request', 'Rejected early'));
        }
        return Promise.resolve({ length: payload.secret.length });
      },
      handle(_ctx, payload, _tx, prepared) {
        return Promise.resolve({ value: payload.value, length: prepared.length });
      },
    }),
    defineCommand({
      type: 'faulty_test.shown_once',
      payload: z.object({}),
      storedResult: (result: { token: string }) => ({ shown: true, length: result.token.length }),
      handle() {
        return Promise.resolve({ token: `once-${newId('cmd').slice(4)}` });
      },
    }),
  ],
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`command pipeline on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let server: TestApp;

    beforeAll(async () => {
      handle = await createTestDatabase(driver);
      server = await createTestApp(handle, { modules: [...DEMO_MODULES, faultyModule] });
    });
    afterAll(async () => {
      await server?.app.close();
      await handle?.close();
    });

    const changesFor = async (entityId: string) => {
      const { body } = await getJson<ChangesResponse>(
        server.app,
        '/v1/changes?cursor=0&limit=1000',
      );
      return body.changes.filter((change) => change.entityId === entityId);
    };

    it('passes prepare results to the handler and keeps secret fields out of the hash', async () => {
      const id = newId('cmd');
      const before = prepareCalls;
      const first = await sendCommand(
        server.app,
        'faulty_test.prepared',
        { value: 'a', secret: 'hunter22' },
        { id },
      );
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ status: 'applied', result: { value: 'a', length: 8 } });
      expect(prepareCalls).toBe(before + 1);
      const [stored] = await handle.db.select().from(commands).where(eq(commands.id, id));
      expect(JSON.stringify(stored)).not.toContain('hunter22');
      // The digest covers the non-secret fields only.
      expect(stored!.payloadHash).not.toBe(
        sha256Hex(JSON.stringify({ payload: { secret: 'hunter22', value: 'a' } })),
      );
      // A replay does not run prepare again; a different secret replays the stored result.
      const replay = await sendCommand(
        server.app,
        'faulty_test.prepared',
        { value: 'a', secret: 'other' },
        { id },
      );
      expect(replay.body).toEqual(first.body);
      expect(prepareCalls).toBe(before + 1);
      const mismatch = await sendCommand(
        server.app,
        'faulty_test.prepared',
        { value: 'b', secret: 'hunter22' },
        { id },
      );
      expect(mismatch.body.code).toBe('idempotency_mismatch');
    });

    it('stores a shown-once result redacted: the first response has it, replays do not', async () => {
      const id = newId('cmd');
      const first = await sendCommand(server.app, 'faulty_test.shown_once', {}, { id });
      expect(first.body.status).toBe('applied');
      const token = (first.body as { result: { token: string } }).result.token;
      expect(token).toMatch(/^once-/);
      const [stored] = await handle.db.select().from(commands).where(eq(commands.id, id));
      expect(JSON.stringify(stored)).not.toContain(token);
      expect(stored!.result).toMatchObject({
        id,
        status: 'applied',
        result: { shown: true, length: token.length },
      });
      const replay = await sendCommand(server.app, 'faulty_test.shown_once', {}, { id });
      expect(replay.body).toEqual({ ...first.body, result: { shown: true, length: token.length } });
      expect(JSON.stringify(replay.body)).not.toContain(token);
    });

    it('stores a rejection thrown by prepare', async () => {
      const id = newId('cmd');
      const rejected = await sendCommand(
        server.app,
        'faulty_test.prepared',
        { value: 'reject', secret: 'x' },
        { id },
      );
      expect(rejected.body).toMatchObject({
        status: 'rejected',
        error: { message: 'Rejected early' },
      });
      const [stored] = await handle.db.select().from(commands).where(eq(commands.id, id));
      expect(stored?.status).toBe('rejected');
    });

    it('applies 8 identical concurrent commands once', async () => {
      const id = newId('cmd');
      const noteId = newId('dmn');
      const responses = await Promise.all(
        Array.from({ length: 8 }, () =>
          sendCommand(server.app, DEMO_COMMANDS.create, { id: noteId, text: 'once' }, { id }),
        ),
      );
      // Duplicates wait on the first one's idempotency row, then replay its stored response.
      const applied = responses.filter((r) => r.status === 200);
      expect(applied).toHaveLength(8);
      for (const response of responses) expect(response.body).toEqual(responses[0]!.body);
      expect(await handle.db.select().from(commands).where(eq(commands.id, id))).toHaveLength(1);
      expect(await changesFor(noteId)).toHaveLength(1);
      const retry = await sendCommand(
        server.app,
        DEMO_COMMANDS.create,
        { id: noteId, text: 'once' },
        { id },
      );
      expect(retry).toEqual(applied[0]);
    });

    it('applies one of several concurrent different payloads for one id; the rest mismatch', async () => {
      const id = newId('cmd');
      const responses = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          sendCommand(
            server.app,
            DEMO_COMMANDS.create,
            { id: newId('dmn'), text: `p${i}` },
            { id },
          ),
        ),
      );
      const applied = responses.filter((r) => r.status === 200);
      expect(applied).toHaveLength(1);
      for (const response of responses.filter((r) => r.status !== 200)) {
        expect(response.status).toBe(409);
        expect(response.body.code).toBe('idempotency_mismatch');
      }
      expect(await handle.db.select().from(commands).where(eq(commands.id, id))).toHaveLength(1);
    });

    it('replays a command with the same id committed between its two id checks', async () => {
      // A command looks for its id in its workspace, then in any workspace. Here a concurrent
      // command with the same id and payload commits between those two reads.
      const registry = new Map(
        DEMO_MODULES.flatMap((module) => module.commands ?? []).map((c) => [c.type, c]),
      );
      const ctx: RequestContext = {
        deployment: 'embedded',
        userId: server.identity.userId,
        organizationId: server.identity.organizationId,
        actor: `user:${server.identity.userId}`,
        authMethod: 'local',
        role: 'owner',
      };
      const body = {
        id: newId('cmd'),
        type: DEMO_COMMANDS.create,
        payload: { id: newId('dmn'), text: 'between' },
      };
      const race: { first?: Promise<CommandOutcome> } = {};
      const db = interleaved(handle.db, () => {
        race.first ??= executeCommand(handle.db, registry, ctx, body);
        return race.first;
      });
      const late = await executeCommand(db, registry, ctx, body);
      const first = await race.first;
      expect(first).toMatchObject({ replayed: false, response: { status: 'applied' } });
      expect(late).toEqual({ response: first!.response, replayed: true });
    });

    it('answers idempotency_mismatch when another organization replays a command id', async () => {
      const id = newId('cmd');
      await sendCommand(
        server.app,
        DEMO_COMMANDS.create,
        { id: newId('dmn'), text: 'mine' },
        { id },
      );
      const stored = await handle.db.select().from(commands).where(eq(commands.id, id));
      const other = await createTestApp(handle, { identity: await createIdentity(handle) });
      try {
        const body = {
          id: (stored[0]!.result as { result: { id: string } }).result.id,
          text: 'mine',
        };
        const replay = await sendCommand(other.app, DEMO_COMMANDS.create, body, { id });
        expect(replay.status).toBe(409);
        expect(replay.body).toEqual({
          code: 'idempotency_mismatch',
          message: expect.any(String) as string,
          details: { id },
        });
      } finally {
        await other.app.close();
      }
    });

    it('runs a command that names its workspace only in that workspace', async () => {
      const inject = (organizationId: string) =>
        server.app.inject({
          method: 'POST',
          url: '/v1/commands',
          payload: {
            id: newId('cmd'),
            type: DEMO_COMMANDS.create,
            payload: { id: newId('dmn'), text: 'queued' },
            organizationId,
          },
        });
      const own = await inject(server.identity.organizationId);
      expect(own.statusCode).toBe(200);
      expect(own.json()).toMatchObject({ status: 'applied' });
      const elsewhere = await inject(newId('org'));
      expect(elsewhere.statusCode).toBe(409);
      expect(elsewhere.json()).toMatchObject({
        code: 'conflict',
        details: { reason: 'workspace_mismatch' },
      });
    });

    it('stores a unique violation raised by a handler as a conflict rejection', async () => {
      const noteId = newId('dmn');
      await sendCommand(server.app, DEMO_COMMANDS.create, { id: noteId, text: 'x' });
      const id = newId('cmd');
      const first = await sendCommand(
        server.app,
        'faulty_test.duplicate_note',
        { id: noteId },
        { id },
      );
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ id, status: 'rejected', error: { code: 'conflict' } });
      const replay = await sendCommand(
        server.app,
        'faulty_test.duplicate_note',
        { id: noteId },
        { id },
      );
      expect(replay).toEqual(first);
      expect(await handle.db.select().from(commands).where(eq(commands.id, id))).toHaveLength(1);
    });

    it('answers a deadlock with a retryable 409 that is not stored', async () => {
      const id = newId('cmd');
      deadlockCalls = 0;
      const first = await sendCommand(server.app, 'faulty_test.deadlock', {}, { id });
      expect(first.status).toBe(409);
      expect(first.body).toMatchObject({ code: 'conflict', details: { retryable: true } });
      expect(await handle.db.select().from(commands).where(eq(commands.id, id))).toHaveLength(0);
      await sendCommand(server.app, 'faulty_test.deadlock', {}, { id });
      expect(deadlockCalls).toBe(2);
    });

    it('rejects expectedRevision on commands that do not check it', async () => {
      const created = newId('dmn');
      await sendCommand(server.app, DEMO_COMMANDS.create, { id: created, text: 't' });
      const tag = await sendCommand(
        server.app,
        DEMO_TAG_COMMANDS.add,
        { noteId: created, tag: 'a' },
        { expectedRevision: 1 },
      );
      expect(tag.status).toBe(400);
      expect(tag.body).toMatchObject({ code: 'bad_request' });
      const create = await sendCommand(
        server.app,
        DEMO_COMMANDS.create,
        { id: newId('dmn'), text: 't' },
        { expectedRevision: 0 },
      );
      expect(create.status).toBe(400);
      const update = await sendCommand(
        server.app,
        DEMO_COMMANDS.update,
        { id: created, text: 'u' },
        { expectedRevision: 1 },
      );
      expect(update.body).toMatchObject({ status: 'applied' });
    });

    it("leaves a deleted note's tags out of the tag snapshot", async () => {
      const noteId = newId('dmn');
      await sendCommand(server.app, DEMO_COMMANDS.create, { id: noteId, text: 'tagged' });
      await sendCommand(server.app, DEMO_TAG_COMMANDS.add, { noteId, tag: 'keep' });
      const snapshot = (entity: string) =>
        getJson<SnapshotResponse>(
          server.app,
          `/v1/snapshot?entity=${entity}&scopeType=organization&scopeId=${server.identity.organizationId}&limit=1000`,
        );
      const before = await snapshot('demo_tag');
      expect(before.body.rows.map((row) => row.entityId)).toContain(`${noteId}:keep`);
      await sendCommand(server.app, DEMO_COMMANDS.delete, { id: noteId });
      const after = await snapshot('demo_tag');
      expect(after.body.rows.map((row) => row.entityId)).not.toContain(`${noteId}:keep`);
      const notesAfter = await snapshot(DEMO_NOTE_ENTITY);
      expect(notesAfter.body.rows.map((row) => row.entityId)).not.toContain(noteId);
    });
  });
}

/**
 * `db` whose first id-only read of `commands` (the any-workspace check) waits for `between()`
 * to finish before it runs.
 */
function interleaved(db: Database, between: () => Promise<unknown>): Database {
  let pending = true;
  const delay = <T extends object>(builder: T): T =>
    new Proxy(builder, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (prop === 'then') {
          return (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
            between().then(
              () => (target as unknown as PromiseLike<unknown>).then(resolve, reject),
              reject,
            );
        }
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          const next = (value as (...a: unknown[]) => unknown).apply(target, args);
          return next && typeof next === 'object' ? delay(next) : next;
        };
      },
    });
  return new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (prop !== 'select' || typeof value !== 'function') {
        return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
      }
      return (fields?: Record<string, unknown>) => {
        const builder = (value as (f?: unknown) => { from: (t: unknown) => object }).call(
          target,
          fields,
        );
        if (!fields || Object.keys(fields).join() !== 'id') return builder;
        return {
          from: (table: unknown) => {
            const query = builder.from(table);
            if (table !== commands || !pending) return query;
            pending = false;
            return delay(query);
          },
        };
      };
    },
  });
}
