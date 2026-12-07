// SPDX-License-Identifier: AGPL-3.0-only

import {
  DEMO_COMMANDS,
  DEMO_NOTE_ENTITY,
  CapabilitiesResponse,
  ChangesResponse,
  CommandResponse,
  SessionResponse,
  SnapshotResponse,
  type Change,
  type DemoNote,
} from '@cophrase/contracts';
import { appendChanges, pruneChanges, type DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { notes } from '../src/modules/notes-demo/schema.ts';
import { DEMO_TAG_COMMANDS, DEMO_TAG_ENTITY } from '../src/modules/tags-demo/index.ts';
import { defineModule } from '../src/module.ts';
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

async function createNote(app: FastifyInstance, text = 'hello') {
  const id = newId('dmn');
  const { status, body } = await sendCommand(app, DEMO_COMMANDS.create, { id, text });
  expect(status).toBe(200);
  expect(body.status).toBe('applied');
  return { id, response: body };
}

async function allChanges(app: FastifyInstance, cursor = '0'): Promise<Change[]> {
  const collected: Change[] = [];
  let next = cursor;
  for (;;) {
    const { status, body } = await getJson<ChangesResponse>(
      app,
      `/v1/changes?cursor=${next}&limit=50`,
    );
    expect(status).toBe(200);
    ChangesResponse.parse(body);
    collected.push(...body.changes);
    next = body.cursor;
    if (!body.hasMore) return collected;
  }
}

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`server API on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let server: TestApp;
    let app: FastifyInstance;

    beforeAll(async () => {
      handle = await createTestDatabase(driver);
      server = await createTestApp(handle);
      app = server.app;
    });
    afterAll(async () => {
      await app?.close();
      await handle?.close();
    });

    it('reports capabilities after the adjustCapabilities hook', async () => {
      const { status, body } = await getJson<CapabilitiesResponse>(app, '/v1/capabilities');
      expect(status).toBe(200);
      expect(CapabilitiesResponse.parse(body)).toEqual({
        apiVersion: 1,
        minClientVersion: 1,
        deployment: 'embedded',
        capabilities: { demoNotes: { version: 1 }, demoTags: { version: 1 } },
        features: { mailLinkGmail: true, mailLinkOutlook: true },
      });

      const adjusting = defineModule({
        id: 'sample-adjust',
        capabilities: { sample: { version: 1 } },
        adjustCapabilities: (_ctx, capabilities) => ({
          ...capabilities,
          sample: { ...capabilities.sample!, enabled: false, reason: 'sample_off' },
        }),
      });
      const other = await createTestApp(handle, {
        identity: server.identity,
        modules: [...DEMO_MODULES, adjusting],
      });
      const result = await getJson<CapabilitiesResponse>(other.app, '/v1/capabilities');
      expect(result.body.capabilities.sample).toEqual({
        version: 1,
        enabled: false,
        reason: 'sample_off',
      });
      await other.app.close();
    });

    it('returns the session with the readable scopes', async () => {
      const { status, body } = await getJson<SessionResponse>(app, '/v1/session');
      expect(status).toBe(200);
      expect(SessionResponse.parse(body)).toEqual({
        user: {
          id: server.identity.userId,
          name: 'Local user',
          email: 'local-user@cophrase.invalid',
        },
        organization: {
          id: server.identity.organizationId,
          name: 'Local workspace',
          slug: 'cophrase-local',
        },
        scopes: [
          { type: 'user', id: server.identity.userId },
          { type: 'organization', id: server.identity.organizationId },
        ],
      });
    });

    it('applies a command once and replays it for the same id', async () => {
      const id = newId('cmd');
      const noteId = newId('dmn');
      const first = await sendCommand(app, DEMO_COMMANDS.create, { id: noteId, text: 'a' }, { id });
      expect(first.status).toBe(200);
      const parsed = CommandResponse.parse(first.body);
      expect(parsed).toMatchObject({ id, status: 'applied', result: { id: noteId, revision: 1 } });
      expect(first.body.status === 'applied' && first.body.seq).toMatch(/^\d+$/);

      // Key order does not matter for the payload hash.
      const again = await sendCommand(app, DEMO_COMMANDS.create, { text: 'a', id: noteId }, { id });
      expect(again).toEqual(first);
      const rows = (await handle.db.select().from(notes)).filter((note) => note.id === noteId);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.createdByCommand).toBe(id);
      const changes = (await allChanges(app)).filter((change) => change.entityId === noteId);
      expect(changes).toHaveLength(1);
      expect(changes[0]).toMatchObject({
        commandId: id,
        actor: `user:${server.identity.userId}`,
        scopeType: 'organization',
        scopeId: server.identity.organizationId,
        op: 'upsert',
        revision: 1,
      });
    });

    it('rejects a reused id with a different payload or type', async () => {
      const id = newId('cmd');
      const noteId = newId('dmn');
      await sendCommand(app, DEMO_COMMANDS.create, { id: noteId, text: 'a' }, { id });
      const mismatch = await sendCommand(
        app,
        DEMO_COMMANDS.create,
        { id: noteId, text: 'b' },
        { id },
      );
      expect(mismatch.status).toBe(409);
      expect(mismatch.body).toMatchObject({ code: 'idempotency_mismatch' });
      const otherType = await sendCommand(
        app,
        DEMO_COMMANDS.update,
        { id: noteId, text: 'a' },
        { id },
      );
      expect(otherType.body).toMatchObject({ code: 'idempotency_mismatch' });
    });

    it('rejects an update with a stale expectedRevision and stores the rejection', async () => {
      const { id: noteId } = await createNote(app);
      const updated = await sendCommand(
        app,
        DEMO_COMMANDS.update,
        { id: noteId, text: 'v2' },
        { expectedRevision: 1 },
      );
      expect(updated.body).toMatchObject({
        status: 'applied',
        result: { revision: 2, text: 'v2' },
      });

      const staleId = newId('cmd');
      const stale = await sendCommand(
        app,
        DEMO_COMMANDS.update,
        { id: noteId, text: 'v3' },
        { id: staleId, expectedRevision: 1 },
      );
      expect(stale.status).toBe(200);
      expect(CommandResponse.parse(stale.body)).toEqual({
        id: staleId,
        status: 'rejected',
        error: {
          code: 'revision_mismatch',
          message: expect.any(String) as string,
          details: { id: noteId, expectedRevision: 1, currentRevision: 2 },
        },
      });
      const replayed = await sendCommand(
        app,
        DEMO_COMMANDS.update,
        { id: noteId, text: 'v3' },
        { id: staleId, expectedRevision: 1 },
      );
      expect(replayed).toEqual(stale);
      const changes = (await allChanges(app)).filter((change) => change.entityId === noteId);
      expect(changes.map((change) => change.revision)).toEqual([1, 2]);
    });

    it('writes deletes with the next revision and never reuses a deleted id', async () => {
      const { id: noteId } = await createNote(app);
      await sendCommand(app, DEMO_COMMANDS.update, { id: noteId, text: 'v2' });
      const deleted = await sendCommand(app, DEMO_COMMANDS.delete, { id: noteId });
      expect(deleted.body).toMatchObject({
        status: 'applied',
        result: { id: noteId, revision: 3 },
      });
      const changes = (await allChanges(app)).filter((change) => change.entityId === noteId);
      expect(changes.map(({ op, revision }) => ({ op, revision }))).toEqual([
        { op: 'upsert', revision: 1 },
        { op: 'upsert', revision: 2 },
        { op: 'delete', revision: 3 },
      ]);
      expect(changes[2]!.data).toBeUndefined();
      expect((changes[1]!.data as DemoNote).text).toBe('v2');

      const again = await sendCommand(app, DEMO_COMMANDS.delete, { id: noteId });
      expect(again.body).toMatchObject({ status: 'rejected', error: { code: 'not_found' } });
      const recreate = await sendCommand(app, DEMO_COMMANDS.create, { id: noteId, text: 'x' });
      expect(recreate.body).toMatchObject({ status: 'rejected', error: { code: 'conflict' } });
    });

    it('increments tag revisions across remove and re-add, with cross-schema keys', async () => {
      const { id: noteId } = await createNote(app);
      const add = await sendCommand(app, DEMO_TAG_COMMANDS.add, { noteId, tag: 'red' });
      expect(add.body).toMatchObject({ status: 'applied', result: { revision: 1 } });
      const remove = await sendCommand(app, DEMO_TAG_COMMANDS.remove, { noteId, tag: 'red' });
      expect(remove.body).toMatchObject({ status: 'applied', result: { revision: 2 } });
      const readd = await sendCommand(app, DEMO_TAG_COMMANDS.add, { noteId, tag: 'red' });
      expect(readd.body).toMatchObject({ status: 'applied', result: { revision: 3 } });
      const changes = (await allChanges(app)).filter((c) => c.entityId === `${noteId}:red`);
      expect(changes.map(({ op, revision }) => ({ op, revision }))).toEqual([
        { op: 'upsert', revision: 1 },
        { op: 'delete', revision: 2 },
        { op: 'upsert', revision: 3 },
      ]);
      const missing = await sendCommand(app, DEMO_TAG_COMMANDS.add, {
        noteId: newId('dmn'),
        tag: 'red',
      });
      expect(missing.body).toMatchObject({ status: 'rejected', error: { code: 'not_found' } });
    });

    it('filters the feed by entity (comma-separated)', async () => {
      const { id: noteId } = await createNote(app, 'filtered');
      await sendCommand(app, DEMO_TAG_COMMANDS.add, { noteId, tag: 'blue' });
      const start = (await allChanges(app)).at(-3)?.seq ?? '0';
      const notesOnly = await getJson<ChangesResponse>(
        app,
        `/v1/changes?cursor=${start}&entity=${DEMO_NOTE_ENTITY}`,
      );
      expect(notesOnly.status).toBe(200);
      expect(notesOnly.body.changes.every((c) => c.entity === DEMO_NOTE_ENTITY)).toBe(true);
      expect(notesOnly.body.changes.map((c) => c.entityId)).toContain(noteId);
      const tagsOnly = await getJson<ChangesResponse>(
        app,
        `/v1/changes?cursor=${start}&entity=${DEMO_TAG_ENTITY}`,
      );
      expect(tagsOnly.body.changes.map((c) => c.entityId)).toEqual([`${noteId}:blue`]);
      const both = await getJson<ChangesResponse>(
        app,
        `/v1/changes?cursor=${start}&entity=${DEMO_NOTE_ENTITY},%20${DEMO_TAG_ENTITY}`,
      );
      expect(both.body.changes.map((c) => c.entityId)).toEqual(
        expect.arrayContaining([noteId, `${noteId}:blue`]),
      );
      const unfiltered = await getJson<ChangesResponse>(app, `/v1/changes?cursor=${start}&entity=`);
      expect(unfiltered.body.changes.length).toBeGreaterThanOrEqual(both.body.changes.length);
    });

    it('answers request errors as { code, message }', async () => {
      const unknown = await sendCommand(app, 'nothing.here', {});
      expect(unknown.status).toBe(400);
      expect(unknown.body).toMatchObject({
        code: 'bad_request',
        message: expect.any(String) as string,
      });
      const invalid = await sendCommand(app, DEMO_COMMANDS.create, { id: 'nope', text: '' });
      expect(invalid.status).toBe(400);
      expect(invalid.body).toMatchObject({
        code: 'bad_request',
        details: { issues: expect.any(Array) as unknown[] },
      });
      const notFound = await getJson(app, '/v1/nothing');
      expect(notFound).toEqual({
        status: 404,
        body: { code: 'not_found', message: expect.any(String) as string },
      });
      const badCursor = await getJson(app, '/v1/changes?cursor=abc');
      expect(badCursor.body).toMatchObject({ code: 'bad_request' });
    });

    it("filters changes by scope: no other organization's or user's changes", async () => {
      const other = await createIdentity(handle);
      const otherApp = await createTestApp(handle, { identity: other });
      const colleague = await createIdentity(handle, {
        organizationId: server.identity.organizationId,
      });
      const colleagueApp = await createTestApp(handle, { identity: colleague });
      try {
        const { id: mine } = await createNote(app, 'mine');
        const { id: theirs } = await createNote(otherApp.app, 'theirs');
        const privateNote = newId('dmn');
        await handle.db.transaction((tx) =>
          appendChanges(tx, server.identity.organizationId, [
            {
              scopeType: 'user',
              scopeId: server.identity.userId,
              entity: 'private_thing',
              entityId: privateNote,
              op: 'upsert',
              revision: 1,
              actor: 'system:test',
              data: {},
            },
          ]),
        );
        const visibleToMe = (await allChanges(app)).map((c) => c.entityId);
        expect(visibleToMe).toContain(mine);
        expect(visibleToMe).toContain(privateNote);
        expect(visibleToMe).not.toContain(theirs);
        const visibleToOther = (await allChanges(otherApp.app)).map((c) => c.entityId);
        expect(visibleToOther).toEqual([theirs]);
        const visibleToColleague = (await allChanges(colleagueApp.app)).map((c) => c.entityId);
        expect(visibleToColleague).toContain(mine);
        expect(visibleToColleague).not.toContain(privateNote);

        const forbidden = await getJson(
          otherApp.app,
          `/v1/snapshot?entity=${DEMO_NOTE_ENTITY}&scopeType=organization&scopeId=${server.identity.organizationId}`,
        );
        expect(forbidden).toMatchObject({ status: 403, body: { code: 'forbidden' } });
      } finally {
        await otherApp.app.close();
        await colleagueApp.app.close();
      }
    });

    it('bootstraps from a snapshot and follows the feed from the watermark', async () => {
      const identity = await createIdentity(handle);
      const { app: fresh } = await createTestApp(handle, { identity });
      try {
        const created: string[] = [];
        for (let i = 0; i < 5; i += 1) created.push((await createNote(fresh, `n${i}`)).id);

        // Page through the snapshot two rows at a time; keep the lowest watermark.
        const state = new Map<string, { revision: number; data: unknown }>();
        let cursor: string | undefined;
        let watermark: bigint | undefined;
        let pages = 0;
        do {
          const { status, body } = await getJson<SnapshotResponse>(
            fresh,
            `/v1/snapshot?entity=${DEMO_NOTE_ENTITY}&scopeType=organization&scopeId=${identity.organizationId}&limit=2${cursor ? `&cursor=${cursor}` : ''}`,
          );
          expect(status).toBe(200);
          SnapshotResponse.parse(body);
          for (const row of body.rows) state.set(row.entityId, row);
          const mark = BigInt(body.watermark);
          watermark = watermark === undefined || mark < watermark ? mark : watermark;
          cursor = body.cursor;
          pages += 1;
          if (pages === 1) {
            // Writes between pages: the feed from the lowest watermark covers them.
            await sendCommand(fresh, DEMO_COMMANDS.update, { id: created[0], text: 'edited' });
            await sendCommand(fresh, DEMO_COMMANDS.delete, { id: created[4] });
            await createNote(fresh, 'late');
          }
          if (!body.hasMore) break;
        } while (cursor);
        expect(pages).toBeGreaterThan(1);

        for (const change of await allChanges(fresh, String(watermark))) {
          const current = state.get(change.entityId);
          if (current && current.revision >= change.revision) continue;
          if (change.op === 'delete')
            state.set(change.entityId, { revision: change.revision, data: null });
          else state.set(change.entityId, { revision: change.revision, data: change.data });
        }
        const live = [...state.entries()]
          .filter(([, row]) => row.data !== null)
          .map(([id, row]) => ({ id, text: (row.data as DemoNote).text }));

        const final = await getJson<SnapshotResponse>(
          fresh,
          `/v1/snapshot?entity=${DEMO_NOTE_ENTITY}&scopeType=organization&scopeId=${identity.organizationId}`,
        );
        expect(live.sort((a, b) => a.id.localeCompare(b.id))).toEqual(
          final.body.rows.map((row) => ({ id: row.entityId, text: (row.data as DemoNote).text })),
        );
        expect(live.find((note) => note.id === created[0])?.text).toBe('edited');
        expect(live.some((note) => note.id === created[4])).toBe(false);
      } finally {
        await fresh.close();
      }
    });

    it('answers 410 cursor_expired below pruned_through_seq', async () => {
      const identity = await createIdentity(handle);
      const { app: tenant } = await createTestApp(handle, { identity });
      try {
        await createNote(tenant, 'old');
        const { response } = await createNote(tenant, 'old too');
        const pruned = await pruneChanges(handle.db, new Date(Date.now() + 60_000));
        const mine = pruned.find((result) => result.organizationId === identity.organizationId);
        expect(mine?.prunedThroughSeq).toBe(response.status === 'applied' ? response.seq : '');

        const expired = await getJson(tenant, '/v1/changes?cursor=0');
        expect(expired).toEqual({
          status: 410,
          body: {
            code: 'cursor_expired',
            message: expect.any(String) as string,
            details: { prunedThroughSeq: mine!.prunedThroughSeq },
          },
        });
        const fromPruned = await getJson<ChangesResponse>(
          tenant,
          `/v1/changes?cursor=${mine!.prunedThroughSeq}`,
        );
        expect(fromPruned.status).toBe(200);
        expect(fromPruned.body.changes).toEqual([]);
        // A fresh snapshot's watermark is a valid cursor again.
        const snapshot = await getJson<SnapshotResponse>(
          tenant,
          `/v1/snapshot?entity=${DEMO_NOTE_ENTITY}&scopeType=organization&scopeId=${identity.organizationId}`,
        );
        expect(snapshot.body.rows).toHaveLength(2);
        expect(snapshot.body.watermark).toBe(mine!.prunedThroughSeq);
      } finally {
        await tenant.close();
      }
    });

    it('serves the example blob as a deterministic PNG', async () => {
      const first = await app.inject({ method: 'GET', url: '/v1/demo/blobs/abc_123' });
      expect(first.statusCode).toBe(200);
      expect(first.headers['content-type']).toBe('image/png');
      expect(first.rawPayload.subarray(0, 8)).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );
      const again = await app.inject({ method: 'GET', url: '/v1/demo/blobs/abc_123' });
      expect(again.rawPayload).toEqual(first.rawPayload);
      const other = await app.inject({ method: 'GET', url: '/v1/demo/blobs/xyz' });
      expect(other.rawPayload).not.toEqual(first.rawPayload);
      const invalid = await app.inject({ method: 'GET', url: '/v1/demo/blobs/a.b' });
      expect(invalid.statusCode).toBe(404);
    });
  });
}
