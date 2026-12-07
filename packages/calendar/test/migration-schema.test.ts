// SPDX-License-Identifier: AGPL-3.0-only

// The calendar migration and the schema agree: drizzle-kit generates nothing from the schema against
// the committed snapshot, and a fresh database applies exactly one calendar migration.
import { migrationStatus } from '@cophrase/db';
import { createTestPglite } from '@cophrase/db/testing';
import mailModule from '@cophrase/mail';
import { moduleMigrations } from '@cophrase/server';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { calendarMigrations } from '../src/index.ts';
import * as schema from '../src/schema.ts';

const META = new URL('../src/migrations/meta/', import.meta.url);

async function readJson<T>(name: string): Promise<T> {
  return JSON.parse(await readFile(new URL(name, META), 'utf8')) as T;
}

describe('calendar migration', () => {
  it('has one migration, generated from the schema', async () => {
    const journal = await readJson<{ entries: Array<{ tag: string }> }>('_journal.json');
    expect(journal.entries.map((entry) => entry.tag)).toEqual(['0000_initial']);
    // drizzle-kit's snapshot types do not resolve for the linter, so they pass through as is.
    const snapshot = await readJson<{ id: string }>('0000_snapshot.json');
    const current: unknown = generateDrizzleJson(schema, snapshot.id, ['calendar']);
    expect(await generateMigration(snapshot as never, current as never)).toEqual([]);
  });

  it('applies once to a fresh database', async () => {
    const modules = [...moduleMigrations([mailModule]), calendarMigrations];
    const handle = await createTestPglite({ modules });
    try {
      const status = await migrationStatus(handle.db, modules);
      expect(status.find((s) => s.id === 'calendar')).toMatchObject({
        applied: 1,
        pending: [],
        changed: [],
      });
    } finally {
      await handle.close();
    }
  });
});
