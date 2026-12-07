// SPDX-License-Identifier: AGPL-3.0-only

// The example modules' migrations and schemas agree: drizzle-kit generates nothing from each schema
// against its committed snapshot, and a fresh database applies exactly one migration per module.
import { migrationStatus } from '@cophrase/db';
import { createTestPglite } from '@cophrase/db/testing';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { moduleMigrations } from '../src/boot.ts';
import { notesDemoModule } from '../src/modules/notes-demo/index.ts';
import * as notesSchema from '../src/modules/notes-demo/schema.ts';
import { tagsDemoModule } from '../src/modules/tags-demo/index.ts';
import * as tagsSchema from '../src/modules/tags-demo/schema.ts';

const MODULES = [
  { id: 'notes-demo', schemaName: 'notes_demo', schema: notesSchema },
  { id: 'tags-demo', schemaName: 'tags_demo', schema: tagsSchema },
];

async function readJson<T>(id: string, name: string): Promise<T> {
  const url = new URL(`../src/modules/${id}/migrations/meta/${name}`, import.meta.url);
  return JSON.parse(await readFile(url, 'utf8')) as T;
}

describe('example module migrations', () => {
  for (const module of MODULES) {
    it(`${module.id} has one migration, generated from the schema`, async () => {
      const journal = await readJson<{ entries: Array<{ tag: string }> }>(
        module.id,
        '_journal.json',
      );
      expect(journal.entries.map((entry) => entry.tag)).toEqual(['0000_initial']);
      // drizzle-kit's snapshot types do not resolve for the linter, so they pass through as is.
      const snapshot = await readJson<{ id: string }>(module.id, '0000_snapshot.json');
      const current: unknown = generateDrizzleJson(module.schema, snapshot.id, [module.schemaName]);
      expect(await generateMigration(snapshot as never, current as never)).toEqual([]);
    });
  }

  it('applies once per module to a fresh database', async () => {
    const modules = moduleMigrations([notesDemoModule, tagsDemoModule]);
    const handle = await createTestPglite({ modules });
    try {
      const status = await migrationStatus(handle.db, modules);
      for (const id of ['notes-demo', 'tags-demo']) {
        expect(status.find((s) => s.id === id)).toMatchObject({
          applied: 1,
          pending: [],
          changed: [],
        });
      }
    } finally {
      await handle.close();
    }
  });
});
