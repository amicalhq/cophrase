// SPDX-License-Identifier: AGPL-3.0-only

// ai schema constraints on PGlite and, when TEST_DATABASE_URL is set, on Postgres: custom skill
// rows, run tasks and the indexing initiator, proposals without a rule, embedding usage,
// meeting-prep briefs, memories, the embedding model and embeddings (cascades with their model,
// message and mailbox; no HNSW index yet), and webhook endpoints.
import type { DatabaseHandle } from '@cophrase/db';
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

/** A pgvector literal of `dimensions` values. */
function vec(dimensions = 768, value = 0.01): string {
  return `[${new Array(dimensions).fill(value).join(',')}]`;
}

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`ai schema constraints (${driver.name})`, () => {
    let handle: DatabaseHandle;
    const org = newId('org');
    const user = newId('usr');
    const rule = newId('rul');
    const run = newId('run');
    const provider = newId('aip');
    const mailbox = newId('mbx');
    const thread = newId('thr');

    const exec = (query: ReturnType<typeof sql>) => handle.db.execute(query);
    const refused = async (query: ReturnType<typeof sql> | PromiseLike<unknown>) => {
      const work = 'then' in query ? query : exec(query);
      const outcome = await Promise.resolve(work).then(
        () => 'applied',
        () => 'refused',
      );
      expect(outcome).toBe('refused');
    };
    const count = async (query: ReturnType<typeof sql>) =>
      Number(rows<{ n: number | string }>(await exec(query))[0]!.n);

    const insertMessage = async (id = newId('msg'), box = mailbox, providerId = id) => {
      await exec(sql`
        insert into mail.messages (id, organization_id, mailbox_id, thread_id, provider_message_id, provider_thread_id, addresses, internal_date)
        values (${id}, ${org}, ${box}, ${box === mailbox ? thread : null}, ${providerId}, 't1', '{}'::jsonb, now())`);
      return id;
    };
    const insertModel = async (owner = user) => {
      const id = newId('emd');
      await exec(sql`
        insert into ai.embedding_models (id, organization_id, user_id, provider_id, model)
        values (${id}, ${org}, ${owner}, ${provider}, 'nomic-embed-text')`);
      return id;
    };
    const insertEmbedding = (
      model: string,
      message: string,
      chunk = 0,
      box = mailbox,
      vector = vec(),
    ) =>
      exec(sql`
        insert into ai.embeddings (organization_id, model_id, message_id, chunk, mailbox_id, user_id, content_hash, embedding)
        values (${org}, ${model}, ${message}, ${chunk}, ${box}, ${user}, 'h', ${vector}::vector)`);
    const insertSecret = async () => {
      const id = newId('sec');
      await exec(sql`
        insert into public.secrets (id, organization_id, owner, kind, ciphertext, key_version)
        values (${id}, ${org}, ${user}, 'ai.webhook_signing', '\\x00'::bytea, 1)`);
      return id;
    };

    beforeAll(async () => {
      handle = await driver.create({ modules });
      await exec(sql`
        insert into ai.rules (id, organization_id, owner_type, owner_id, name, position, trigger, steps)
        values (${rule}, ${org}, 'user', ${user}, 'Archive newsletters', 1,
          '{"kind":"mail.received"}'::jsonb, '[{"kind":"archive"}]'::jsonb)`);
      await exec(sql`
        insert into ai.ai_runs (id, organization_id, user_id, initiator)
        values (${run}, ${org}, ${user}, 'user')`);
      await exec(sql`
        insert into ai.ai_providers (id, organization_id, owner_type, owner_id, provider_type, display_name)
        values (${provider}, ${org}, 'user', ${user}, 'openai', 'Hosted')`);
      await exec(sql`
        insert into mail.mailboxes (id, organization_id, owner_type, provider, address, capabilities, auth_method)
        values (${mailbox}, ${org}, 'organization', 'gmail', 'me@example.com', '{}'::jsonb, 'oauth')`);
      await exec(sql`
        insert into mail.threads (id, organization_id, mailbox_id, provider_thread_id, subject, last_message_at)
        values (${thread}, ${org}, ${mailbox}, 't1', 'Hi', now())`);
    });
    afterAll(async () => {
      await handle?.close();
    });

    it('keeps overrides and custom skills apart, slugs unique per owner', async () => {
      const custom = (slug: string | null, extra = sql``) =>
        exec(sql`
          insert into ai.ai_skills (id, organization_id, owner_type, owner_id, slug, origin, name, prompt)
          values (${newId('skl')}, ${org}, 'user', ${user}, ${slug}, 'own', 'Mine', 'Do it') ${extra}`);
      await custom('weekly_digest');
      await refused(custom('weekly_digest'));
      await exec(sql`
        insert into ai.ai_skills (id, organization_id, owner_type, owner_id, slug, origin, name, prompt)
        values (${newId('skl')}, ${org}, 'user', ${newId('usr')}, 'weekly_digest', 'own', 'Theirs', 'Do it')`);
      // An override: key set, origin defaults to `override`.
      await exec(sql`
        insert into ai.ai_skills (id, organization_id, owner_type, owner_id, key, name)
        values (${newId('skl')}, ${org}, 'user', ${user}, 'rewrite', 'Rewrite')`);
      for (const bad of [
        // Neither key nor slug; both; a custom row marked as an override; a bad slug.
        sql`insert into ai.ai_skills (id, organization_id, owner_type, owner_id, origin, name) values (${newId('skl')}, ${org}, 'user', ${user}, 'own', 'x')`,
        sql`insert into ai.ai_skills (id, organization_id, owner_type, owner_id, key, slug, name) values (${newId('skl')}, ${org}, 'user', ${user}, 'ask', 'my_ask', 'x')`,
        sql`insert into ai.ai_skills (id, organization_id, owner_type, owner_id, slug, name) values (${newId('skl')}, ${org}, 'user', ${user}, 'implicit', 'x')`,
        sql`insert into ai.ai_skills (id, organization_id, owner_type, owner_id, slug, origin, name) values (${newId('skl')}, ${org}, 'user', ${user}, 'Bad-Slug', 'own', 'x')`,
        sql`insert into ai.ai_skills (id, organization_id, owner_type, owner_id, slug, origin, name) values (${newId('skl')}, ${org}, 'user', ${user}, 'pasted', 'copied', 'x')`,
        sql`insert into ai.ai_skills (id, organization_id, owner_type, owner_id, slug, origin, based_on, name) values (${newId('skl')}, ${org}, 'user', ${user}, 'own_based', 'own', 'summarize', 'x')`,
      ]) {
        await refused(bad);
      }
      await exec(sql`
        insert into ai.ai_skills (id, organization_id, owner_type, owner_id, slug, origin, based_on, name, prompt)
        values (${newId('skl')}, ${org}, 'user', ${user}, 'my_summary', 'duplicate', 'summarize', 'Summary', 'Summarize')`);
      await exec(sql`
        insert into ai.ai_skills (id, organization_id, owner_type, owner_id, slug, origin, name, prompt, enabled, confirmed_revision, source_hash)
        values (${newId('skl')}, ${org}, 'user', ${user}, 'imported_one', 'imported', 'Imported', 'Do it', false, null, 'abc')`);
    });

    it('records internal tasks, custom skill ids and the indexing initiator', async () => {
      await exec(sql`
        insert into ai.ai_runs (id, organization_id, user_id, initiator, task)
        values (${newId('run')}, ${org}, ${user}, 'indexing', 'embed')`);
      await exec(sql`
        insert into ai.ai_runs (id, organization_id, user_id, initiator, skill_id)
        values (${newId('run')}, ${org}, ${user}, 'user', ${newId('skl')})`);
      await refused(sql`
        insert into ai.ai_runs (id, organization_id, user_id, initiator, task)
        values (${newId('run')}, ${org}, ${user}, 'user', 'summarize')`);
      await refused(sql`
        insert into ai.ai_runs (id, organization_id, user_id, initiator)
        values (${newId('run')}, ${org}, ${user}, 'embedding')`);
      await refused(sql`
        insert into ai.ai_runs (id, organization_id, user_id, initiator, skill_id)
        values (${newId('run')}, ${org}, ${user}, 'user', ${newId('rul')})`);
    });

    it('allows proposals without a rule, one pending per run, thread and action', async () => {
      const target = newId('thr');
      const insert = (ruleId: string | null, runId = run) =>
        exec(sql`
          insert into ai.ai_proposals (id, organization_id, run_id, rule_id, user_id, action, action_hash, target_thread_id, expires_at)
          values (${newId('prp')}, ${org}, ${runId}, ${ruleId}, ${user}, '{"kind":"command"}'::jsonb, 'h1', ${target}, now() + interval '7 days')`);
      await insert(null);
      await refused(insert(null));
      // Another run of a skill may propose the same action; so may an automation.
      const other = newId('run');
      await exec(sql`
        insert into ai.ai_runs (id, organization_id, user_id, initiator)
        values (${other}, ${org}, ${user}, 'user')`);
      await insert(null, other);
      await insert(rule);
      await refused(insert(rule, other));
    });

    it('records embedding usage and bulk index usage', async () => {
      await exec(sql`
        insert into ai.ai_usage (id, organization_id, user_id, tier, kind, model, input_tokens, outcome)
        values (${newId('aiu')}, ${org}, ${user}, 'embedding', 'index', 'nomic-embed-text', 512, 'ok')`);
      await refused(sql`
        insert into ai.ai_usage (id, organization_id, user_id, tier, kind, model, outcome)
        values (${newId('aiu')}, ${org}, ${user}, 'vector', 'live', 'm', 'ok')`);
    });

    it('accepts the meeting_prep preset key and refuses unknown ones', async () => {
      const preset = (key: string) =>
        exec(sql`
          insert into ai.rules (id, organization_id, owner_type, owner_id, name, position, trigger, steps, preset_key)
          values (${newId('rul')}, ${org}, 'user', ${user}, 'Prep', 2,
            '{"kind":"manual"}'::jsonb, '[{"kind":"archive"}]'::jsonb, ${key})`);
      await preset('meeting_prep');
      await preset('daily_brief');
      await refused(preset('weekly_digest'));
    });

    it('keeps daily briefs as they were and ties meeting prep to its event', async () => {
      const brief = (kind: string | null, eventRef: string | null) =>
        exec(sql`
          insert into ai.ai_briefs (id, organization_id, user_id, run_id, period_start, period_end, content, kind, event_ref)
          values (${newId('brf')}, ${org}, ${user}, ${run}, now() - interval '1 day', now(), 'Notes',
            coalesce(${kind}, 'daily'), ${eventRef}::jsonb)`);
      const event = newId('cev');
      const ref = JSON.stringify({
        eventId: event,
        instanceKey: event,
        start: '2026-11-05T15:00:00Z',
      });
      await brief(null, null);
      await brief('meeting_prep', ref);
      await refused(brief('meeting_prep', null));
      await refused(brief('daily', ref));
      await refused(brief('weekly', null));
      expect(
        await count(
          sql`select count(*) as n from ai.ai_briefs where organization_id = ${org} and kind = 'daily'`,
        ),
      ).toBe(1);
    });

    it('bounds memories and keeps one accepted writing style', async () => {
      const memory = (kind: string, text: string, state = 'proposed', owner = user) =>
        exec(sql`
          insert into ai.ai_memories (id, organization_id, user_id, kind, text, state, source, source_run_id)
          values (${newId('amr')}, ${org}, ${owner}, ${kind}, ${text}, ${state}, 'sent_mail', ${run})`);
      await memory('memory', 'Prefers short replies', 'accepted');
      await memory('memory', 'x'.repeat(500));
      await refused(memory('memory', 'x'.repeat(501)));
      await refused(memory('memory', ''));
      await memory('writing_style', 'y'.repeat(2000), 'accepted');
      await refused(memory('writing_style', 'Another style', 'accepted'));
      await memory('writing_style', 'A proposed style');
      await memory('writing_style', 'Someone else', 'accepted', newId('usr'));
      await refused(memory('habit', 'x'));
      await refused(memory('memory', 'x', 'pending'));
    });

    it('keeps one 768-dimension embedding model per user', async () => {
      const owner = newId('usr');
      await insertModel(owner);
      await refused(sql`
        insert into ai.embedding_models (id, organization_id, user_id, model)
        values (${newId('emd')}, ${org}, ${owner}, 'other')`);
      await refused(sql`
        insert into ai.embedding_models (id, organization_id, user_id, model, dimensions)
        values (${newId('emd')}, ${org}, ${newId('usr')}, 'mxbai-embed-large', 1024)`);
      await refused(sql`
        insert into ai.embedding_models (id, organization_id, user_id, model, state)
        values (${newId('emd')}, ${org}, ${newId('usr')}, 'm', 'broken')`);
      const [row] = rows<{ state: string; window_days: number; dimensions: number }>(
        await exec(sql`
          select state, window_days, dimensions from ai.embedding_models
          where organization_id = ${org} and user_id = ${owner}`),
      );
      expect(row).toEqual({ state: 'off', window_days: 365, dimensions: 768 });
      // A deleted provider leaves the model without one.
      const temp = newId('aip');
      await exec(sql`
        insert into ai.ai_providers (id, organization_id, owner_type, owner_id, provider_type, display_name)
        values (${temp}, ${org}, 'user', ${owner}, 'openai', 'Temp')`);
      await exec(sql`
        update ai.embedding_models set provider_id = ${temp}
        where organization_id = ${org} and user_id = ${owner}`);
      await exec(sql`delete from ai.ai_providers where organization_id = ${org} and id = ${temp}`);
      expect(
        await count(sql`
          select count(*) as n from ai.embedding_models
          where organization_id = ${org} and user_id = ${owner} and provider_id is null`),
      ).toBe(1);
    });

    it('stores 768-dimension chunks keyed by model, message and chunk', async () => {
      const model = await insertModel(newId('usr'));
      const message = await insertMessage();
      await insertEmbedding(model, message, 0);
      await insertEmbedding(model, message, 1);
      await refused(insertEmbedding(model, message, 1));
      await refused(insertEmbedding(model, message, -1));
      await refused(insertEmbedding(model, message, 2, mailbox, vec(1024)));
      await refused(insertEmbedding(model, newId('msg'), 0));
      // Nearest neighbour by cosine distance works without an index.
      const [nearest] = rows<{ chunk: number }>(
        await exec(sql`
          select chunk from ai.embeddings
          where organization_id = ${org} and model_id = ${model}
          order by embedding <=> ${vec()}::vector limit 1`),
      );
      expect([0, 1]).toContain(nearest!.chunk);
    });

    it('deletes embeddings with their message, mailbox and model', async () => {
      const model = await insertModel(newId('usr'));
      const kept = await insertMessage();
      const deleted = await insertMessage();
      await insertEmbedding(model, kept);
      await insertEmbedding(model, deleted);
      await insertEmbedding(model, deleted, 1);
      const byModel = (id: string) =>
        count(
          sql`select count(*) as n from ai.embeddings where organization_id = ${org} and model_id = ${id}`,
        );
      expect(await byModel(model)).toBe(3);

      await exec(sql`delete from mail.messages where organization_id = ${org} and id = ${deleted}`);
      expect(await byModel(model)).toBe(1);

      const other = newId('mbx');
      await exec(sql`
        insert into mail.mailboxes (id, organization_id, owner_type, provider, address, capabilities, auth_method)
        values (${other}, ${org}, 'organization', 'gmail', 'other@example.com', '{}'::jsonb, 'oauth')`);
      const elsewhere = await insertMessage(newId('msg'), other);
      await insertEmbedding(model, elsewhere, 0, other);
      expect(await byModel(model)).toBe(2);
      await exec(sql`delete from mail.mailboxes where organization_id = ${org} and id = ${other}`);
      expect(await byModel(model)).toBe(1);

      await exec(
        sql`delete from ai.embedding_models where organization_id = ${org} and id = ${model}`,
      );
      expect(await byModel(model)).toBe(0);
    });

    it('has no HNSW index until the first bulk index builds it', async () => {
      const indexes = rows<{ indexname: string; indexdef: string }>(
        await exec(sql`
          select indexname, indexdef from pg_indexes
          where schemaname = 'ai' and tablename = 'embeddings' order by indexname`),
      );
      expect(indexes.map((i) => i.indexname)).toEqual([
        'embeddings_message_idx',
        'embeddings_model_mailbox_idx',
        'embeddings_organization_id_model_id_message_id_chunk_pk',
      ]);
      expect(indexes.some((i) => /hnsw/i.test(i.indexdef))).toBe(false);
    });

    it('registers webhook endpoints with their secrets', async () => {
      const signing = await insertSecret();
      const auth = await insertSecret();
      const endpoint = newId('awh');
      await exec(sql`
        insert into ai.webhook_endpoints (id, organization_id, user_id, name, url, signing_secret_id, auth_secret_id)
        values (${endpoint}, ${org}, ${user}, 'Hook', 'https://hooks.example.com/x', ${signing}, ${auth})`);
      await refused(sql`
        insert into ai.webhook_endpoints (id, organization_id, user_id, name, url)
        values (${newId('awh')}, ${org}, ${user}, 'No secret', 'https://hooks.example.com/y')`);
      await refused(sql`
        insert into ai.webhook_endpoints (id, organization_id, user_id, name, url, signing_secret_id, status)
        values (${newId('awh')}, ${org}, ${user}, 'Bad', 'https://hooks.example.com/z', ${signing}, 'broken')`);
      // The signing secret cannot go while the endpoint names it; the auth secret can.
      await refused(sql`delete from public.secrets where id = ${signing}`);
      await exec(sql`delete from public.secrets where id = ${auth}`);
      const [row] = rows<{
        auth_secret_id: string | null;
        status: string;
        consecutive_failures: number;
      }>(
        await exec(sql`
          select auth_secret_id, status, consecutive_failures from ai.webhook_endpoints
          where organization_id = ${org} and id = ${endpoint}`),
      );
      expect(row).toEqual({ auth_secret_id: null, status: 'ok', consecutive_failures: 0 });
    });
  });
}
