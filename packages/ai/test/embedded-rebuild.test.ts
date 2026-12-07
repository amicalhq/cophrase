// SPDX-License-Identifier: AGPL-3.0-only

// An embedded rebuild with AI data in place, on an embedded (PGlite) data directory: the
// local-data backup is written the way the desktop writes it (`startLocalBackups` over every
// module's tables), the directory is damaged, and the next open rebuilds it and restores the
// backup, then runs the post-restore hooks. What must survive does (custom skills and a built-in
// override, accepted memories and the writing style, the embedding model, webhook endpoints with
// their signing secrets, automations, app labels and their Gmail mirrors) and still works;
// embeddings are not restored but rebuilt by the job once mail is back; queued webhook
// deliveries are dropped (job rows are not backed up); a mirror whose provider label row is gone
// is queued to be ensured again.
import { snapshotLocalData, jobs, openEmbeddedDatabase, startLocalBackups } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { createKeyCipher, upsertFolders } from '@cophrase/mail';
import { localDataTables, moduleMigrations, runAfterRestore } from '@cophrase/server';
import { eq, sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { executeAutomation } from '../src/automations/index.ts';
import { healEmbeddings, runEmbedding } from '../src/embeddings/index.ts';
import { createAiModule } from '../src/index.ts';
import { configureSkills, runSkill } from '../src/skills/index.ts';
import {
  FAKE_EMBEDDING_MODEL,
  FakeWebhookReceiver,
  verifyWebhookSignature,
} from '../src/testing/index.ts';
import { AI_WEBHOOK_JOB, setWebhookTransport } from '../src/webhooks/index.ts';
import { createHarness, fakeAiSettings, rows, type Harness } from './helpers.ts';
import { createAutomation, hostOf, ruleRow } from './pipeline-helpers.ts';
import { mailWithCommands } from './run-helpers.ts';
import {
  recordingRunner,
  requestContext,
  seedMailbox,
  type MailFixture,
} from './skills-helpers.ts';

/** The mail module's mirror job kind (`mail.label_mirror`). */
const LABEL_MIRROR_JOB = 'mail.label_mirror';
const ACK = { semanticSearch: { acknowledgedAt: '2026-01-01T00:00:00.000Z' } };
const MEMORY = 'Prefers replies under five sentences.';
const STYLE = 'Plain, direct, no exclamation marks.';

/** The rows that must come back unchanged, per table (ordered, every column). */
const SURVIVING = [
  'ai.ai_providers',
  'ai.ai_skills',
  'ai.ai_memories',
  'ai.embedding_models',
  'ai.webhook_endpoints',
  'ai.rules',
  "mail.labels where source = 'app'",
  'mail.label_mirrors',
  'public.secrets',
] as const;

describe('embedded rebuild with AI data', () => {
  const root = mkdtempSync(join(tmpdir(), 'cophrase-ai-rebuild-'));
  const dataDir = join(root, 'pglite');
  const backupsDir = join(root, 'backups');
  const cipher = createKeyCipher(randomBytes(32));
  // The modules as the desktop composes them (migrations, local-data tables, post-restore hooks).
  const modules = [mailWithCommands(), createAiModule({ cipher }).module];
  const migrations = moduleMigrations(modules);
  let receiver: FakeWebhookReceiver;

  afterAll(async () => {
    await receiver?.close();
    rmSync(root, { recursive: true, force: true });
  });

  const harnessOn = async (handle: Parameters<typeof createHarness>[0]) => {
    const h = await createHarness(handle, { mail: mailWithCommands(), module: { cipher } });
    h.clock.now = Date.now();
    setWebhookTransport(h.ai.deps, { timeoutMs: 2_000 });
    configureSkills(h.ai.deps, recordingRunner(h).services);
    return h;
  };
  const applied = async (h: Harness, type: string, payload: object) => {
    const response = await h.command(type, payload);
    expect(response, type).toMatchObject({ status: 'applied' });
    return (response as { result: Record<string, unknown> }).result;
  };
  const snapshot = async (h: Harness) => {
    const out: Record<string, unknown[]> = {};
    for (const table of SURVIVING) {
      out[table] = rows(await h.handle.db.execute(sql.raw(`select * from ${table} order by 1, 2`)));
    }
    return out;
  };
  const count = async (h: Harness, query: string) =>
    rows<{ n: number }>(
      await h.handle.db.execute(sql.raw(`select count(*)::int as n from ${query}`)),
    )[0]!.n;
  const fixtures = (now: number): MailFixture[] => [
    {
      providerMessageId: 'r1',
      providerThreadId: 'rt1',
      subject: 'Invoice 42',
      text: 'Please pay invoice 42 by Friday.',
      internalDate: new Date(now - 3_600_000),
    },
    {
      providerMessageId: 'r2',
      providerThreadId: 'rt2',
      subject: 'Lunch',
      text: 'Lunch on Thursday?',
      internalDate: new Date(now - 7_200_000),
    },
  ];

  it('restores what the backup lists, rebuilds embeddings, drops queued deliveries', async () => {
    receiver = await FakeWebhookReceiver.start();

    // ---- Before: a healthy data directory with AI data, backed up.
    const opened = await openEmbeddedDatabase({ dataDir, modules: migrations, backupsDir });
    const h = await harnessOn(opened.handle);
    const provider = await h.addProvider('openai');
    await h.setAi(fakeAiSettings(provider, { overrides: ACK }));
    const mail = await seedMailbox(h);
    const ids = await mail.store(...fixtures(h.clock.now));
    const threadId = await mail.threadOf(ids.get('r1')!);

    // Custom skills (own, with memories; a duplicate of a json built-in) and a built-in override.
    await applied(h, 'ai.skill.create', {
      id: newId('skl'),
      slug: 'triage',
      name: 'Triage',
      prompt: 'Say what this thread needs.',
      config: {
        context: [{ kind: 'thread' }],
        tools: 'none',
        output: 'text',
        surfaces: ['thread', 'chat'],
        tier: 'fast',
        toolApprovals: {},
        memories: true,
      },
    });
    await applied(h, 'ai.skill.duplicate', {
      builtInKey: 'extract_actions',
      id: newId('skl'),
      slug: 'my_items',
    });
    await applied(h, 'ai.skill.set_override', { skillKey: 'summarize', tier: 'strong' });
    // An accepted memory and writing style.
    await applied(h, 'ai.memory.add', { id: newId('amr'), kind: 'memory', text: MEMORY });
    await applied(h, 'ai.memory.add', { id: newId('amr'), kind: 'writing_style', text: STYLE });
    // Semantic search, with the mail embedded.
    await applied(h, 'ai.embedding.configure', {
      providerId: provider,
      model: FAKE_EMBEDDING_MODEL,
    });
    const owner = { organizationId: h.identity.organizationId, userId: h.identity.userId };
    expect(await runEmbedding(h.ai.deps, { owner, jobId: newId('job') })).toMatchObject({
      messages: 2,
    });
    // A webhook endpoint and an automation that queued a delivery (not yet sent).
    const endpointId = newId('awh');
    const created = await applied(h, 'ai.webhook.create', {
      id: endpointId,
      name: 'Receiver',
      url: receiver.url(),
    });
    const secret = created.signingSecret as string;
    const ruleId = await createAutomation(h, {
      name: 'Hook',
      trigger: { kind: 'manual' },
      steps: [{ kind: 'webhook', endpointId, includeContent: false }],
      mode: 'auto',
    });
    await executeAutomation(
      h.ai.deps,
      await ruleRow(h, ruleId),
      { kind: 'manual', commandId: newId('cmd'), threadId },
      { host: hostOf(h) },
    );
    expect(await count(h, `public.jobs where kind = '${AI_WEBHOOK_JOB}'`)).toBe(1);
    // An app label mirrored to Gmail: active, with its provider label row.
    const labelId = newId('lbl');
    await applied(h, 'mail.label.create', { id: labelId, name: 'Paid' });
    await applied(h, 'mail.label.update', { id: labelId, syncToProvider: true });
    const ref = { id: mail.mailboxId, organizationId: h.identity.organizationId };
    await h.handle.db.transaction((tx) =>
      upsertFolders(tx, ref, [
        {
          providerId: 'Label_ai',
          name: 'AI',
          parentProviderId: null,
          type: 'user',
          systemId: null,
          isFolder: false,
        },
        {
          providerId: 'Label_paid',
          name: 'AI/Paid',
          parentProviderId: 'Label_ai',
          type: 'user',
          systemId: null,
          isFolder: false,
        },
      ]),
    );
    await h.handle.db.execute(sql`update mail.label_mirrors set status = 'active',
      provider_ref = 'Label_paid',
      provider_label_id = (select id from mail.labels where provider_id = 'Label_paid')
      where label_id = ${labelId}`);
    await h.handle.db.execute(sql`delete from public.jobs where kind = ${LABEL_MIRROR_JOB}`);

    const before = await snapshot(h);
    expect(before['ai.ai_skills']).toHaveLength(3);
    expect(before['ai.ai_memories']).toHaveLength(2);
    expect(before['ai.embedding_models']).toHaveLength(1);
    expect(before['ai.webhook_endpoints']).toHaveLength(1);
    expect(before['mail.label_mirrors']).toHaveLength(1);
    expect(await count(h, 'ai.embeddings')).toBeGreaterThan(0);

    // The backup as the desktop writes it, over every module's local-data tables.
    const tables = localDataTables(modules);
    const backups = startLocalBackups({ db: h.handle.db, dir: backupsDir, tables });
    expect(await backups.backupNow()).toMatchObject({ written: true });
    await backups.stop();
    const backedUp = (await snapshotLocalData(h.handle.db, tables)).tables.map((t) => t.table);
    // Embeddings rebuild, and runs, usage, proposals and jobs are not local-only data.
    for (const table of [
      'ai.embeddings',
      'ai.ai_runs',
      'ai.ai_usage',
      'ai.ai_proposals',
      'public.jobs',
    ]) {
      expect(backedUp).not.toContain(table);
    }
    await h.close();
    await opened.handle.close();

    // ---- The data directory is damaged; the next start rebuilds it from the backup.
    truncateSync(join(dataDir, 'global', 'pg_control'), 100);
    const reopened = await openEmbeddedDatabase({ dataDir, modules: migrations, backupsDir });
    const { recovery } = reopened;
    expect(recovery).toBeDefined();
    expect(recovery!.backup?.skipped).toEqual([]);
    await runAfterRestore(modules, reopened.handle.db, recovery!);
    await reopened.completeRecovery();
    const r = await harnessOn(reopened.handle);

    try {
      // Survived, row for row.
      expect(await snapshot(r)).toEqual(before);
      // The mirror's provider label row did not (provider labels re-sync, with new ids): its
      // recorded id dangles, and the mirror job is queued to adopt its label again by provider id.
      expect(
        await count(
          r,
          `mail.label_mirrors m where m.provider_label_id is not null
             and not exists (select 1 from mail.labels l where l.id = m.provider_label_id)`,
        ),
      ).toBe(1);
      expect(
        await count(r, `public.jobs where kind = '${LABEL_MIRROR_JOB}' and status = 'queued'`),
      ).toBe(1);
      // Dropped: embeddings, runs and the queued delivery.
      expect(await count(r, 'ai.embeddings')).toBe(0);
      expect(await count(r, 'ai.ai_runs')).toBe(0);
      expect(await count(r, `public.jobs where kind = '${AI_WEBHOOK_JOB}'`)).toBe(0);

      // Nothing breaks. Mail re-syncs (simulated: folders and messages stored again).
      const resynced = await seedMailbox(r, { mailboxId: mail.mailboxId });
      const again = await resynced.store(...fixtures(r.clock.now));
      const newThread = await resynced.threadOf(again.get('r1')!);

      // The custom skill runs, with the restored memory and style in its prompt.
      r.fake.on({ tier: 'fast' }).always({ text: 'Pay it.' });
      const ran = await runSkill(r.ai.deps, requestContext(r), {
        skillKey: 'triage',
        surface: 'thread',
        invocation: { threadId: newThread },
      });
      expect(ran.text).toBe('Pay it.');
      expect(r.fake.calls.at(-1)!.prompt).toContain(MEMORY);
      expect(r.fake.calls.at(-1)!.prompt).toContain(STYLE);
      const [run] = rows<{ skill_id: string | null }>(
        await r.handle.db.execute(sql`select skill_id from ai.ai_runs where id = ${ran.runId}`),
      );
      expect(run!.skill_id).toBe(
        (before['ai.ai_skills'] as { slug: string | null; id: string }[]).find(
          (s) => s.slug === 'triage',
        )!.id,
      );

      // The webhook endpoint delivers, signed with the secret shown before the rebuild.
      const tested = await r.app.inject({
        method: 'POST',
        url: `/v1/ai/webhooks/${endpointId}/test`,
      });
      expect(tested.statusCode).toBe(200);
      expect(receiver.requests).toHaveLength(1);
      expect(verifyWebhookSignature(receiver.requests[0]!, secret)).toBe(true);

      // Embeddings come back through the job (heal queues it; the job embeds the re-synced mail).
      const healed = await healEmbeddings(r.ai.deps, r.handle.db);
      expect(healed.jobs).toBe(1);
      const [job] = await r.handle.db.select().from(jobs).where(eq(jobs.kind, 'ai.embed'));
      expect(job).toBeDefined();
      const rebuilt = await runEmbedding(r.ai.deps, { owner, jobId: job!.id });
      expect(rebuilt).toMatchObject({ messages: 2, errorCode: null });
      expect(await count(r, 'ai.embeddings')).toBeGreaterThan(0);
      expect(
        await count(
          r,
          `ai.embeddings e where not exists
        (select 1 from mail.messages m where m.id = e.message_id)`,
        ),
      ).toBe(0);
    } finally {
      await r.close();
      await reopened.handle.close();
    }
  }, 180_000);
});
