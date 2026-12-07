// SPDX-License-Identifier: AGPL-3.0-only

import { MigrationError, migrationStatus } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { sql } from 'drizzle-orm';
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { bootServer, moduleMigrations } from '../src/boot.ts';
import { createPostgresEventFanout } from '../src/events-postgres.ts';
import { createLocalEventFanout, type EventFanout, type FanoutMessage } from '../src/events.ts';
import { localIdentity } from '../src/identity.ts';
import { defineModule } from '../src/module.ts';
import { notesDemoModule } from '../src/modules/notes-demo/index.ts';
import { IDENTICON_SIZE, identiconPng } from '../src/modules/notes-demo/png.ts';
import { notes } from '../src/modules/notes-demo/schema.ts';
import { tagsDemoModule } from '../src/modules/tags-demo/index.ts';
import { tags } from '../src/modules/tags-demo/schema.ts';
import { DRIVERS, testConfig } from './helpers.ts';

const rows = <T>(result: unknown) => (result as { rows: T[] }).rows;

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`boot on ${driver.name}`, () => {
    it('migrates modules in dependency order with cross-schema foreign keys', async () => {
      const database = await driver.create({ migrate: false });
      try {
        // Listed in the wrong order on purpose: tags-demo requires notes-demo.
        const server = await bootServer({
          config: testConfig(),
          deployment: 'embedded',
          modules: [tagsDemoModule, notesDemoModule],
          database,
          jobRunner: false,
        });
        expect(server.app.cophrase.modules.map((m) => m.id)).toEqual([
          'platform',
          'notes-demo',
          'tags-demo',
        ]);
        const statuses = await migrationStatus(
          database.db,
          moduleMigrations(server.app.cophrase.modules),
        );
        expect(statuses.map((s) => [s.id, s.pending.length])).toEqual([
          ['core', 0],
          ['notes-demo', 0],
          ['tags-demo', 0],
        ]);
        const tables = rows<{ table_schema: string; table_name: string }>(
          await database.db.execute(
            sql`select table_schema, table_name from information_schema.tables where table_schema in ('notes_demo', 'tags_demo') order by 1`,
          ),
        );
        expect(tables).toEqual([
          { table_schema: 'notes_demo', table_name: 'notes' },
          { table_schema: 'tags_demo', table_name: 'tags' },
        ]);
        // Foreign keys: notes -> public.commands, tags -> notes_demo.notes.
        await expect(
          database.db.insert(notes).values({
            organizationId: server.localIdentity!.organizationId,
            text: 'x',
            revision: 1,
            createdByCommand: newId('cmd'),
          }),
        ).rejects.toThrow();
        await expect(
          database.db.insert(tags).values({
            noteId: newId('dmn'),
            tag: 't',
            organizationId: server.localIdentity!.organizationId,
            revision: 1,
          }),
        ).rejects.toThrow();
        await server.close();
      } finally {
        await database.close();
      }
    });

    it("migrates the identity provider's tables, once, whether or not the caller passes them", async () => {
      for (const given of [[], [notesDemoModule]]) {
        const database = await driver.create({ migrate: false });
        try {
          const local = localIdentity();
          const server = await bootServer({
            config: testConfig(),
            deployment: 'embedded',
            modules: given,
            database,
            jobRunner: false,
            identity: { tables: [notesDemoModule], start: (host) => local.start(host) },
          });
          expect(server.app.cophrase.modules.map((m) => m.id)).toEqual(['platform', 'notes-demo']);
          const statuses = await migrationStatus(
            database.db,
            moduleMigrations(server.app.cophrase.modules),
          );
          expect(statuses.map((s) => [s.id, s.pending.length])).toEqual([
            ['core', 0],
            ['notes-demo', 0],
          ]);
          await server.close();
        } finally {
          await database.close();
        }
      }
    });

    it('refuses to boot when a required module is missing', async () => {
      const database = await driver.create({ migrate: false });
      try {
        await expect(
          bootServer({
            config: testConfig(),
            deployment: 'embedded',
            modules: [tagsDemoModule],
            database,
            jobRunner: false,
          }),
        ).rejects.toThrow(/"tags-demo" requires "notes-demo", which is not loaded/);
      } finally {
        await database.close();
      }
    });

    it("refuses to boot when a module's migrations are missing or not applied", async () => {
      const database = await driver.create({ migrate: false });
      try {
        const broken = defineModule({
          id: 'broken-demo',
          migrations: { schema: 'broken_demo', folder: '/nonexistent/migrations' },
        });
        await expect(
          bootServer({
            config: testConfig(),
            deployment: 'embedded',
            modules: [notesDemoModule, broken],
            database,
            jobRunner: false,
          }),
        ).rejects.toThrow(MigrationError);

        // Core and notes-demo applied, tags-demo not: the boot check names it.
        const first = await bootServer({
          config: testConfig(),
          deployment: 'embedded',
          modules: [notesDemoModule],
          database,
          jobRunner: false,
        });
        await first.close();
        await expect(
          bootServer({
            config: testConfig(),
            deployment: 'embedded',
            modules: [notesDemoModule, tagsDemoModule],
            database,
            migrate: false,
            jobRunner: false,
          }),
        ).rejects.toThrow(/"tags-demo"[\s\S]*pending/);
      } finally {
        await database.close();
      }
    });

    it("starts no job runner when told not to and uses the host's fan-out", async () => {
      const database = await driver.create({ migrate: false });
      const published: FanoutMessage[] = [];
      let closed = false;
      const local = createLocalEventFanout();
      const recording: EventFanout = {
        kind: 'recording',
        publish(message) {
          published.push(message);
          local.publish(message);
        },
        subscribe: (onMessage) => local.subscribe(onMessage),
        close() {
          closed = true;
          return local.close();
        },
      };
      try {
        const server = await bootServer({
          config: testConfig(),
          deployment: 'embedded',
          modules: [notesDemoModule],
          database,
          jobRunner: false,
          eventFanout: () => recording,
        });
        expect(server.jobs).toBeUndefined();
        const received: unknown[] = [];
        const org = server.localIdentity!.organizationId;
        server.app.cophrase.events.subscribe(org, (event) => received.push(event));
        server.app.cophrase.events.publish(org, { type: 'capabilities' });
        expect(received).toEqual([{ type: 'capabilities' }]);
        expect(published).toEqual([{ organizationId: org, event: { type: 'capabilities' } }]);
        await server.close();
        expect(closed).toBe(true);
      } finally {
        await database.close();
      }
    });

    it('refuses to start when the Postgres fan-out cannot listen', async () => {
      const database = await driver.create({ migrate: false });
      try {
        await expect(
          bootServer({
            config: testConfig(),
            eventFanout: ({ log }) =>
              createPostgresEventFanout({
                connectionString: 'postgres://127.0.0.1:1/unused',
                secret: 'x'.repeat(40),
                ...(log ? { log } : {}),
              }),
            deployment: 'embedded',
            database,
            jobRunner: false,
          }),
        ).rejects.toThrow(/ECONNREFUSED|connect/);
      } finally {
        await database.close();
      }
    });

    it('refuses modules outside their deployment and remote without an identity', async () => {
      const database = await driver.create({ migrate: false });
      try {
        const remoteOnly = defineModule({
          id: 'remote-only',
          requires: { deployment: ['remote'] },
        });
        await expect(
          bootServer({
            config: testConfig(),
            deployment: 'embedded',
            modules: [remoteOnly],
            database,
            jobRunner: false,
          }),
        ).rejects.toThrow(/runs only in remote/);
        await expect(
          bootServer({
            config: testConfig(),
            deployment: 'remote',
            database,
            listen: false,
            jobRunner: false,
          }),
        ).rejects.toThrow(/needs an identity provider.*must be allowed by its host/);
        // Never the local identity in production, even where the host allows it.
        await expect(
          bootServer({
            config: { ...testConfig(), NODE_ENV: 'production' },
            allowLocalIdentity: true,
            deployment: 'remote',
            database,
            listen: false,
            jobRunner: false,
          }),
        ).rejects.toThrow(
          /needs an identity provider.*not allowed on a networked server in production/,
        );
      } finally {
        await database.close();
      }
    });
  });
}

describe('identicon PNG', () => {
  it('is a valid, small, deterministic PNG', () => {
    const png = identiconPng('dmn_example');
    expect(png.length).toBeGreaterThan(60);
    expect(png.length).toBeLessThan(1000);
    expect(png.readUInt32BE(16)).toBe(IDENTICON_SIZE);
    expect(png.readUInt32BE(20)).toBe(IDENTICON_SIZE);
    const idatLength = png.readUInt32BE(33);
    expect(png.subarray(37, 41).toString('ascii')).toBe('IDAT');
    const raw = inflateSync(png.subarray(41, 41 + idatLength));
    expect(raw.length).toBe((IDENTICON_SIZE * 3 + 1) * IDENTICON_SIZE);
    expect(identiconPng('dmn_example')).toEqual(png);
    expect(identiconPng('dmn_other')).not.toEqual(png);
  });
});
