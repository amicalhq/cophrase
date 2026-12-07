// SPDX-License-Identifier: AGPL-3.0-only

// Daily safety ceilings and the AI paused state: the token ceiling and the labeling-call ceiling
// at their edges, counted per user and local day (live and preview only; backfill exempt), the
// pause until local midnight with one `ai_paused` notification, provider pauses until Resume
// succeeds, and the `ai_state` entity.
import { AI_COMMANDS, AI_LIMITS } from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AiRuntimeError,
  effectiveAiState,
  PAUSE_EXPIRY_JOB,
  resumeHooks,
} from '../src/runtime/index.ts';
import { aiUsage, type UsageKind } from '../src/schema.ts';
import {
  createAiDatabase,
  createHarness,
  DRIVERS,
  fakeAiSettings,
  resetAi,
  rows,
  START,
  type Harness,
} from './helpers.ts';
import { classifyRequest } from './requests.ts';

const HOUR = 3_600_000;
/** START is 07:00 in New York (EST): the local day runs 05:00Z to 05:00Z next day. */
const DAY_START = Date.parse('2026-11-05T05:00:00.000Z');
const NEXT_MIDNIGHT = Date.parse('2026-11-06T05:00:00.000Z');

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`ai ceilings and paused state (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let provider: Id<'aip'>;
    let other: Id<'aip'>;

    const seed = async (
      count: number,
      fields: {
        tier?: 'classify' | 'fast';
        kind?: UsageKind;
        tokens?: number;
        at?: number;
        outcome?: 'ok' | 'error';
      } = {},
    ) => {
      const values = Array.from({ length: count }, () => ({
        id: newId('aiu'),
        organizationId: h.ctx.organizationId,
        userId: h.ctx.userId,
        tier: fields.tier ?? 'fast',
        kind: fields.kind ?? 'live',
        providerId: provider,
        model: 'fake-fast',
        inputTokens: fields.tokens ?? 0,
        outputTokens: 0,
        outcome: fields.outcome ?? ('ok' as const),
        createdAt: new Date(fields.at ?? START - HOUR),
      }));
      for (let i = 0; i < values.length; i += 500) {
        await handle.db.insert(aiUsage).values(values.slice(i, i + 500));
      }
    };
    const state = async () =>
      rows<{ paused_reason: string | null; paused_until: Date | string | null }>(
        await handle.db.execute(sql`select paused_reason, paused_until from ai.ai_state`),
      )[0];
    const notices = async () =>
      rows<{ data: { kind: string; reason: string } }>(
        await handle.db.execute(sql`select data from public.notifications order by created_at`),
      ).map((r) => r.data);
    const code = async (promise: Promise<unknown>) => {
      const error = await promise.then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(AiRuntimeError);
      return (error as AiRuntimeError).code;
    };
    /** A prompt estimated at exactly `tokens`. */
    const prompt = (tokens: number) => ({ prompt: 'x'.repeat(tokens * 4) });

    beforeAll(async () => {
      handle = await createAiDatabase(driver);
      h = await createHarness(handle);
      provider = await h.addProvider('openai');
      other = await h.addProvider('anthropic');
    });
    afterAll(async () => {
      await h?.close();
      await handle?.close();
    });
    beforeEach(async () => {
      await resetAi(handle);
      h.fake.reset();
      h.clock.now = START;
      await h.setAi(fakeAiSettings(provider));
      await h.setTimeZone('America/New_York');
    });

    it('makes a call that reaches the token ceiling exactly and refuses the next', async () => {
      h.fake.on().always({ text: 'ok', usage: { inputTokens: 1, outputTokens: 0 } });
      await seed(1, { tokens: AI_LIMITS.dailyTokens - 100 });
      await h.runtime.text(h.ctx, 'fast', prompt(100));
      expect(await code(h.runtime.text(h.ctx, 'fast', prompt(100)))).toBe('daily_ceiling');
      expect(h.fake.calls).toHaveLength(1);
      const paused = await state();
      expect(paused?.paused_reason).toBe('daily_ceiling');
      expect(new Date(paused!.paused_until!).getTime()).toBe(NEXT_MIDNIGHT);
      // Paused: not made, and no second notification.
      expect(await code(h.runtime.text(h.ctx, 'fast', prompt(1)))).toBe('paused');
      expect(await code(h.runtime.classify(h.ctx, classifyRequest(['a'])))).toBe('paused');
      expect(await notices()).toEqual([{ kind: 'ai_paused', reason: 'daily_ceiling' }]);
      expect(h.fake.calls).toHaveLength(1);
    });

    it('counts only the local day, and only live and preview calls', async () => {
      h.fake.on().always({ text: 'ok', usage: { inputTokens: 1, outputTokens: 0 } });
      await seed(1, { tokens: AI_LIMITS.dailyTokens, at: DAY_START - 1 });
      await seed(1, { tokens: AI_LIMITS.dailyTokens, kind: 'backfill' });
      await seed(1, { tokens: AI_LIMITS.dailyTokens - 200, kind: 'preview', at: DAY_START });
      await h.runtime.text(h.ctx, 'fast', prompt(100));
      expect(await code(h.runtime.text(h.ctx, 'fast', prompt(250)))).toBe('daily_ceiling');
    });

    it('lets a backfill through a ceiling pause, uncounted, but not a provider pause', async () => {
      h.fake.on().always({ classify: [{ id: 'a', p: 0.9 }], usage: { inputTokens: 5000 } });
      await seed(1, { tokens: AI_LIMITS.dailyTokens });
      expect(await code(h.runtime.classify(h.ctx, classifyRequest(['a'])))).toBe('daily_ceiling');
      const outcome = await h.runtime.classify(
        { ...h.ctx, kind: 'backfill' },
        classifyRequest(['a']),
      );
      expect(outcome.results[0]).toMatchObject({ status: 'ok' });
      const kinds = rows<{ kind: string }>(
        await handle.db.execute(sql`select kind from ai.ai_usage where input_tokens = 5000`),
      ).map((r) => r.kind);
      expect(kinds).toEqual(['backfill']);

      await resetAi(handle);
      await h.setAi(fakeAiSettings(provider));
      h.fake.reset();
      h.fake.on().reply({ error: 'auth' });
      expect(await code(h.runtime.text(h.ctx, 'fast', prompt(1)))).toBe('provider_auth');
      expect(
        await code(h.runtime.classify({ ...h.ctx, kind: 'backfill' }, classifyRequest(['a']))),
      ).toBe('paused');
    });

    it('allows 1,000 labeling calls a day and refuses the 1,001st', async () => {
      h.fake.on().always({ classify: [{ id: 'a', p: 0.2 }], usage: { inputTokens: 1 } });
      await seed(AI_LIMITS.dailyLabelingCalls - 1, { tier: 'classify', kind: 'preview' });
      // Text calls and failed calls are not labeling calls.
      await seed(50, { tier: 'fast' });
      await h.runtime.classify(h.ctx, classifyRequest(['a']));
      expect(await code(h.runtime.classify(h.ctx, classifyRequest(['a'])))).toBe('daily_ceiling');
      expect(h.fake.calls).toHaveLength(1);
      // Hitting either ceiling pauses all AI for the day.
      expect(await code(h.runtime.text(h.ctx, 'fast', prompt(1)))).toBe('paused');
    });

    it('clears a ceiling pause at the next local midnight', async () => {
      h.fake.on().always({ text: 'ok', usage: { inputTokens: 1, outputTokens: 0 } });
      await seed(1, { tokens: AI_LIMITS.dailyTokens });
      expect(await code(h.runtime.text(h.ctx, 'fast', prompt(1)))).toBe('daily_ceiling');
      h.clock.now = NEXT_MIDNIGHT - 1;
      expect(await code(h.runtime.text(h.ctx, 'fast', prompt(1)))).toBe('paused');
      h.clock.now = NEXT_MIDNIGHT;
      expect((await h.runtime.text(h.ctx, 'fast', prompt(1))).value).toBe('ok');
      expect((await state())?.paused_reason).toBeNull();
    });

    it('resumes a ceiling pause only after local midnight', async () => {
      await seed(1, { tokens: AI_LIMITS.dailyTokens });
      h.fake.on().always({ text: 'ok' });
      expect(await code(h.runtime.text(h.ctx, 'fast', prompt(1)))).toBe('daily_ceiling');
      expect(await h.command(AI_COMMANDS.resume, {})).toMatchObject({
        status: 'applied',
        result: { resumed: false, pausedReason: 'daily_ceiling', skipped: 0 },
      });
      h.clock.now = NEXT_MIDNIGHT + HOUR;
      expect(await h.command(AI_COMMANDS.resume, {})).toMatchObject({
        status: 'applied',
        result: { resumed: true, pausedReason: null },
      });
      expect((await state())?.paused_reason).toBeNull();
    });

    it('keeps a provider pause until Resume succeeds', async () => {
      h.fake.on().reply({ error: 'unreachable' });
      expect(await code(h.runtime.text(h.ctx, 'fast', prompt(1)))).toBe('provider_unreachable');
      expect((await state())?.paused_reason).toBe('provider_unreachable');
      // Still failing: Resume does not clear it.
      h.fake.on().reply({ error: 'unreachable' });
      expect(await h.command(AI_COMMANDS.resume, {})).toMatchObject({
        result: { resumed: false, pausedReason: 'provider_unreachable' },
      });
      // A day passing does not clear a provider pause.
      h.clock.now = NEXT_MIDNIGHT + HOUR;
      expect(await code(h.runtime.text(h.ctx, 'fast', prompt(1)))).toBe('paused');
      // The provider answers again: Resume clears it and calls run.
      h.fake.on().reply({ text: 'OK' });
      expect(await h.command(AI_COMMANDS.resume, {})).toMatchObject({
        result: { resumed: true, pausedReason: null },
      });
      h.fake.on().reply({ text: 'back' });
      expect((await h.runtime.text(h.ctx, 'fast', prompt(1))).value).toBe('back');
      expect(await notices()).toEqual([{ kind: 'ai_paused', reason: 'provider_unreachable' }]);
    });

    it('resumes with nothing paused', async () => {
      expect(await h.command(AI_COMMANDS.resume, {})).toMatchObject({
        result: { resumed: true, pausedReason: null, skipped: 0 },
      });
    });

    describe('review fixes', () => {
      it('ends a ceiling pause at local midnight without an AI call, running resume hooks once', async () => {
        const hooked: string[] = [];
        const hooks = resumeHooks(h.ai.deps);
        hooks.push((_tx, user) => {
          hooked.push(user.userId);
          return Promise.resolve({ skipped: 2 });
        });
        try {
          await seed(1, { tokens: AI_LIMITS.dailyTokens });
          h.fake.on().always({ text: 'ok' });
          expect(await code(h.runtime.text(h.ctx, 'fast', prompt(1)))).toBe('daily_ceiling');
          // The expiry job is queued at the pause's end.
          const queued = rows<{ run_at: Date | string; payload: { userId: string } }>(
            await handle.db.execute(
              sql`select run_at, payload from public.jobs where kind = ${PAUSE_EXPIRY_JOB}`,
            ),
          );
          expect(queued).toHaveLength(1);
          expect(new Date(queued[0]!.run_at).getTime()).toBe(NEXT_MIDNIGHT);
          expect(queued[0]!.payload.userId).toBe(h.ctx.userId);

          // Before midnight nothing changes.
          h.clock.now = NEXT_MIDNIGHT - 1;
          expect((await effectiveAiState(h.ai.deps, h.ctx))?.pausedReason).toBe('daily_ceiling');
          // At midnight the job ends it, with no AI call made.
          h.clock.now = NEXT_MIDNIGHT;
          const notified: string[] = [];
          const job = h.ai.module.jobs![PAUSE_EXPIRY_JOB]!;
          await job.handle({
            db: handle.db,
            job: { payload: queued[0]!.payload },
            notifyChanges: (_org: string, seq: string) => notified.push(seq),
          } as never);
          expect((await state())?.paused_reason).toBeNull();
          expect(hooked).toEqual([h.ctx.userId]);
          expect(notified).toHaveLength(1);
          // Reading it again does not run the hooks again.
          expect((await effectiveAiState(h.ai.deps, h.ctx))?.pausedReason).toBeNull();
          expect(hooked).toHaveLength(1);
          expect(h.fake.calls).toHaveLength(0);
        } finally {
          hooks.length = 0;
        }
      });

      it('clears an expired ceiling pause wherever the state is read', async () => {
        await seed(1, { tokens: AI_LIMITS.dailyTokens });
        h.fake.on().always({ text: 'ok' });
        expect(await code(h.runtime.text(h.ctx, 'fast', prompt(1)))).toBe('daily_ceiling');
        h.clock.now = NEXT_MIDNIGHT + HOUR;
        expect((await effectiveAiState(h.ai.deps, h.ctx))?.pausedReason).toBeNull();
        expect((await state())?.paused_reason).toBeNull();
      });

      it('lets only one of two concurrent calls through the last of the budget', async () => {
        h.fake.on().always({ text: 'ok', usage: { inputTokens: 100, outputTokens: 0 } });
        await seed(1, { tokens: AI_LIMITS.dailyTokens - 150 });
        const outcomes = await Promise.allSettled([
          h.runtime.text(h.ctx, 'fast', prompt(100)),
          h.runtime.text(h.ctx, 'fast', prompt(100)),
        ]);
        expect(outcomes.map((o) => o.status).sort()).toEqual(['fulfilled', 'rejected']);
        const reasons: unknown[] = outcomes.flatMap((o) =>
          o.status === 'rejected' ? [o.reason as unknown] : [],
        );
        expect(reasons).toHaveLength(1);
        expect((reasons[0] as AiRuntimeError).code).toBe('daily_ceiling');
        expect(h.fake.calls).toHaveLength(1);
      });

      it('counts failed and rate-limited labeling attempts toward the labeling-call ceiling', async () => {
        h.fake.on().always({ classify: [{ id: 'a', p: 0.2 }] });
        await seed(AI_LIMITS.dailyLabelingCalls, { tier: 'classify', outcome: 'error' });
        expect(await code(h.runtime.classify(h.ctx, classifyRequest(['a'])))).toBe('daily_ceiling');
        expect(h.fake.calls).toHaveLength(0);
      });

      it('probes the providers marked failing, and counts a rate limit as reachable', async () => {
        await h.setAi(
          fakeAiSettings(provider, {
            overrides: {
              tiers: {
                classify: null,
                fast: { providerId: provider, model: 'fake-fast' },
                standard: { providerId: other, model: 'fake-standard' },
                strong: null,
              },
            },
          }),
        );
        h.fake.on({ providerId: other }).reply({ error: 'auth' });
        expect(await code(h.runtime.text(h.ctx, 'standard', prompt(1)))).toBe('provider_auth');
        // The fast tier answers, but the failing provider still refuses the key.
        h.fake.on({ providerId: provider }).always({ text: 'OK' });
        h.fake.on({ providerId: other }).reply({ error: 'auth' });
        expect(await h.command(AI_COMMANDS.resume, {})).toMatchObject({
          result: { resumed: false, pausedReason: 'provider_auth' },
        });
        expect(h.fake.calls.at(-1)).toMatchObject({ providerId: other, model: 'fake-standard' });
        // Rate limited: reached and authenticated, so it resumes.
        h.fake.on({ providerId: other }).reply({ error: 'rate_limited' });
        expect(await h.command(AI_COMMANDS.resume, {})).toMatchObject({
          result: { resumed: true, pausedReason: null },
        });
      });
    });

    it('publishes the paused state as the ai_state entity', async () => {
      h.fake.on().reply({ error: 'auth' });
      await code(h.runtime.text(h.ctx, 'fast', prompt(1)));
      const changes = rows<{ entity: string; entity_id: string; data: { pausedReason: string } }>(
        await handle.db.execute(
          sql`select entity, entity_id, data from public.changes where entity in ('ai_state', 'ai_provider') order by seq desc limit 2`,
        ),
      );
      expect(changes.map((c) => c.entity).sort()).toEqual(['ai_provider', 'ai_state']);
      const stateChange = changes.find((c) => c.entity === 'ai_state')!;
      expect(stateChange).toMatchObject({
        entity_id: h.ctx.userId,
        data: { pausedReason: 'provider_auth' },
      });
      const snapshot = await h.app.inject({
        method: 'GET',
        url: `/v1/snapshot?scope=user:${h.ctx.userId}&entity=ai_state`,
      });
      expect(snapshot.statusCode).toBeLessThan(500);
    });
  });
}
