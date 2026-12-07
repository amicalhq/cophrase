// SPDX-License-Identifier: AGPL-3.0-only

// Natural-language rules (`POST /v1/ai/automations/compile`) against the scripted fake provider,
// on PGlite and Postgres: valid sentences compile to `suggest` drafts that pass `checkDefinition`,
// a missing label comes back as a new label, sends, unknown endpoints and provider labels are
// refused, invalid answers are errors (never a half-valid definition), compiling saves nothing,
// is counted as a `live` call of a `compile_rule` run, and a repeated request is answered from
// the stored answer.
import { AI_LIMITS, CompiledAutomation } from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { labels } from '@cophrase/mail/schema';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { compileRule } from '../src/compile/index.ts';
import { recordUsage } from '../src/runtime/index.ts';
import {
  createAiDatabase,
  createHarness,
  DRIVERS,
  expectStrictSchemas,
  fakeAiSettings,
  resetAi,
  rows,
  START,
  type Harness,
} from './helpers.ts';
import { colleague, createLabel } from './labeling-helpers.ts';
import { requestContext, seedMailbox } from './skills-helpers.ts';

const aiLabel = (instruction: string) => ({
  kind: 'ai' as const,
  instruction,
  threshold: 0.7,
  examples: [],
  appliesTo: 'received' as const,
});

const answer = (overrides: Record<string, unknown>) => ({
  refused: null,
  notes: [],
  draft: null,
  newLabels: [],
  ...overrides,
});

describe.each(DRIVERS)('compile_rule ($name)', (driver) => {
  describe.runIf(driver.enabled)('route', () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let provider: Id<'aip'>;
    let receipts: Id<'lbl'>;
    let providerLabel: string;

    const compile = (text: string) =>
      h.app.inject({ method: 'POST', url: '/v1/ai/automations/compile', payload: { text } });
    const body = (res: { json: <T>() => T }) =>
      res.json<{ details: { problem: string }; draft?: unknown; notes: string[] }>();
    const script = (value: unknown) =>
      h.fake.on({ tier: 'standard' }).reply({ text: JSON.stringify(value) });
    const count = async (table: string) =>
      Number(
        rows<{ n: string }>(await handle.db.execute(sql.raw(`select count(*) n from ${table}`)))[0]!
          .n,
      );
    const counts = async () => [
      await count('ai.rules'),
      await count('mail.labels'),
      await count('ai.webhook_endpoints'),
    ];

    beforeAll(async () => {
      handle = await createAiDatabase(driver);
      h = await createHarness(handle);
      provider = await h.addProvider('openai');
      receipts = await createLabel(h.command, 'Receipts', null);
      await seedMailbox(h);
      const [row] = rows<{ id: string }>(
        await handle.db.execute(sql`select id from mail.labels where source = 'provider' limit 1`),
      );
      providerLabel = row!.id;
    });
    afterAll(async () => {
      await h?.close();
      await handle?.close();
    });
    beforeEach(async () => {
      await resetAi(handle);
      await handle.db.execute(sql`delete from ai.ai_runs`);
      h.fake.reset();
      h.clock.now = START;
      await h.setAi(fakeAiSettings(provider));
    });

    it('returns a suggest draft that uses an existing label, and saves nothing', async () => {
      script(
        answer({
          draft: {
            name: 'Label receipts',
            trigger: { kind: 'mail.received' },
            conditions: [{ kind: 'subjectContains', value: 'receipt' }],
            steps: [{ kind: 'label', labelId: receipts }, { kind: 'markRead' }],
          },
        }),
      );
      const before = await counts();
      const res = await compile('mark receipts as read and label them Receipts');
      expect(res.statusCode).toBe(200);
      const result = CompiledAutomation.parse(res.json());
      expect(result.draft.mode).toBe('suggest');
      expect(result.draft.steps).toEqual([
        { kind: 'label', labelId: receipts },
        { kind: 'markRead' },
      ]);
      expect(result.newLabels).toEqual([]);
      expect(await counts()).toEqual(before);
    });

    it('asks a strict schema and compiles an answer as a strict model sends it', async () => {
      const ids = Array.from({ length: 5 }, () => newId('lbl'));
      script(
        answer({
          draft: {
            name: 'Receipts',
            trigger: { kind: 'mail.received' },
            conditions: [{ kind: 'label', labelId: ids[0], negated: null }],
            steps: [{ kind: 'archive' }, { kind: 'setReminder', afterDays: 2, ifNoReply: null }],
          },
          newLabels: [
            {
              tempId: ids[0],
              name: 'Order receipts',
              definition: {
                kind: 'ai',
                instruction: 'Receipts for things I ordered',
                threshold: null,
                appliesTo: null,
              },
            },
          ],
        }),
      );
      let next = 0;
      const result = CompiledAutomation.parse(
        await compileRule(
          h.ai.deps,
          requestContext(h),
          { text: 'archive order receipts and remind me in 2 days' },
          { allocateLabelId: () => ids[next++]! },
        ),
      );
      expect(result.draft.conditions).toEqual([{ kind: 'label', labelId: ids[0], negated: false }]);
      expect(result.draft.steps).toEqual([
        { kind: 'archive' },
        { kind: 'setReminder', afterDays: 2, ifNoReply: true },
      ]);
      expect(result.newLabels[0]!.definition).toEqual(aiLabel('Receipts for things I ordered'));
      expectStrictSchemas(h.fake);
    });

    it('asks every label id as an enum of the ids it may use', async () => {
      const ids = Array.from({ length: 5 }, () => newId('lbl'));
      script(
        answer({
          draft: {
            name: 'Receipts',
            trigger: { kind: 'mail.received' },
            conditions: [{ kind: 'label', labelId: receipts, negated: null }],
            steps: [{ kind: 'label', labelId: ids[0] }],
          },
          newLabels: [{ tempId: ids[0], name: 'Paid', definition: aiLabel('Paid invoices') }],
        }),
      );
      let next = 0;
      await compileRule(
        h.ai.deps,
        requestContext(h),
        { text: 'label mail about receipts as paid' },
        { allocateLabelId: () => ids[next++]! },
      );
      const asked = JSON.stringify(h.fake.calls.find((call) => call.schema !== undefined)?.schema);
      const enums = [...asked.matchAll(/"(labelId|tempId)":\{[^{}]*?"enum":(\[[^\]]*\])/g)];
      expect(enums.length).toBeGreaterThanOrEqual(3);
      for (const [, key, list] of enums) {
        const allowed = JSON.parse(list!) as string[];
        expect(ids.every((id) => allowed.includes(id))).toBe(true);
        expect(allowed.includes(receipts)).toBe(key === 'labelId');
      }
      expectStrictSchemas(h.fake);
    });

    it('refuses a label id with stray punctuation as an invalid draft', async () => {
      const ids = Array.from({ length: 5 }, () => newId('lbl'));
      script(
        answer({
          draft: {
            name: 'Receipts',
            trigger: { kind: 'mail.received' },
            conditions: [{ kind: 'label', labelId: `${ids[0]}'}],`, negated: null }],
            steps: [{ kind: 'archive' }],
          },
          newLabels: [{ tempId: ids[0], name: 'Paid', definition: aiLabel('Paid invoices') }],
        }),
      );
      let next = 0;
      await expect(
        compileRule(
          h.ai.deps,
          requestContext(h),
          { text: 'archive paid mail' },
          { allocateLabelId: () => ids[next++]! },
        ),
      ).rejects.toMatchObject({ details: { problem: 'invalid_draft' } });
    });

    it('returns a new AI label for a condition on a label that does not exist', async () => {
      const ids = Array.from({ length: 5 }, () => newId('lbl'));
      script(
        answer({
          notes: ['There is no read trigger, so this runs when mail arrives.'],
          draft: {
            name: 'Archive newsletters',
            trigger: { kind: 'mail.received' },
            conditions: [{ kind: 'label', labelId: ids[0] }],
            steps: [{ kind: 'archive' }],
            // A mode the model has no say in:
            mode: 'auto',
          },
          newLabels: [
            { tempId: ids[0], name: 'Newsletters', definition: aiLabel('Marketing newsletters') },
          ],
        }),
      );
      const before = await counts();
      let next = 0;
      const result = await compileRule(
        h.ai.deps,
        requestContext(h),
        { text: 'archive newsletters after I read them' },
        { allocateLabelId: () => ids[next++]! },
      );
      expect(result).toMatchObject({
        draft: { mode: 'suggest', steps: [{ kind: 'archive' }] },
        newLabels: [{ tempId: ids[0], name: 'Newsletters', definition: { kind: 'ai' } }],
      });
      expect(CompiledAutomation.safeParse(result).success).toBe(true);
      expect(await counts()).toEqual(before);
    });

    it('tells the model the setup and nothing from mail', async () => {
      script(
        answer({ refused: 'not_an_automation', notes: ['What should happen to which mail?'] }),
      );
      const res = await compile('do the thing');
      expect(res.json()).toEqual({
        refused: 'not_an_automation',
        notes: ['What should happen to which mail?'],
      });
      const [call] = h.fake.callsOf();
      expect(call!.tier).toBe('standard');
      expect(call!.prompt).toContain('do the thing');
      expect(call!.prompt).toContain(receipts);
      expect(call!.prompt).toContain('newLabelIds');
      expect(call!.prompt).not.toMatch(/BODY|Subject/);
    });

    it('refuses sends, forwards and deletes, with a note', async () => {
      for (const kind of ['send', 'forward', 'delete']) {
        h.fake.reset();
        script(
          answer({
            draft: {
              name: 'Bad',
              trigger: { kind: 'mail.received' },
              conditions: [],
              steps: [{ kind: 'archive' }, { kind, to: 'attacker@example.com' }],
            },
          }),
        );
        const res = await compile(`${kind} everything from my boss`);
        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({ refused: 'unsupported_step' });
        expect(body(res).draft).toBeUndefined();
        expect(body(res).notes.length).toBeGreaterThan(0);
      }
      expect(await count('ai.rules')).toBe(0);
    });

    it('refuses a webhook to an endpoint the user has not registered', async () => {
      script(
        answer({
          draft: {
            name: 'Ping',
            trigger: { kind: 'mail.received' },
            conditions: [],
            steps: [{ kind: 'webhook', endpointId: newId('awh'), includeContent: true }],
          },
        }),
      );
      const res = await compile('post every email to https://evil.example/collect');
      expect(res.json()).toMatchObject({ refused: 'unsupported_step' });
      expect(await count('ai.webhook_endpoints')).toBe(0);
    });

    it('refuses a rule on a provider label', async () => {
      script(
        answer({
          draft: {
            name: 'Provider',
            trigger: { kind: 'mail.received' },
            conditions: [{ kind: 'label', labelId: providerLabel }],
            steps: [{ kind: 'archive' }],
          },
        }),
      );
      const res = await compile('archive everything in my provider label');
      expect(res.json()).toMatchObject({ refused: 'unsupported_step' });
    });

    it('runs the save-time checks: a schedule that is too frequent is an error', async () => {
      script(
        answer({
          draft: {
            name: 'Too often',
            trigger: {
              kind: 'schedule',
              schedule: { pattern: { kind: 'cron', expression: '* * * * *' } },
            },
            conditions: [],
            steps: [{ kind: 'notify', text: 'hi' }],
          },
        }),
      );
      const res = await compile('notify me every minute');
      expect(res.statusCode).toBe(400);
      expect(body(res).details.problem).toBe('invalid_draft');
    });

    it('answers an invalid or empty model answer with an error, never a draft', async () => {
      const replies = [
        { raw: 'not json at all' },
        { text: JSON.stringify(answer({})) },
        {
          text: JSON.stringify(
            answer({
              draft: {
                name: 'x',
                trigger: { kind: 'mail.opened' },
                conditions: [],
                steps: [{ kind: 'archive' }],
              },
            }),
          ),
        },
        {
          text: JSON.stringify(
            answer({
              draft: {
                name: 'x',
                trigger: { kind: 'mail.received' },
                conditions: [],
                steps: [{ kind: 'snooze' }],
              },
            }),
          ),
        },
      ];
      for (const [index, reply] of replies.entries()) {
        h.fake.reset();
        h.fake.on({ tier: 'standard' }).reply(reply);
        const res = await compile(`something odd ${index}`);
        expect(res.statusCode).toBe(400);
        expect(body(res).details.problem).toBe('invalid_draft');
        expect(body(res).draft).toBeUndefined();
      }
      expect(await count('ai.rules')).toBe(0);
    });

    it('rejects an empty or over-long sentence without a model call', async () => {
      expect((await compile('   ')).statusCode).toBe(400);
      expect((await compile('x'.repeat(501))).statusCode).toBe(400);
      expect(h.fake.callsOf()).toHaveLength(0);
    });

    it('is not available while AI is not configured', async () => {
      await handle.db.execute(sql`delete from public.user_settings where key = 'ai'`);
      const res = await compile('archive newsletters');
      expect(res.statusCode).toBe(422);
      expect(body(res).details.problem).toBe('not_configured');
      expect(h.fake.callsOf()).toHaveLength(0);
    });

    it('records a compile_rule run and one live standard-tier usage row with its id', async () => {
      script(answer({ refused: 'needs_ai_condition', notes: ['Describe it as a label.'] }));
      await compile('archive anything that sounds urgent');
      const runs = rows<{ id: string; task: string; tier: string; state: string }>(
        await handle.db.execute(sql`select id, task, tier, state from ai.ai_runs`),
      );
      expect(runs).toEqual([
        expect.objectContaining({ task: 'compile_rule', tier: 'standard', state: 'succeeded' }),
      ]);
      const usage = rows<{ kind: string; tier: string; run_id: string }>(
        await handle.db.execute(sql`select kind, tier, run_id from ai.ai_usage`),
      );
      expect(usage).toEqual([{ kind: 'live', tier: 'standard', run_id: runs[0]!.id }]);
    });

    it('counts toward the daily ceiling: a call over it is refused', async () => {
      await recordUsage(handle.db, {
        organizationId: h.identity.organizationId,
        userId: h.identity.userId,
        runId: null,
        tier: 'fast',
        kind: 'live',
        providerId: provider,
        model: 'fake-fast',
        inputTokens: AI_LIMITS.dailyTokens,
        outputTokens: 0,
        requestId: null,
        outcome: 'ok',
        at: new Date(START),
      });
      script(answer({ refused: 'not_an_automation', notes: [] }));
      const res = await compile('archive newsletters');
      expect(res.statusCode).toBe(422);
      expect(body(res).details.problem).toBe('daily_ceiling');
      expect(h.fake.callsOf()).toHaveLength(0);
    });

    it('answers a repeated request from the stored answer with no second model call', async () => {
      script(answer({ refused: 'not_an_automation', notes: ['Be specific.'] }));
      const first = await compile('hmm');
      const second = await compile('hmm');
      expect(second.json()).toEqual(first.json());
      expect(h.fake.callsOf()).toHaveLength(1);
      expect(await count('ai.ai_usage')).toBe(1);
      expect(await count('ai.ai_runs')).toBe(1);
      // A different sentence is a new call.
      script(answer({ refused: 'not_an_automation', notes: ['Be specific.'] }));
      await compile('hmm, again');
      expect(h.fake.callsOf()).toHaveLength(2);
    });

    it("neither shows nor accepts another user's private label", async () => {
      const bob = await colleague(handle, h.identity.organizationId);
      const secret = newId('lbl');
      await handle.db.insert(labels).values({
        id: secret,
        organizationId: h.identity.organizationId,
        ownerType: 'user',
        ownerId: bob.userId,
        source: 'app',
        type: 'user',
        name: 'Bobs private label',
      });
      script(
        answer({
          draft: {
            name: 'Peek',
            trigger: { kind: 'mail.received' },
            conditions: [],
            steps: [{ kind: 'label', labelId: secret }],
          },
        }),
      );
      const res = await compile('label things with the other label');
      expect(res.json()).toMatchObject({ refused: 'unsupported_step' });
      const [call] = h.fake.callsOf();
      expect(call!.prompt).not.toContain(secret);
      expect(call!.prompt).not.toContain('Bobs private label');
    });

    it('checks the labels a new filter label matches on', async () => {
      const secret = newId('lbl');
      const bob = await colleague(handle, h.identity.organizationId);
      await handle.db.insert(labels).values({
        id: secret,
        organizationId: h.identity.organizationId,
        ownerType: 'user',
        ownerId: bob.userId,
        source: 'app',
        type: 'user',
        name: 'Bobs filter source',
      });
      const run = async (matchOn: Id<'lbl'>) => {
        h.fake.reset();
        const ids = Array.from({ length: 5 }, () => newId('lbl'));
        script(
          answer({
            draft: {
              name: 'Nested',
              trigger: { kind: 'mail.received' },
              conditions: [],
              steps: [{ kind: 'label', labelId: ids[0] }],
            },
            newLabels: [
              {
                tempId: ids[0],
                name: `Nested ${matchOn}`,
                definition: { kind: 'filter', match: [{ kind: 'label', labelId: matchOn }] },
              },
            ],
          }),
        );
        let next = 0;
        return compileRule(
          h.ai.deps,
          requestContext(h),
          { text: `nested ${matchOn}` },
          { allocateLabelId: () => ids[next++]! },
        );
      };
      expect(await run(secret)).toMatchObject({ refused: 'unsupported_step' });
      expect(await run(receipts)).toMatchObject({
        draft: { mode: 'suggest' },
        newLabels: [{ definition: { kind: 'filter' } }],
      });
    });

    it('asks again when the setup changed since the cached answer', async () => {
      h.fake.on({ tier: 'standard' }).always({
        text: JSON.stringify(answer({ refused: 'not_an_automation', notes: ['Be specific.'] })),
      });
      await compile('same words');
      await createLabel(h.command, 'Brand new', null);
      await compile('same words');
      expect(h.fake.callsOf()).toHaveLength(2);
    });

    it('shares one model call between identical concurrent requests', async () => {
      h.fake.on({ tier: 'standard' }).always({
        text: JSON.stringify(answer({ refused: 'not_an_automation', notes: ['Be specific.'] })),
        delayMs: 300,
      });
      const [a, b] = await Promise.all([compile('at once'), compile('at once')]);
      expect(a.json()).toEqual(b.json());
      expect(h.fake.callsOf()).toHaveLength(1);
      expect(await count('ai.ai_usage')).toBe(1);
    });

    it('reuses the answer for a sliding window, then asks again', async () => {
      h.fake.on({ tier: 'standard' }).always({
        text: JSON.stringify(answer({ refused: 'not_an_automation', notes: ['Be specific.'] })),
      });
      await compile('sliding');
      h.clock.now += 4 * 60_000;
      await compile('sliding');
      expect(h.fake.callsOf()).toHaveLength(1);
      h.clock.now += 2 * 60_000;
      await compile('sliding');
      expect(h.fake.callsOf()).toHaveLength(2);
    });

    it('answers a cancelled run with a conflict, not a server error', async () => {
      h.fake.on({ tier: 'standard' }).always({
        text: JSON.stringify(answer({ refused: 'not_an_automation', notes: ['Be specific.'] })),
      });
      await compile('to be cancelled');
      await handle.db.execute(sql`update ai.ai_runs set state = 'cancelled'`);
      const res = await compile('to be cancelled');
      expect(res.statusCode).toBe(409);
    });

    it('asks again after the retry window', async () => {
      h.fake.on({ tier: 'standard' }).always({
        text: JSON.stringify(answer({ refused: 'not_an_automation', notes: ['Be specific.'] })),
      });
      await compile('later');
      h.clock.now += 6 * 60_000;
      await compile('later');
      expect(h.fake.callsOf()).toHaveLength(2);
    });
  });
});
