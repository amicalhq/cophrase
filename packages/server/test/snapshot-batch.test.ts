// SPDX-License-Identifier: AGPL-3.0-only

// `POST /v1/snapshot/batch`: pages answered in request order, each exactly as `GET /v1/snapshot`
// answers it, a failing page failing only its own entry, and the request size limit.
import {
  DEMO_COMMANDS,
  DEMO_NOTE_ENTITY,
  SNAPSHOT_BATCH_MAX,
  SnapshotBatchResponse,
  type SnapshotResponse,
} from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEMO_TAG_ENTITY } from '../src/modules/tags-demo/index.ts';
import {
  DRIVERS,
  createTestApp,
  createTestDatabase,
  getJson,
  sendCommand,
  type TestApp,
} from './helpers.ts';

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`snapshot batch on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let server: TestApp;

    beforeAll(async () => {
      handle = await createTestDatabase(driver);
      server = await createTestApp(handle);
      for (let i = 0; i < 5; i += 1) {
        await sendCommand(server.app, DEMO_COMMANDS.create, { id: newId('dmn'), text: `n${i}` });
      }
    });
    afterAll(async () => {
      await server?.app.close();
      await handle?.close();
    });

    const batch = (requests: unknown[]) =>
      server.app.inject({ method: 'POST', url: '/v1/snapshot/batch', payload: { requests } });

    it('answers each page in order, as the single snapshot route does', async () => {
      const org = server.identity.organizationId;
      const notes = { entity: DEMO_NOTE_ENTITY, scopeType: 'organization', scopeId: org };
      const first = await getJson<SnapshotResponse>(
        server.app,
        `/v1/snapshot?entity=${DEMO_NOTE_ENTITY}&scopeType=organization&scopeId=${org}&limit=2`,
      );
      const response = await batch([
        { ...notes, limit: 2 },
        { entity: DEMO_TAG_ENTITY, scopeType: 'organization', scopeId: org },
        { ...notes, limit: 2, cursor: first.body.cursor },
        { ...notes },
      ]);
      expect(response.statusCode).toBe(200);
      const { results } = SnapshotBatchResponse.parse(response.json());
      expect(results).toHaveLength(4);
      expect(results.every((entry) => entry.ok)).toBe(true);
      const pages = results.map((entry) => (entry.ok ? entry.page : null));
      expect(pages[0]).toEqual(first.body);
      expect(pages[1]!.rows).toEqual([]);
      expect(pages[2]!.rows.map((row) => row.entityId)).not.toContain(first.body.rows[0]!.entityId);
      expect(pages[3]!.rows).toHaveLength(5);
      expect(pages[3]!.hasMore).toBe(false);
      // The second page starts after the first one's cursor.
      expect(pages[2]!.rows[0]!.entityId > first.body.cursor!).toBe(true);
    });

    it('fails only the entries that fail', async () => {
      const org = server.identity.organizationId;
      const response = await batch([
        { entity: 'no_such_entity', scopeType: 'organization', scopeId: org },
        { entity: DEMO_NOTE_ENTITY, scopeType: 'organization', scopeId: newId('org') },
        { entity: DEMO_NOTE_ENTITY, scopeType: 'organization', scopeId: org, limit: 1 },
      ]);
      expect(response.statusCode).toBe(200);
      const { results } = SnapshotBatchResponse.parse(response.json());
      expect(results[0]).toMatchObject({ ok: false, error: { code: 'bad_request' } });
      expect(results[1]).toMatchObject({ ok: false, error: { code: 'forbidden' } });
      expect(results[2]).toMatchObject({ ok: true, page: { hasMore: true } });
      expect(results[2]!.ok && results[2]!.page.rows).toHaveLength(1);
    });

    it('refuses an empty batch and more than the most pages', async () => {
      const org = server.identity.organizationId;
      const page = { entity: DEMO_NOTE_ENTITY, scopeType: 'organization', scopeId: org };
      expect((await batch([])).statusCode).toBe(400);
      const tooMany = await batch(Array.from({ length: SNAPSHOT_BATCH_MAX + 1 }, () => page));
      expect(tooMany.statusCode).toBe(400);
      expect(tooMany.json()).toMatchObject({ code: 'bad_request' });
      const most = await batch(Array.from({ length: SNAPSHOT_BATCH_MAX }, () => page));
      expect(most.statusCode).toBe(200);
      expect(SnapshotBatchResponse.parse(most.json()).results).toHaveLength(SNAPSHOT_BATCH_MAX);
    });
  });
}
