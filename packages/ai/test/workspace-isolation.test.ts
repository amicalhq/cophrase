// SPDX-License-Identifier: AGPL-3.0-only

// Several workspaces per server: one person in two workspaces. Their AI data in workspace A (a
// provider, a memory) never shows while a request acts in workspace B (the context the
// `X-CoPhrase-Workspace` header resolves to), even through scopes that name the person rather
// than the workspace; and commands in B can't change A's rows by id.
import { loadServerConfig } from '@cophrase/config';
import { AI_COMMANDS, AI_ENTITIES, type Change, type CommandResponse } from '@cophrase/contracts';
import { type DatabaseHandle, members, organizations } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import mailModule from '@cophrase/mail';
import { createServer, localServerIdentity } from '@cophrase/server';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { aiMemories } from '../src/schema.ts';
import { createAiDatabase, createHarness, DRIVERS, type Harness } from './helpers.ts';

type FastifyInstance = Harness['app'];

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`AI across workspaces on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let inB: FastifyInstance;
    const memoryId = newId('amr');

    beforeAll(async () => {
      handle = await createAiDatabase(driver);
      h = await createHarness(handle);
      const team = newId('org');
      await handle.db
        .insert(organizations)
        .values({ id: team, name: 'Team', slug: team, createdAt: new Date() });
      await handle.db.insert(members).values({
        id: newId('mem'),
        organizationId: team,
        userId: h.identity.userId,
        role: 'member',
        createdAt: new Date(),
      });
      const serverConfig = loadServerConfig({ NODE_ENV: 'test' });
      inB = await createServer({
        config: serverConfig,
        db: handle.db,
        modules: [mailModule, h.ai.module],
        deployment: 'embedded',
        serverIdentity: localServerIdentity(
          'embedded',
          {},
          {
            userId: h.identity.userId,
            organizationId: team,
          },
        ),
      });
      await h.addProvider();
      const added = await h.command(AI_COMMANDS.addMemory, {
        id: memoryId,
        text: 'Prefers short replies',
      });
      expect(added.status).toBe('applied');
    });
    afterAll(async () => {
      await inB?.close();
      await h?.close();
      await handle?.close();
    });

    const get = async (app: FastifyInstance, url: string) => {
      const response = await app.inject({ method: 'GET', url });
      return { status: response.statusCode, body: response.json<Record<string, unknown>>() };
    };

    it('serves the person’s rows in their own workspace', async () => {
      const snapshot = await get(
        h.app,
        `/v1/snapshot?entity=${AI_ENTITIES.aiMemory}&scopeType=user&scopeId=${h.identity.userId}`,
      );
      expect(JSON.stringify(snapshot.body)).toContain('Prefers short replies');
    });

    it('serves none of them in the other workspace, even in the person’s own scope', async () => {
      for (const entity of [AI_ENTITIES.aiMemory, AI_ENTITIES.aiProvider]) {
        const snapshot = await get(
          inB,
          `/v1/snapshot?entity=${entity}&scopeType=user&scopeId=${h.identity.userId}`,
        );
        expect(snapshot.status).toBe(200);
        expect(snapshot.body.rows).toEqual([]);
      }
      const feed = await get(inB, '/v1/changes?limit=1000');
      const changes = feed.body.changes as Change[];
      expect(
        changes.filter((change) =>
          [AI_ENTITIES.aiMemory, AI_ENTITIES.aiProvider].includes(change.entity as never),
        ),
      ).toEqual([]);
    });

    it('refuses changing the first workspace’s rows from the other', async () => {
      const response = await inB.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: { id: newId('cmd'), type: AI_COMMANDS.deleteMemory, payload: { id: memoryId } },
      });
      expect(response.json<CommandResponse>().status).toBe('rejected');
      const [row] = await handle.db.select().from(aiMemories).where(eq(aiMemories.id, memoryId));
      expect(row?.text).toBe('Prefers short replies');
    });
  });
}
