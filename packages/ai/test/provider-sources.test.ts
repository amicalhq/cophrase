// SPDX-License-Identifier: AGPL-3.0-only

// Provider sources (a sample one): the workspace's row reports the source's id and name and that
// it picks its own model; with no tier chosen calls run on it, its model for the tier and its
// label as the model callers see; the source is told of every call with its token counts, in the
// transaction that writes the usage row; a refusal falls back to the person's own provider,
// pauses with the source's own reason when nothing else answers, keeps own providers running
// while paused and lifts once the source admits again; a failure on the source's side pauses
// nobody and ends `source_unavailable`.
import { AiProvider, type AiSettings } from '@cophrase/contracts';
import { trustedScope, type DatabaseHandle } from '@cophrase/db';
import { type Id } from '@cophrase/ids';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  sourceProviderId,
  syncSourceProvider,
  type Admission,
  type ProviderSource,
  type SourceCall,
  type SourceFailure,
} from '../src/provider-sources.ts';
import { toAiProvider } from '../src/providers/repository.ts';
import { effectiveAiState } from '../src/runtime/paused.ts';
import { readAiState } from '../src/runtime/state.ts';
import { AiRuntimeError } from '../src/runtime/index.ts';
import { aiProviders } from '../src/schema.ts';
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

async function caught(promise: Promise<unknown>): Promise<AiRuntimeError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AiRuntimeError);
  return error as AiRuntimeError;
}

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`provider sources (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let own: Id<'aip'>;
    let row: Id<'aip'>;
    let admission: Admission = { ok: true };
    let recordInTransaction = true;
    const recorded: SourceCall[] = [];
    const failures: SourceFailure[] = [];
    const source: ProviderSource = {
      id: 'sample',
      providerType: 'openai',
      displayName: 'Sample AI',
      modelLabel: (tier) => `Sample ${tier}`,
      endpoint: () => ({ apiKey: 'sample-key-not-real', baseUrl: null }),
      adapter: undefined as unknown as FakeAiProvider,
      model: (tier) => modelForTier(tier === 'embedding' ? 'fast' : tier),
      available: () => Promise.resolve(true),
      admit: () => Promise.resolve(admission),
      async recordCall(tx, call) {
        // Runs where the usage row is written: the row is visible here.
        const [written] = rows<{ id: string }>(
          await tx.execute(sql`select id from ai.ai_usage where id = ${call.usageId}`),
        );
        recordInTransaction &&= written?.id === call.usageId;
        recorded.push(call);
      },
      failed: (failure) => failures.push(failure),
    };
    /** No tier chosen: calls run on the sources available to the workspace. */
    const noTiers = (): AiSettings => fakeAiSettings(own, { tiers: [] });
    const state = async () =>
      rows<{ paused_reason: string | null }>(
        await handle.db.execute(sql`select paused_reason from ai.ai_state`),
      )[0] ?? null;

    beforeAll(async () => {
      handle = await createAiDatabase(driver);
      h = await createHarness(handle, { module: { providerSources: [source] } });
      (source as { adapter: unknown }).adapter = h.fake;
      own = await h.addProvider('anthropic');
      row = sourceProviderId('sample', h.identity.organizationId);
      await syncSourceProvider(handle.db, source, trustedScope(h.identity.organizationId), true);
    });
    afterAll(async () => {
      await h?.close();
      await handle?.close();
    });
    beforeEach(async () => {
      await resetAi(handle);
      h.fake.reset();
      admission = { ok: true };
      recordInTransaction = true;
      recorded.length = 0;
      failures.length = 0;
      await h.setAi(noTiers());
    });

    it("reports the source's id and name and that its row picks its own model", async () => {
      const [stored] = await handle.db
        .select()
        .from(aiProviders)
        .where(sql`${aiProviders.id} = ${row}`);
      const entity = AiProvider.parse(toAiProvider(stored!));
      expect(entity).toMatchObject({
        id: row,
        ownerType: 'source',
        ownerId: h.identity.organizationId,
        providerType: 'sample',
        displayName: 'Sample AI',
        hasKey: false,
        picksOwnModel: true,
      });
      const [mine] = await handle.db
        .select()
        .from(aiProviders)
        .where(sql`${aiProviders.id} = ${own}`);
      expect(toAiProvider(mine!)).toMatchObject({
        providerType: 'anthropic',
        picksOwnModel: false,
      });
    });

    it('runs on the source with no tier chosen and tells it of the call', async () => {
      h.fake.on({ providerId: row }).reply({ text: 'from the source' });
      const result = await h.runtime.text(h.ctx, 'standard', { prompt: 'Hi' });
      expect(result).toEqual({
        value: 'from the source',
        providerId: row,
        model: 'Sample standard',
      });
      expect(h.fake.calls.map((call) => call.model)).toEqual([modelForTier('standard')]);
      const [usage] = rows<{ id: string; input_tokens: number; output_tokens: number }>(
        await handle.db.execute(sql`select id, input_tokens, output_tokens from ai.ai_usage`),
      );
      expect(recorded).toEqual([
        {
          usageId: usage!.id,
          organizationId: h.identity.organizationId,
          userId: h.identity.userId,
          runId: null,
          sourceOrganizationId: h.identity.organizationId,
          tier: 'standard',
          kind: 'live',
          model: modelForTier('standard'),
          outcome: 'ok',
          inputTokens: usage!.input_tokens,
          cachedInputTokens: 0,
          outputTokens: usage!.output_tokens,
          at: expect.any(Date) as Date,
        },
      ]);
      expect(recordInTransaction).toBe(true);
    });

    it('falls back past a refusal to the own provider without pausing', async () => {
      admission = { ok: false, reason: 'sample_limit', until: null };
      await h.setAi(
        fakeAiSettings(row, {
          overrides: { fallback: [{ providerId: own, model: 'fake-strong' }] },
        }),
      );
      h.fake.on({ providerId: own }).always({ text: 'from my key' });
      const result = await h.runtime.text(h.ctx, 'fast', { prompt: 'Hi' });
      expect(result).toMatchObject({ value: 'from my key', providerId: own });
      expect(await state()).toBeNull();
      expect(recorded).toEqual([]);
    });

    it("pauses with the source's reason, keeps own providers running and lifts", async () => {
      const until = new Date(h.clock.now + 86_400_000);
      admission = { ok: false, reason: 'sample_limit', until };
      const refused = await caught(h.runtime.text(h.ctx, 'fast', { prompt: 'Hi' }));
      expect(refused).toMatchObject({ code: 'paused', reason: 'sample_limit' });
      expect(await state()).toMatchObject({ paused_reason: 'sample_limit' });
      expect((await readAiState(handle.db, h.ctx))?.pausedUntil?.getTime()).toBe(until.getTime());
      expect(h.fake.calls).toEqual([]);

      // Paused for a source's reason: the person's own provider still answers.
      await h.setAi(fakeAiSettings(own));
      h.fake.on({ providerId: own }).always({ text: 'from my key' });
      expect((await h.runtime.text(h.ctx, 'fast', { prompt: 'Hi' })).value).toBe('from my key');
      expect(await state()).toMatchObject({ paused_reason: 'sample_limit' });

      // Calls through the source are still refused at the source.
      await h.setAi(noTiers());
      expect((await caught(h.runtime.text(h.ctx, 'fast', { prompt: 'Hi' }))).reason).toBe(
        'sample_limit',
      );

      // The source admits again: the pause lifts where the state is read.
      admission = { ok: true };
      expect((await effectiveAiState(h.ai.deps, h.ctx))?.pausedReason ?? null).toBeNull();
    });

    it('resumes a source pause only once no available source refuses', async () => {
      admission = { ok: false, reason: 'sample_limit', until: null };
      await caught(h.runtime.text(h.ctx, 'fast', { prompt: 'Hi' }));
      const refused = await h.command('ai.state.resume', {});
      expect(refused).toMatchObject({
        status: 'applied',
        result: { resumed: false, pausedReason: 'sample_limit' },
      });
      admission = { ok: true };
      const resumed = await h.command('ai.state.resume', {});
      expect(resumed).toMatchObject({ status: 'applied', result: { resumed: true } });
      expect((await state())?.paused_reason ?? null).toBeNull();
    });

    it('refuses a source reason that is malformed or a built-in one', async () => {
      for (const reason of ['provider_auth', 'Sample limit']) {
        admission = { ok: false, reason, until: null };
        await expect(h.runtime.text(h.ctx, 'fast', { prompt: 'Hi' })).rejects.toThrow(
          /refused with reason/,
        );
      }
      expect(await state()).toBeNull();
    });

    it('reads the AI state when a source gives a bad reason, failing only calls through it', async () => {
      admission = { ok: false, reason: 'sample_limit', until: null };
      await caught(h.runtime.text(h.ctx, 'fast', { prompt: 'Hi' }));
      expect(await state()).toMatchObject({ paused_reason: 'sample_limit' });
      for (const reason of ['provider_auth', 'Sample limit']) {
        admission = { ok: false, reason, until: null };
        // Not a refusal when the state is read: the source's pause lifts, the read succeeds.
        expect((await effectiveAiState(h.ai.deps, h.ctx))?.pausedReason ?? null).toBeNull();
        // A call through the source still fails before it runs.
        await expect(h.runtime.text(h.ctx, 'fast', { prompt: 'Hi' })).rejects.toThrow(
          /refused with reason/,
        );
      }
      expect(h.fake.calls).toEqual([]);
    });

    it("ends source_unavailable on a failure on the source's side, pausing nobody", async () => {
      h.fake.on({ providerId: row }).reply({ error: 'unreachable' });
      const failed = await caught(h.runtime.text(h.ctx, 'fast', { prompt: 'Hi' }));
      expect(failed.code).toBe('source_unavailable');
      expect(await state()).toBeNull();
      expect(failures).toMatchObject([
        { organizationId: h.identity.organizationId, tier: 'fast', kind: 'unreachable' },
      ]);
      // The failed attempt is still reported to the source.
      expect(recorded.map((call) => call.outcome)).toEqual(['error']);
    });
  });
}
