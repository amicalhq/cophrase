// SPDX-License-Identifier: AGPL-3.0-only

// The utility process's database runtime against a real PGlite data directory: renderer
// requests run in the interactive lane, quitting writes a final local-data backup, and a
// data directory with a truncated pg_control and relation file is rebuilt from that backup.
import { loadServerConfig } from '@cophrase/config';
import { DEMO_COMMANDS } from '@cophrase/contracts';
import { userSettings, type DataRecovery } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import {
  bootServer,
  createInProcessDispatcher,
  defineModule,
  type InProcessDispatcher,
} from '@cophrase/server';
import notesDemoModule from '@cophrase/server/modules/notes-demo';
import tagsDemoModule from '@cophrase/server/modules/tags-demo';
import { sql } from 'drizzle-orm';
import { mkdtempSync, readdirSync, rmSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openUtilityDatabase, type UtilityDatabase } from './embedded-runtime.ts';

const rows = <T>(result: unknown) => (result as { rows: T[] }).rows;
const silent = { info: () => {}, warn: () => {}, error: () => {} };

const restores: DataRecovery[] = [];
const resyncModule = defineModule({
  id: 'resync-probe',
  localData: {
    tables: [],
    afterRestore: ({ recovery }) => {
      restores.push(recovery);
      // The first run of the hook fails, as a crash would interrupt it.
      return restores.length === 1 ? Promise.reject(new Error('interrupted')) : Promise.resolve();
    },
  },
});
const MODULES = [notesDemoModule, tagsDemoModule, resyncModule];

const roots: string[] = [];
afterEach(() => {
  restores.splice(0);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function start(dataDir: string) {
  const database = await openUtilityDatabase({ dataDir, modules: MODULES, log: silent });
  const server = await bootServer({
    config: loadServerConfig({ NODE_ENV: 'test', DATA_DIR: dataDir }),
    deployment: 'embedded',
    modules: MODULES,
    database: database.handle,
    migrate: false,
    listen: false,
    jobRunner: false,
    logger: false,
  });
  const dispatcher = createInProcessDispatcher(server.app);
  return {
    database,
    server,
    dispatcher,
    async stop() {
      await server.close();
      await database.close();
    },
  };
}

const request = (database: UtilityDatabase, dispatcher: InProcessDispatcher, text: string) =>
  database.interactive(() =>
    dispatcher.request({
      method: 'POST',
      path: '/v1/commands',
      body: { id: newId('cmd'), type: DEMO_COMMANDS.create, payload: { id: newId('dmn'), text } },
    }),
  );

describe('utility database runtime', () => {
  it('serves renderer requests in the interactive lane and rebuilds a damaged directory from the last backup', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cophrase-utility-'));
    roots.push(root);
    const dataDir = join(root, 'pglite');

    const first = await start(dataDir);
    expect(first.database.created).toBe(true);
    expect(first.database.recovery).toBeUndefined();
    const before = first.database.handle.runtime!.scheduler.stats().interactive.operations;
    const created = await request(first.database, first.dispatcher, 'Survives a rebuild');
    expect(created.status).toBe(200);
    // The command's statements ran in the interactive lane (AsyncLocalStorage through inject).
    expect(first.database.handle.runtime!.scheduler.stats().interactive.operations).toBeGreaterThan(
      before,
    );
    const { db } = first.database.handle;
    await db.insert(userSettings).values({
      organizationId: first.server.localIdentity!.organizationId,
      userId: first.server.localIdentity!.userId,
      key: 'appearance.theme',
      value: 'dark',
    });
    const [heap] = rows<{ path: string }>(
      await db.execute(sql`select pg_relation_filepath('notes_demo.notes') as path`),
    );
    // Quitting writes the final backup and checkpoints.
    await first.stop();
    expect(readdirSync(join(root, 'backups'))).toHaveLength(1);

    truncateSync(join(dataDir, 'global', 'pg_control'), 100);
    truncateSync(join(dataDir, heap!.path), 0);

    const second = await start(dataDir);
    try {
      const { recovery } = second.database;
      expect(recovery).toBeDefined();
      expect(recovery!.backup).not.toBeNull();
      expect(readdirSync(root)).toContain(basename(recovery!.corruptDataDir));
      expect(restores).toHaveLength(1);
      // The hook failed, so the recovery stays pending for the next start.
      expect(readdirSync(root)).toContain('pglite.recovery-pending.json');
      // Notes (local-only) and settings came back; the local identity is the same.
      const notes = rows<{ text: string }>(
        await second.database.handle.db.execute(sql`select text from notes_demo.notes`),
      );
      expect(notes).toEqual([{ text: 'Survives a rebuild' }]);
      const settings = await second.database.handle.db.select().from(userSettings);
      expect(settings).toMatchObject([{ key: 'appearance.theme', value: 'dark' }]);
      expect(second.server.localIdentity!.userId).toBe(first.server.localIdentity!.userId);
    } finally {
      await second.stop();
    }
    const third = await start(dataDir);
    try {
      // The hook ran again and completed; the recovery record is gone.
      expect(restores).toHaveLength(2);
      expect(restores[1]!.resumed).toBe(true);
      expect(third.database.recovery?.resumed).toBe(true);
      expect(readdirSync(root)).not.toContain('pglite.recovery-pending.json');
    } finally {
      await third.stop();
    }
    const fourth = await start(dataDir);
    expect(fourth.database.recovery).toBeUndefined();
    expect(restores).toHaveLength(2);
    await fourth.stop();
  }, 120_000);
});
