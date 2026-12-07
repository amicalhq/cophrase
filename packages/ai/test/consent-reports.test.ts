// SPDX-License-Identifier: AGPL-3.0-only

// Consent and reports on PGlite and Postgres: a model call without the acknowledgement is
// refused with `consent_required` (and `not_configured` only when no model is chosen), before
// anything reaches the provider; `ai.consent.set` records and withdraws it in the `ai` setting
// and the `ai` capability reports it with the companies content goes to; `ai.output.report`
// stores one report per run and user, refuses other users' runs, and goes with the account.
import {
  AI_COMMANDS,
  AI_CONSENT_REQUIRED,
  AiCapability,
  AiSettings,
  CapabilitiesResponse,
  type AiConsentState,
} from '@cophrase/contracts';
import { userSettings, type DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { aiLifecycle } from '../src/lifecycle.ts';
import type { ProviderSource } from '../src/provider-sources.ts';
import { createRun } from '../src/runs/index.ts';
import { AiRuntimeError } from '../src/runtime/index.ts';
import { aiOutputReports } from '../src/schema.ts';
import { modelForTier, type FakeAiProvider } from '../src/testing/index.ts';
import {
  createAiDatabase,
  createHarness,
  DRIVERS,
  fakeAiSettings,
  resetAi,
  rows,
  type Harness,
} from './helpers.ts';
import { colleague } from './run-helpers.ts';

async function caught(promise: Promise<unknown>): Promise<AiRuntimeError> {
  return promise.then(
    () => {
      throw new Error('expected the call to fail');
    },
    (error: unknown) => error as AiRuntimeError,
  );
}

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`ai consent and reports (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let provider: Id<'aip'>;

    async function consent(app = h.app): Promise<AiConsentState | undefined> {
      const response = await app.inject({ method: 'GET', url: '/v1/capabilities' });
      const body = CapabilitiesResponse.parse(response.json());
      return AiCapability.parse(body.capabilities.ai).consent;
    }

    async function storedAi(): Promise<{ value: AiSettings; revision: number } | undefined> {
      const [row] = await handle.db
        .select()
        .from(userSettings)
        .where(and(eq(userSettings.userId, h.identity.userId), eq(userSettings.key, 'ai')));
      return row ? { value: AiSettings.parse(row.value), revision: row.revision } : undefined;
    }

    beforeAll(async () => {
      handle = await createAiDatabase(driver);
      h = await createHarness(handle);
      provider = await h.addProvider('openai');
    });
    afterAll(async () => {
      await h?.close();
      await handle?.close();
    });
    beforeEach(async () => {
      await resetAi(handle);
      await handle.db.execute(sql`delete from ai.ai_output_reports`);
      await handle.db.execute(sql`delete from ai.ai_runs`);
      h.fake.reset();
      h.ai.deps.adapters = h.fake.adapters();
    });

    describe('the runtime', () => {
      it('refuses a call without consent with its own code, before the provider', async () => {
        await h.setAi(fakeAiSettings(provider, { overrides: { dataSharingAcknowledgedAt: null } }));
        const error = await caught(h.runtime.text(h.ctx, 'fast', { prompt: 'Hi' }));
        expect(error).toBeInstanceOf(AiRuntimeError);
        expect(error.code).toBe(AI_CONSENT_REQUIRED);
        expect(h.fake.calls).toHaveLength(0);
      });

      it('answers not_configured without a model, whatever the consent', async () => {
        await h.setAi(AiSettings.parse({ dataSharingAcknowledgedAt: null }));
        expect((await caught(h.runtime.text(h.ctx, 'fast', { prompt: 'Hi' }))).code).toBe(
          'not_configured',
        );
        expect(h.fake.calls).toHaveLength(0);
      });
    });

    describe('ai.consent.set', () => {
      it('records the agreement in the ai setting, keeping the rest, and AI runs', async () => {
        await h.setAi(fakeAiSettings(provider, { overrides: { dataSharingAcknowledgedAt: null } }));
        const before = await storedAi();
        expect(await consent()).toEqual({ acknowledgedAt: null, processors: ['OpenAI'] });

        const agreed = await h.command(AI_COMMANDS.setConsent, { agreed: true });
        expect(agreed).toMatchObject({
          status: 'applied',
          result: { acknowledgedAt: new Date(h.clock.now).toISOString() },
        });
        const after = await storedAi();
        expect(after!.revision).toBe(before!.revision + 1);
        expect(after!.value).toEqual({
          ...before!.value,
          dataSharingAcknowledgedAt: new Date(h.clock.now).toISOString(),
        });
        expect(await consent()).toEqual({
          acknowledgedAt: new Date(h.clock.now).toISOString(),
          processors: ['OpenAI'],
        });
        h.fake.on().always({ text: 'ok' });
        await expect(h.runtime.text(h.ctx, 'fast', { prompt: 'Hi' })).resolves.toBeDefined();
        expect(h.fake.calls).toHaveLength(1);
      });

      it('keeps the first agreement, withdraws, and writes a setting that was never stored', async () => {
        expect(await storedAi()).toBeUndefined();
        const first = new Date(h.clock.now).toISOString();
        await h.command(AI_COMMANDS.setConsent, { agreed: true });
        expect((await storedAi())!.value).toEqual(
          AiSettings.parse({ dataSharingAcknowledgedAt: first }),
        );
        h.clock.now += 60_000;
        const again = await h.command(AI_COMMANDS.setConsent, { agreed: true });
        expect(again).toMatchObject({ result: { acknowledgedAt: first } });
        expect((await storedAi())!.revision).toBe(1);

        const withdrawn = await h.command(AI_COMMANDS.setConsent, { agreed: false });
        expect(withdrawn).toMatchObject({ status: 'applied', result: { acknowledgedAt: null } });
        expect((await storedAi())!.value.dataSharingAcknowledgedAt).toBeNull();
        // No model is chosen: nothing to name.
        expect(await consent()).toEqual({ acknowledgedAt: null, processors: [] });
      });

      it('refuses a payload it does not know', async () => {
        const response = await h.command(AI_COMMANDS.setConsent, { agreed: 'yes' });
        expect(response).toMatchObject({ code: 'bad_request' });
      });
    });

    describe('the consent capability', () => {
      it('names the company behind each chosen provider', async () => {
        const anthropic = await h.addProvider('anthropic');
        const local = await h.addProvider('openai_compatible', { displayName: 'Office models' });
        const settings = fakeAiSettings(provider, { tiers: ['fast'] });
        await h.setAi(
          AiSettings.parse({
            ...settings,
            tiers: {
              ...settings.tiers,
              standard: { providerId: anthropic, model: 'claude-test' },
            },
            fallback: [{ providerId: local, model: 'llama' }],
          }),
        );
        const state = await consent();
        expect(state!.acknowledgedAt).toBe('2026-01-01T00:00:00.000Z');
        expect([...state!.processors].sort()).toEqual(['Anthropic', 'Office models', 'OpenAI']);
      });

      it('names a provider source by its vendor', async () => {
        const sample: ProviderSource = {
          id: 'sample',
          providerType: 'anthropic',
          displayName: 'Sample AI',
          modelLabel: (tier) => `sample-${tier}`,
          endpoint: () => ({ apiKey: 'sample-key-not-real', baseUrl: null }),
          adapter: undefined as unknown as FakeAiProvider,
          model: (tier) => modelForTier(tier === 'embedding' ? 'fast' : tier),
          available: () => Promise.resolve(true),
        };
        const other = await createHarness(handle, { module: { providerSources: [sample] } });
        try {
          expect(await consent(other.app)).toEqual({
            acknowledgedAt: null,
            processors: ['Anthropic'],
          });
        } finally {
          await other.close();
        }
      });
    });

    describe('ai.output.report', () => {
      async function run(scope = h.ctx): Promise<Id<'run'>> {
        const id = newId('run');
        await createRun(
          handle.db,
          scope,
          { id, initiator: 'user', trigger: 'user', skill: { key: 'summarize', revision: 0 } },
          new Date(h.clock.now),
        );
        return id;
      }

      it('stores one report per run and user, replaced by a second one', async () => {
        const runId = await run();
        const first = await h.command(AI_COMMANDS.reportOutput, {
          runId,
          reason: 'inaccurate',
          note: '  The date is wrong  ',
        });
        expect(first).toMatchObject({
          status: 'applied',
          result: { reportedAt: new Date(h.clock.now).toISOString() },
        });
        h.clock.now += 1_000;
        await h.command(AI_COMMANDS.reportOutput, { runId, reason: 'offensive' });
        const stored = await handle.db.select().from(aiOutputReports);
        expect(stored).toHaveLength(1);
        expect(stored[0]).toMatchObject({
          runId,
          userId: h.identity.userId,
          organizationId: h.identity.organizationId,
          skillKey: 'summarize',
          reason: 'offensive',
          note: null,
        });
        expect(stored[0]!.updatedAt.getTime()).toBe(h.clock.now);
      });

      it("refuses another user's run, an unknown run and an unknown reason", async () => {
        const other = await colleague(handle, h.identity);
        const theirs = await run(other);
        for (const runId of [theirs, newId('run')]) {
          expect(
            await h.command(AI_COMMANDS.reportOutput, { runId, reason: 'harmful' }),
          ).toMatchObject({ status: 'rejected', error: { code: 'not_found' } });
        }
        const mine = await run();
        expect(
          await h.command(AI_COMMANDS.reportOutput, { runId: mine, reason: 'boring' }),
        ).toMatchObject({ code: 'bad_request' });
        expect(
          await h.command(AI_COMMANDS.reportOutput, {
            runId: mine,
            reason: 'other',
            note: 'x'.repeat(1001),
          }),
        ).toMatchObject({ code: 'bad_request' });
        expect(await handle.db.select().from(aiOutputReports)).toHaveLength(0);
      });

      it('keeps the report when the run goes, and drops it with the account', async () => {
        const runId = await run();
        await h.command(AI_COMMANDS.reportOutput, { runId, reason: 'privacy' });
        await handle.db.execute(sql`delete from ai.ai_runs`);
        expect(await handle.db.select().from(aiOutputReports)).toHaveLength(1);
        await aiLifecycle.purge!({
          db: handle.db,
          organizationId: h.identity.organizationId,
          userId: h.identity.userId,
        } as Parameters<NonNullable<typeof aiLifecycle.purge>>[0]);
        expect(
          rows(await handle.db.execute(sql`select count(*)::int as n from ai.ai_output_reports`)),
        ).toEqual([{ n: 0 }]);
      });
    });
  });
}
