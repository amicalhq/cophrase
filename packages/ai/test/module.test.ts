// SPDX-License-Identifier: AGPL-3.0-only

// The module assembles every folder's part: one module id, its migrations, the `ai` capability per
// deployment, and duplicate definitions refused.
import { newId } from '@cophrase/ids';
import { defineCommand, type CapabilityContext } from '@cophrase/server';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AI_PARTS, createAiModule, mergeParts, type AiPart } from '../src/index.ts';
import { FakeAiProvider } from '../src/testing/index.ts';
import { DRIVERS, createAiDatabase } from './helpers.ts';

const command = (type: string) =>
  defineCommand({ type, payload: z.strictObject({}), handle: () => Promise.resolve(null) });

function ctx(deployment: 'embedded' | 'remote'): CapabilityContext {
  return {
    deployment,
    userId: newId('usr'),
    organizationId: newId('org'),
    actor: 'user:test',
    authMethod: 'local',
    role: 'owner',
    db: undefined as never,
  };
}

describe('createAiModule', () => {
  it('requires mail, migrates schema ai and backs up its local-only tables', () => {
    const { module, deps } = createAiModule({ adapters: new FakeAiProvider().adapters() });
    expect(module.id).toBe('ai');
    expect(module.requires?.modules).toEqual(['mail']);
    expect(module.migrations?.schema).toBe('ai');
    // Providers, skills, automations, briefs, memories, memory tombstones, embedding models, webhook
    // endpoints and their subscriptions.
    expect(module.localData?.tables).toHaveLength(9);
    expect(deps.adapters?.model).toBeInstanceOf(FakeAiProvider);
    expect(() => deps.database()).toThrow(/not attached/);
    expect(AI_PARTS).toHaveLength(21);
  });

  it('reports runs-while-closed only outside the desktop app, semantic search with embedding models', async () => {
    const { module } = createAiModule();
    const capabilities = module.capabilities as (c: CapabilityContext) => unknown;
    // No adapters: no provider for work on mail.
    const off = { version: 1, enabled: false, reason: 'no_provider' };
    expect(await capabilities(ctx('embedded'))).toEqual({
      aiMailWork: off,
      aiAcrossWorkspaces: off,
      ai: {
        version: 1,
        runsWhileClosed: false,
        localModels: true,
        semanticSearch: false,
        webhookSubscriptions: true,
      },
    });
    expect(await capabilities(ctx('remote'))).toEqual({
      aiMailWork: off,
      aiAcrossWorkspaces: off,
      ai: {
        version: 1,
        runsWhileClosed: true,
        localModels: false,
        semanticSearch: false,
        webhookSubscriptions: true,
      },
    });
    // Semantic search needs an adapter with embedding models.
    const withEmbeddings = createAiModule({ adapters: new FakeAiProvider().adapters() }).module
      .capabilities as (c: CapabilityContext) => unknown;
    const handle = await createAiDatabase(DRIVERS[0]!);
    try {
      expect(await withEmbeddings({ ...ctx('embedded'), db: handle.db })).toMatchObject({
        ai: { semanticSearch: true },
        // Adapters, but no provider the person may use here.
        aiMailWork: off,
      });
    } finally {
      await handle.close();
    }
  });

  it('merges parts and refuses a command, entity or job defined twice', () => {
    const a: AiPart = () => ({ commands: [command('ai.test.one')] });
    const b: AiPart = () => ({
      commands: [command('ai.test.two')],
      jobs: { 'ai.test': { handle: () => Promise.resolve() } },
    });
    const { module } = createAiModule({}, [a, b]);
    expect(module.commands?.map((c) => c.type)).toEqual(['ai.test.one', 'ai.test.two']);
    expect(Object.keys(module.jobs ?? {})).toEqual(['ai.test']);
    expect(() => mergeParts([a({} as never), a({} as never)])).toThrow(/defined twice/);
    expect(() => mergeParts([b({} as never), b({} as never)])).toThrow(/defined twice/);
    expect(() =>
      createAiModule({}, [() => ({ jobs: { 'mail.x': { handle: () => Promise.resolve() } } })]),
    ).toThrow(/must start with its id/);
  });
});
