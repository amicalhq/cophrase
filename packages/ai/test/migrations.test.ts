// SPDX-License-Identifier: AGPL-3.0-only

// The ai schema migration applies after core and mail on PGlite and, when TEST_DATABASE_URL is set,
// on Postgres; its constraints hold.
import { migrationStatus, type DatabaseHandle } from '@cophrase/db';
import {
  createTestPglite,
  createTestPostgres,
  testPostgresUrl,
  type TestDatabaseOptions,
} from '@cophrase/db/testing';
import { newId } from '@cophrase/ids';
import mailModule from '@cophrase/mail';
import { moduleMigrations } from '@cophrase/server';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { aiMigrations } from '../src/index.ts';

const DRIVERS = [
  { name: 'pglite', enabled: true, create: createTestPglite },
  { name: 'postgres', enabled: testPostgresUrl() !== undefined, create: createTestPostgres },
] satisfies Array<{
  name: string;
  enabled: boolean;
  create: (options?: TestDatabaseOptions) => Promise<DatabaseHandle>;
}>;

const modules = [...moduleMigrations([mailModule]), aiMigrations];

function rows<T>(result: unknown): T[] {
  return (result as { rows: T[] }).rows;
}

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`ai migrations (${driver.name})`, () => {
    let handle: DatabaseHandle;
    const org = newId('org');
    const user = newId('usr');
    const rule = newId('rul');
    const run = newId('run');

    const exec = (query: ReturnType<typeof sql>) => handle.db.execute(query);
    const refused = async (query: ReturnType<typeof sql> | PromiseLike<unknown>) => {
      const work = 'then' in query ? query : exec(query);
      const outcome = await Promise.resolve(work).then(
        () => 'applied',
        () => 'refused',
      );
      expect(outcome).toBe('refused');
    };

    beforeAll(async () => {
      handle = await driver.create({ modules });
      await exec(sql`
        insert into ai.rules (id, organization_id, owner_type, owner_id, name, position, trigger, steps)
        values (${rule}, ${org}, 'user', ${user}, 'Archive newsletters', 1,
          '{"kind":"mail.received"}'::jsonb, '[{"kind":"archive"}]'::jsonb)`);
      await exec(sql`
        insert into ai.ai_runs (id, organization_id, user_id, initiator, rule_id)
        values (${run}, ${org}, ${user}, ${`automation:${rule}`}, ${rule})`);
    });
    afterAll(async () => {
      await handle?.close();
    });

    it('applies the migrations of core, mail and ai', async () => {
      const status = await migrationStatus(handle.db, modules);
      expect(status.find((s) => s.id === 'ai')).toMatchObject({
        applied: 1,
        pending: [],
        changed: [],
      });
      const tables = rows<{ table_name: string }>(
        await exec(sql`
          select table_name from information_schema.tables
          where table_schema = 'ai' order by table_name`),
      ).map((r) => r.table_name);
      expect(tables).toEqual([
        'ai_briefs',
        'ai_memories',
        'ai_memory_tombstones',
        'ai_output_reports',
        'ai_proposals',
        'ai_providers',
        'ai_run_threads',
        'ai_runs',
        'ai_skills',
        'ai_state',
        'ai_usage',
        'classify_cache',
        'embedding_models',
        'embeddings',
        'rules',
        'webhook_endpoints',
        'webhook_subscriptions',
      ]);
    });

    it("keeps a provider source's row on its workspace without a stored key", async () => {
      await exec(sql`
        insert into ai.ai_providers (id, organization_id, owner_type, owner_id, provider_type, display_name)
        values (${newId('aip')}, ${org}, 'source', ${org}, 'sample', 'Sample AI')`);
      await expect(
        exec(sql`
          insert into ai.ai_providers (id, organization_id, owner_type, owner_id, provider_type, display_name)
          values (${newId('aip')}, ${org}, 'source', ${user}, 'sample', 'Sample AI')`),
      ).rejects.toThrow();
      // Only a source's row takes a type outside the catalog, and only in the id form.
      await expect(
        exec(sql`
          insert into ai.ai_providers (id, organization_id, owner_type, owner_id, provider_type, display_name)
          values (${newId('aip')}, ${org}, 'source', ${org}, 'Sample AI', 'Sample AI')`),
      ).rejects.toThrow();
      await expect(
        exec(sql`
          insert into ai.ai_providers (id, organization_id, owner_type, owner_id, provider_type, display_name)
          values (${newId('aip')}, ${org}, 'organization', ${org}, 'sample', 'Sample AI')`),
      ).rejects.toThrow();
    });

    it('takes a pause reason a provider source gives, in the id form', async () => {
      await exec(sql`
        insert into ai.ai_state (organization_id, user_id, paused_reason)
        values (${org}, ${newId('usr')}, 'sample_limit')`);
      await expect(
        exec(sql`
          insert into ai.ai_state (organization_id, user_id, paused_reason)
          values (${org}, ${newId('usr')}, 'Sample limit')`),
      ).rejects.toThrow();
    });

    it('needs a base URL for OpenAI-compatible providers and checks values', async () => {
      await exec(sql`
        insert into ai.ai_providers (id, organization_id, owner_type, owner_id, provider_type, display_name)
        values (${newId('aip')}, ${org}, 'user', ${user}, 'anthropic', 'Hosted')`);
      await exec(sql`
        insert into ai.ai_providers (id, organization_id, owner_type, owner_id, provider_type, display_name, base_url)
        values (${newId('aip')}, ${org}, 'user', ${user}, 'openai_compatible', 'Local', 'http://localhost:11434/v1')`);
      await refused(sql`
        insert into ai.ai_providers (id, organization_id, owner_type, owner_id, provider_type, display_name)
        values (${newId('aip')}, ${org}, 'user', ${user}, 'openai_compatible', 'No URL')`);
      await refused(sql`
        insert into ai.ai_providers (id, organization_id, owner_type, owner_id, provider_type, display_name)
        values (${newId('aip')}, ${org}, 'user', ${user}, 'gemini', 'Unknown')`);
      await refused(sql`
        insert into ai.ai_providers (id, organization_id, owner_type, owner_id, provider_type, display_name)
        values (${newId('skl')}, ${org}, 'user', ${user}, 'openai', 'Wrong prefix')`);
    });

    it('keeps one override per built-in skill and owner', async () => {
      const insert = () =>
        exec(sql`
          insert into ai.ai_skills (id, organization_id, owner_type, owner_id, key, name)
          values (${newId('skl')}, ${org}, 'user', ${user}, 'summarize', 'Summarize')`);
      await insert();
      await refused(insert());
    });

    it('checks run initiators and states', async () => {
      await exec(sql`
        insert into ai.ai_runs (id, organization_id, user_id, initiator, state)
        values (${newId('run')}, ${org}, ${user}, 'labeling', 'succeeded')`);
      await refused(sql`
        insert into ai.ai_runs (id, organization_id, user_id, initiator)
        values (${newId('run')}, ${org}, ${user}, 'automation:nope')`);
      await refused(sql`
        insert into ai.ai_runs (id, organization_id, user_id, initiator, state)
        values (${newId('run')}, ${org}, ${user}, 'user', 'paused')`);
    });

    it('allows one pending proposal per automation, thread and action', async () => {
      const thread = newId('thr');
      const insert = (state: string) =>
        exec(sql`
          insert into ai.ai_proposals (id, organization_id, run_id, rule_id, user_id, action, action_hash, target_thread_id, state, expires_at)
          values (${newId('prp')}, ${org}, ${run}, ${rule}, ${user}, '{"kind":"command"}'::jsonb, 'h1', ${thread}, ${state}, now() + interval '7 days')`);
      await insert('pending');
      await refused(insert('pending'));
      await insert('rejected');
      await insert('rejected');
    });

    it('records usage and keeps it when the run is pruned', async () => {
      const prunable = newId('run');
      await exec(sql`
        insert into ai.ai_runs (id, organization_id, user_id, initiator)
        values (${prunable}, ${org}, ${user}, 'user')`);
      await exec(sql`
        insert into ai.ai_usage (id, organization_id, run_id, user_id, tier, kind, model, input_tokens, output_tokens, outcome)
        values (${newId('aiu')}, ${org}, ${prunable}, ${user}, 'classify', 'live', 'small-1', 3770, 50, 'ok')`);
      await refused(sql`
        insert into ai.ai_usage (id, organization_id, user_id, tier, kind, model, outcome)
        values (${newId('aiu')}, ${org}, ${user}, 'classify', 'free', 'small-1', 'ok')`);
      await exec(sql`delete from ai.ai_runs where organization_id = ${org} and id = ${prunable}`);
      const left = rows<{ run_id: string | null }>(
        await exec(sql`
          select run_id from ai.ai_usage where organization_id = ${org} and model = 'small-1'`),
      );
      expect(left).toEqual([{ run_id: null }]);
    });

    it('bounds classify cache probabilities and AI pause reasons', async () => {
      const label = newId('lbl');
      await exec(sql`
        insert into mail.labels (id, organization_id, owner_type, owner_id, source, type, name)
        values (${label}, ${org}, 'user', ${user}, 'app', 'user', 'Receipts')`);
      await exec(sql`
        insert into ai.classify_cache (organization_id, content_hash, label_id, definition_hash, model, p)
        values (${org}, 'c1', ${label}, 'd1', 'small-1', 0.91)`);
      await refused(sql`
        insert into ai.classify_cache (organization_id, content_hash, label_id, definition_hash, model, p)
        values (${org}, 'c2', ${label}, 'd1', 'small-1', 1.2)`);
      await exec(sql`
        insert into ai.ai_state (organization_id, user_id, paused_reason, paused_since)
        values (${org}, ${user}, 'daily_ceiling', now())`);
      await refused(sql`
        insert into ai.ai_state (organization_id, user_id, paused_reason)
        values (${org}, ${newId('usr')}, 'Sample limit')`);
    });
  });
}
