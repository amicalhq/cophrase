// SPDX-License-Identifier: AGPL-3.0-only

// Command provenance and the in-process runner: `commands.origin` and per-change actors come only
// from `runCommand`, never from `POST /v1/commands`; internal-only commands do not exist over
// HTTP; replays never cross between a client's command and an in-process one; commands that run
// commands do it from `prepare` (outside the transaction, so it works on PGlite's single
// connection), and a retried outer command replays its inner command. The runner and the id
// deriver refuse inside any transaction on both drivers; the runner takes only derived ids, so an
// HTTP replay of one is always `bad_request`; derived ids start with a known purpose.
import { DEMO_NOTE_ENTITY } from '@cophrase/contracts';
import { changes, commands, type DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { commandIdFromKey, isDerivedCommandId, type CommandRunner } from '../src/commands.ts';
import { createJobRunner } from '../src/jobs.ts';
import { defineCommand, defineModule, type RequestContext } from '../src/module.ts';
import { notes } from '../src/modules/notes-demo/schema.ts';
import {
  DEMO_MODULES,
  DRIVERS,
  createTestApp,
  createTestDatabase,
  sendCommand,
  type TestApp,
} from './helpers.ts';

const counters = { record: 0, outerPrepare: 0, outerHandle: 0, failOuter: 0 };
let runner: CommandRunner | undefined;

/** Inserts a note and records its change; returns what the handler saw of its provenance. */
const record = defineCommand({
  type: 'prov_test.record',
  payload: z.strictObject({ text: z.string() }),
  async handle(ctx, payload, tx) {
    counters.record += 1;
    const id = newId('dmn');
    const [note] = await tx
      .insert(notes)
      .values({ id, organizationId: ctx.organizationId, text: payload.text, revision: 1 })
      .returning();
    ctx.recordChange({
      scopeType: 'organization',
      scopeId: ctx.organizationId,
      entity: DEMO_NOTE_ENTITY,
      entityId: id,
      op: 'upsert',
      revision: 1,
      data: note,
    });
    return { noteId: id, internal: ctx.internal ?? null };
  },
});

const internalOnly = defineCommand({
  type: 'prov_test.internal',
  payload: z.strictObject({}),
  internalOnly: true,
  handle: (ctx) => Promise.resolve({ origin: ctx.internal?.origin ?? null }),
});

/** Runs `prov_test.record` from `prepare` with an id derived from `key`. */
const outer = defineCommand({
  type: 'prov_test.outer',
  payload: z.strictObject({ key: z.string(), runId: z.string() }),
  async prepare(ctx, payload) {
    counters.outerPrepare += 1;
    const inner = await ctx.runCommand(
      {
        id: await ctx.deriveCommandId('proposal', payload.key, 'inner'),
        type: 'prov_test.record',
        payload: { text: `inner ${payload.key}` },
      },
      ctx,
      { origin: `run:${payload.runId}`, changeActor: `system:${payload.runId}` },
    );
    return inner;
  },
  handle(_ctx, _payload, _tx, inner) {
    counters.outerHandle += 1;
    if (counters.failOuter > 0) {
      counters.failOuter -= 1;
      // A transient failure: not stored, so a retry with the same id runs again.
      return Promise.reject(Object.assign(new Error('serialization'), { code: '40001' }));
    }
    return Promise.resolve({ inner: inner.response, replayed: inner.replayed });
  },
});

/** Tries to run a command inside its own transaction (refused). */
const nested = defineCommand({
  type: 'prov_test.nested',
  payload: z.strictObject({ runId: z.string() }),
  async handle(ctx, payload) {
    try {
      await runner!(
        { id: newId('cmd'), type: 'prov_test.record', payload: { text: 'nested' } },
        ctx,
        { origin: `run:${payload.runId}` },
      );
      return { error: null };
    } catch (error) {
      return { error: (error as Error).message };
    }
  },
});

const provenanceModule = defineModule({
  id: 'prov-test',
  commands: [record, internalOnly, outer, nested],
  commandIdPurposes: ['prov-test.step'],
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`command provenance on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let server: TestApp;
    let ctx: RequestContext;

    beforeAll(async () => {
      handle = await createTestDatabase(driver);
      server = await createTestApp(handle, { modules: [...DEMO_MODULES, provenanceModule] });
      runner = server.app.cophrase.runCommand;
      ctx = {
        deployment: 'embedded',
        userId: server.identity.userId,
        organizationId: server.identity.organizationId,
        actor: `user:${server.identity.userId}`,
        authMethod: 'local',
        role: 'owner',
      };
    });
    afterAll(async () => {
      await server?.app.close();
      await handle?.close();
    });

    /** A fresh derived id (a run's tool call). */
    const derivedId = () =>
      server.app.cophrase.deriveCommandId(ctx.organizationId, 'tool', newId('run'), '0');
    const stored = async (id: Id<'cmd'>) =>
      (await handle.db.select().from(commands).where(eq(commands.id, id)))[0];
    const changeActors = async (id: Id<'cmd'>) =>
      (await handle.db.select().from(changes).where(eq(changes.commandId, id))).map(
        (row) => row.actor,
      );

    it('never takes an origin or AI actor from an HTTP body', async () => {
      const id = newId('cmd');
      const runId = newId('run');
      const response = await server.app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: {
          id,
          type: 'prov_test.record',
          payload: { text: 'from a client' },
          origin: `run:${runId}`,
          internal: { origin: `run:${runId}`, changeActor: `system:${runId}` },
          actor: `system:${runId}`,
        },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json<{ status: string; result: { internal: unknown } }>();
      expect(body.status).toBe('applied');
      expect(body.result.internal).toBeNull();
      expect((await stored(id))?.origin).toBeNull();
      expect((await stored(id))?.actor).toBe(ctx.actor);
      expect(await changeActors(id)).toEqual([ctx.actor]);
    });

    it('answers an internal-only command over HTTP as unknown and stores nothing', async () => {
      const id = newId('cmd');
      const { status, body } = await sendCommand(server.app, 'prov_test.internal', {}, { id });
      expect(status).toBe(400);
      expect(body.code).toBe('bad_request');
      expect(await stored(id)).toBeUndefined();
      // In process it exists.
      const runId = newId('run');
      const outcome = await runner!(
        { id: await derivedId(), type: 'prov_test.internal', payload: {} },
        ctx,
        {
          origin: `run:${runId}`,
        },
      );
      expect(outcome.response).toMatchObject({
        status: 'applied',
        result: { origin: `run:${runId}` },
      });
    });

    it('stores the origin and gives changes the internal actor, keeping the user as actor', async () => {
      const id = await derivedId();
      const ruleId = newId('rul');
      const outcome = await runner!(
        { id, type: 'prov_test.record', payload: { text: 'by automation' } },
        ctx,
        { origin: `automation:${ruleId}`, changeActor: `automation:${ruleId}`, meta: { p: 0.9 } },
      );
      expect(outcome.replayed).toBe(false);
      expect(outcome.response).toMatchObject({
        status: 'applied',
        result: {
          internal: {
            origin: `automation:${ruleId}`,
            changeActor: `automation:${ruleId}`,
            meta: { p: 0.9 },
          },
        },
      });
      const row = await stored(id);
      expect(row).toMatchObject({ origin: `automation:${ruleId}`, actor: ctx.actor });
      expect(await changeActors(id)).toEqual([`automation:${ruleId}`]);

      // Without a change actor the changes are the user's; the origin is still stored.
      const userActed = await derivedId();
      await runner!({ id: userActed, type: 'prov_test.record', payload: { text: 'u' } }, ctx, {
        origin: `automation:${ruleId}`,
      });
      expect(await changeActors(userActed)).toEqual([ctx.actor]);
      expect((await stored(userActed))?.origin).toBe(`automation:${ruleId}`);
    });

    it('refuses malformed provenance before running anything', async () => {
      const id = await derivedId();
      const request = { id, type: 'prov_test.record', payload: { text: 'x' } };
      await expect(runner!(request, ctx, { origin: 'user:someone' })).rejects.toThrow(/origin/);
      await expect(runner!(request, ctx, { origin: 'run:not-an-id' })).rejects.toThrow(/origin/);
      await expect(
        runner!(request, ctx, { origin: `run:${newId('run')}`, changeActor: 'robot' }),
      ).rejects.toThrow(/actor/);
      expect(await stored(id)).toBeUndefined();
    });

    it('never replays across a client command and an in-process one', async () => {
      const runId = newId('run');
      const internal = { origin: `run:${runId}`, changeActor: `system:${runId}` };
      const payload = { text: 'replay' };

      const first = await derivedId();
      await runner!({ id: first, type: 'prov_test.record', payload }, ctx, internal);
      const again = await runner!({ id: first, type: 'prov_test.record', payload }, ctx, internal);
      expect(again.replayed).toBe(true);
      // A client resubmitting the id (same payload) cannot read or claim it: refused as a
      // reserved id before any lookup, never an idempotency answer about the stored command.
      const http = await sendCommand(server.app, 'prov_test.record', payload, { id: first });
      expect(http.status).toBe(400);
      expect(http.body.code).toBe('bad_request');
      // Another origin under the same id is a different command.
      await expect(
        runner!({ id: first, type: 'prov_test.record', payload }, ctx, {
          origin: `run:${newId('run')}`,
        }),
      ).rejects.toMatchObject({ code: 'idempotency_mismatch' });

      // A client's id (UUIDv7) never runs in process: the runner takes only derived ids, so a
      // client can neither squat an in-process command nor see one replay its own.
      const squatted = newId('cmd');
      expect(
        (await sendCommand(server.app, 'prov_test.record', payload, { id: squatted })).status,
      ).toBe(200);
      await expect(
        runner!({ id: squatted, type: 'prov_test.record', payload }, ctx, internal),
      ).rejects.toThrow(/derived command ids/);
      const unused = newId('cmd');
      await expect(
        runner!({ id: unused, type: 'prov_test.record', payload }, ctx, internal),
      ).rejects.toThrow(/derived command ids/);
      expect(await stored(unused)).toBeUndefined();
    });

    it('runs an inner command from prepare, and a retried outer command replays it', async () => {
      const runId = newId('run');
      const key = newId('prp');
      const outerId = newId('cmd');
      const innerId = await server.app.cophrase.deriveCommandId(
        ctx.organizationId,
        'proposal',
        key,
        'inner',
      );
      const before = { ...counters };
      counters.failOuter = 1;

      // The outer transaction fails after the inner command committed (not stored: retryable).
      const failed = await sendCommand(
        server.app,
        'prov_test.outer',
        { key, runId },
        { id: outerId },
      );
      expect(failed.status).toBe(409);
      expect(await stored(outerId)).toBeUndefined();
      expect(await stored(innerId)).toMatchObject({ origin: `run:${runId}`, status: 'applied' });
      expect(counters.record - before.record).toBe(1);

      // The retry runs prepare again; the inner command replays (applied once).
      const retried = await sendCommand(
        server.app,
        'prov_test.outer',
        { key, runId },
        { id: outerId },
      );
      expect(retried.status).toBe(200);
      expect(retried.body).toMatchObject({ status: 'applied', result: { replayed: true } });
      expect(counters.outerPrepare - before.outerPrepare).toBe(2);
      expect(counters.record - before.record).toBe(1);
      expect(await changeActors(innerId)).toEqual([`system:${runId}`]);
      expect((await stored(outerId))?.origin).toBeNull();

      // A committed outer command replays without running prepare.
      const replayed = await sendCommand(
        server.app,
        'prov_test.outer',
        { key, runId },
        { id: outerId },
      );
      expect(replayed.body).toEqual(retried.body);
      expect(counters.outerPrepare - before.outerPrepare).toBe(2);
      const notesMade = await handle.db
        .select()
        .from(notes)
        .where(and(eq(notes.organizationId, ctx.organizationId), eq(notes.text, `inner ${key}`)));
      expect(notesMade).toHaveLength(1);
    });

    it('refuses derived ids over HTTP and keeps them unpredictable without the key', async () => {
      const runId = newId('run');
      const derived = await server.app.cophrase.deriveCommandId(
        ctx.organizationId,
        'run',
        runId,
        '0',
      );
      expect(isDerivedCommandId(derived)).toBe(true);
      // Stable per organization (a retry gets the same id) and different per organization.
      expect(await server.app.cophrase.deriveCommandId(ctx.organizationId, 'run', runId, '0')).toBe(
        derived,
      );
      expect(await server.app.cophrase.deriveCommandId(newId('org'), 'run', runId, '0')).not.toBe(
        derived,
      );
      // A client cannot submit an id in the derived namespace, whatever it is.
      const http = await sendCommand(
        server.app,
        'prov_test.record',
        { text: 'x' },
        { id: derived },
      );
      expect(http.status).toBe(400);
      expect(http.body.code).toBe('bad_request');
      expect(await stored(derived)).toBeUndefined();
      // Knowing the run id is not enough to predict the id: an unkeyed or wrongly keyed guess
      // misses (the key is a per-organization secret in public.command_id_keys).
      for (const guess of [new Uint8Array(32), new Uint8Array(32).fill(255)]) {
        expect(commandIdFromKey(guess, ctx.organizationId, ['run', runId, '0'])).not.toBe(derived);
      }
      // The in-process runner still takes it, once.
      const outcome = await runner!(
        { id: derived, type: 'prov_test.record', payload: { text: 'x' } },
        ctx,
        {
          origin: `run:${runId}`,
        },
      );
      expect(outcome.response.status).toBe('applied');
    });

    it('refuses to run a command inside another command transaction', async () => {
      const { body } = await sendCommand(server.app, 'prov_test.nested', { runId: newId('run') });
      expect(body).toMatchObject({
        status: 'applied',
        result: { error: expect.stringMatching(/inside a transaction/) as unknown },
      });
    });

    it('refuses the runner and the id deriver inside any transaction, on every driver', async () => {
      const id = await derivedId();
      const runId = newId('run');
      const refused = await handle.db.transaction(async () => {
        const errors: string[] = [];
        for (const attempt of [
          () =>
            runner!({ id, type: 'prov_test.record', payload: { text: 'in tx' } }, ctx, {
              origin: `run:${runId}`,
            }),
          () => server.app.cophrase.deriveCommandId(ctx.organizationId, 'run', runId, '1'),
        ]) {
          try {
            await attempt();
            errors.push('ran');
          } catch (error) {
            errors.push((error as Error).message);
          }
        }
        return errors;
      });
      expect(refused).toEqual([
        expect.stringMatching(/^runCommand inside a transaction/),
        expect.stringMatching(/^deriveCommandId inside a transaction/),
      ]);
      expect(await stored(id)).toBeUndefined();
      // Outside the transaction both work.
      const outcome = await runner!(
        { id, type: 'prov_test.record', payload: { text: 'outside' } },
        ctx,
        { origin: `run:${runId}` },
      );
      expect(outcome.response.status).toBe('applied');
    });

    it('derives ids only for known purposes, core or declared by a module', async () => {
      const runId = newId('run');
      const org = ctx.organizationId;
      const derive = server.app.cophrase.deriveCommandId;
      const step = await derive(org, 'prov-test.step', runId, '0');
      expect(isDerivedCommandId(step)).toBe(true);
      // The purpose separates namespaces: the same parts under another purpose differ.
      expect(await derive(org, 'run', runId, '0')).not.toBe(step);
      expect(await derive(org, 'tool', runId, '0')).not.toBe(await derive(org, 'run', runId, '0'));
      await expect(derive(org, 'other.step', runId, '0')).rejects.toThrow(
        /Unknown command id purpose/,
      );
      // A purpose is not free text: a bare id as the first part is refused (and fails typecheck).
      await expect(derive(org, runId as unknown as 'run', '0')).rejects.toThrow(
        /Unknown command id purpose/,
      );
      await expect(
        (derive as (o: typeof org, p: string, ...rest: string[]) => Promise<unknown>)(org, 'run'),
      ).rejects.toThrow(/needs a part/);
    });

    it('gives jobs the command runner', async () => {
      const runId = newId('run');
      const id = await server.app.cophrase.deriveCommandId(ctx.organizationId, 'run', runId, '0');
      const jobs = createJobRunner({
        db: handle.db,
        runCommand: runner!,
        deriveCommandId: server.app.cophrase.deriveCommandId,
        jobs: {
          'prov-test.job': {
            async handle(job) {
              await job.runCommand(
                { id, type: 'prov_test.record', payload: { text: 'job' } },
                ctx,
                {
                  origin: `run:${runId}`,
                },
              );
            },
          },
        },
      });
      const { enqueueJob } = await import('@cophrase/db');
      await handle.db.transaction((tx) => enqueueJob(tx, { kind: 'prov-test.job' }));
      expect(await jobs.drain()).toBe(1);
      expect((await stored(id))?.origin).toBe(`run:${runId}`);
    });
  });
}

describe('commandIdFromKey', () => {
  it('is stable per key, organization and parts, and distinct across each', () => {
    const key = new Uint8Array(32).fill(7);
    const org = newId('org');
    const runId = newId('run');
    const id = commandIdFromKey(key, org, [runId, '0']);
    expect(commandIdFromKey(key, org, [runId, '0'])).toBe(id);
    expect(commandIdFromKey(key, org, [runId, '1'])).not.toBe(id);
    expect(commandIdFromKey(key, newId('org'), [runId, '0'])).not.toBe(id);
    expect(commandIdFromKey(new Uint8Array(32).fill(8), org, [runId, '0'])).not.toBe(id);
    // Part boundaries count: ("ab", "c") is not ("a", "bc").
    expect(commandIdFromKey(key, org, ['ab', 'c'])).not.toBe(
      commandIdFromKey(key, org, ['a', 'bc']),
    );
    expect(id).toMatch(/^cmd_[0-9a-z]{26}$/);
    expect(isDerivedCommandId(id)).toBe(true);
    expect(isDerivedCommandId(newId('cmd'))).toBe(false);
  });
});

describe('module command id purposes', () => {
  it('must be prefixed with the module id and declared once', () => {
    expect(() => defineModule({ id: 'purpose-test', commandIdPurposes: ['other.step'] })).toThrow(
      /must be "purpose-test.<name>"/,
    );
    expect(() =>
      defineModule({ id: 'purpose-test', commandIdPurposes: ['purpose-test.Step'] }),
    ).toThrow(/must be "purpose-test.<name>"/);
    expect(() =>
      defineModule({
        id: 'purpose-test',
        commandIdPurposes: ['purpose-test.step', 'purpose-test.step'],
      }),
    ).toThrow(/declared twice/);
    expect(
      defineModule({ id: 'purpose-test', commandIdPurposes: ['purpose-test.step'] })
        .commandIdPurposes,
    ).toEqual(['purpose-test.step']);
  });
});
