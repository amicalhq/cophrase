// SPDX-License-Identifier: AGPL-3.0-only

// Provider rows: create, update and delete each type; keys only in `secrets`, never returned; base
// URLs resolving to private, loopback or link-local addresses refused outside the desktop app
// unless the server allows them (checked on save and again before each call); the provider test
// endpoint; and the pinned fetch connecting only to the checked address.
import {
  AI_COMMANDS,
  ORGANIZATION_SETTING_WRITE_ROLE,
  type AiProvider,
  type ProviderTestResult,
} from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { createEnvelopeCipher, ENVELOPE_FORMAT } from '@cophrase/mail';
import { createEnvKeyProvider, OrganizationKeys, requireRole } from '@cophrase/server';
import { sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  checkBaseUrl,
  pinnedAgentCount,
  pinnedFetch,
  resolveProvider,
  webhookUrlPolicy,
} from '../src/providers/index.ts';
import { providerCreateCommand, type AiPart } from '../src/index.ts';
import { AiRuntimeError } from '../src/runtime/index.ts';
import {
  createAiDatabase,
  createHarness,
  DRIVERS,
  fakeAiSettings,
  resetAi,
  rows,
  type Harness,
} from './helpers.ts';

/** A sample part a host adds: a command creating provider rows the workspace owns. */
const WORKSPACE_PROVIDER_CREATE = 'sample.workspace_provider.create';
const workspaceProviders: AiPart = (deps) => ({
  commands: [
    providerCreateCommand(deps, {
      type: WORKSPACE_PROVIDER_CREATE,
      ownerType: 'organization',
      authorize: (ctx) => requireRole(ctx, ORGANIZATION_SETTING_WRITE_ROLE),
      deployments: ['remote'],
    }),
  ],
});

const resolver = (map: Record<string, string[]>) => (hostname: string) =>
  map[hostname]
    ? Promise.resolve(
        map[hostname].map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
      )
    : Promise.reject(new Error('ENOTFOUND'));

describe('base URL policy', () => {
  const remote = { deployment: 'remote' as const, allowPrivate: false };
  const dns = resolver({
    'api.example.com': ['93.184.216.34'],
    'inside.example.com': ['10.0.0.5'],
    'metadata.example.com': ['169.254.169.254'],
    'mixed.example.com': ['93.184.216.34', '192.168.1.2'],
    'v6local.example.com': ['fe80::1'],
    'ula.example.com': ['fd00::1'],
  });

  it('refuses private, loopback and link-local targets outside the desktop app', async () => {
    const refused = [
      'http://127.0.0.1:11434/v1',
      'http://localhost:11434/v1',
      'http://ollama.local/v1',
      'http://[::1]:8080/v1',
      'https://inside.example.com/v1',
      'https://metadata.example.com/v1',
      'https://mixed.example.com/v1',
      'https://v6local.example.com/v1',
      'https://ula.example.com/v1',
      'http://169.254.169.254/latest',
      'http://10.1.2.3/v1',
    ];
    for (const url of refused) {
      expect(await checkBaseUrl(url, { ...remote, resolve: dns }), url).toMatchObject({
        ok: false,
        reason: 'blocked_address',
      });
    }
    expect(await checkBaseUrl('https://nowhere.example.com', { ...remote, resolve: dns })).toEqual({
      ok: false,
      reason: 'no_address',
    });
  });

  it('refuses bad syntax in every mode', async () => {
    for (const deployment of ['remote', 'embedded'] as const) {
      const policy = { deployment, allowPrivate: false, resolve: dns };
      expect(await checkBaseUrl('ftp://api.example.com', policy)).toMatchObject({
        reason: 'not_http',
      });
      expect(await checkBaseUrl('https://u:p@api.example.com', policy)).toMatchObject({
        reason: 'credentials',
      });
      expect(await checkBaseUrl('not a url', policy)).toMatchObject({ reason: 'invalid_url' });
    }
  });

  it('allows public hosts pinned to the checked address, and private ones when configured', async () => {
    expect(
      await checkBaseUrl('https://api.example.com/v1', { ...remote, resolve: dns }),
    ).toMatchObject({
      ok: true,
      pinned: { address: '93.184.216.34' },
    });
    const allowed = { ...remote, allowPrivate: true, resolve: dns };
    expect(await checkBaseUrl('https://inside.example.com/v1', allowed)).toMatchObject({
      ok: true,
      pinned: { address: '10.0.0.5' },
    });
    expect(await checkBaseUrl('http://127.0.0.1:11434/v1', allowed)).toMatchObject({ ok: true });
  });

  it('allows localhost in the desktop app without resolving', async () => {
    expect(
      await checkBaseUrl('http://localhost:11434/v1', {
        deployment: 'embedded',
        allowPrivate: false,
        resolve: () => Promise.reject(new Error('not called')),
      }),
    ).toMatchObject({ ok: true, pinned: null });
  });
});

describe('webhook egress policy (requireHttps)', () => {
  const dns = resolver({
    'hooks.example.com': ['93.184.216.34'],
    'inside.example.com': ['10.0.0.5'],
    'mixed.example.com': ['93.184.216.34', '192.168.1.2'],
  });
  const notCalled = () => Promise.reject(new Error('not called'));

  it('refuses http: outside the desktop app before resolving, even with private targets allowed', async () => {
    for (const allowPrivate of [false, true]) {
      const policy = { deployment: 'remote' as const, allowPrivate, requireHttps: true };
      for (const url of [
        'http://hooks.example.com/in',
        'http://127.0.0.1:8080/in',
        'http://localhost/in',
      ]) {
        expect(await checkBaseUrl(url, { ...policy, resolve: notCalled }), url).toEqual({
          ok: false,
          reason: 'not_https',
        });
      }
    }
  });

  it('keeps every other remote refusal under https:', async () => {
    const policy = { deployment: 'remote' as const, allowPrivate: false, requireHttps: true };
    for (const url of [
      'https://127.0.0.1/in',
      'https://localhost/in',
      'https://hooks.local/in',
      'https://[::1]/in',
      'https://inside.example.com/in',
      'https://mixed.example.com/in',
    ]) {
      expect(await checkBaseUrl(url, { ...policy, resolve: dns }), url).toMatchObject({
        ok: false,
        reason: 'blocked_address',
      });
    }
    expect(
      await checkBaseUrl('https://u:p@hooks.example.com/in', { ...policy, resolve: dns }),
    ).toMatchObject({ ok: false, reason: 'credentials' });
    expect(
      await checkBaseUrl('https://hooks.example.com/in', { ...policy, resolve: dns }),
    ).toMatchObject({ ok: true, pinned: { address: '93.184.216.34' } });
  });

  it('leaves the desktop app and provider base URLs unchanged', async () => {
    expect(
      await checkBaseUrl('http://localhost:8080/in', {
        deployment: 'embedded',
        allowPrivate: false,
        requireHttps: true,
        resolve: notCalled,
      }),
    ).toMatchObject({ ok: true, pinned: null });
    // Without requireHttps (provider base URLs), remote http: to a public host still passes.
    expect(
      await checkBaseUrl('http://hooks.example.com/v1', {
        deployment: 'remote',
        allowPrivate: false,
        resolve: dns,
      }),
    ).toMatchObject({ ok: true });
  });

  it('builds the webhook policy from its own private-target option, not the base URL one', async () => {
    expect(webhookUrlPolicy({})).toEqual({
      deployment: 'remote',
      allowPrivate: false,
      requireHttps: true,
    });
    expect(webhookUrlPolicy({ deployment: 'embedded' })).toMatchObject({ deployment: 'embedded' });
    expect(webhookUrlPolicy({ deployment: 'embedded' }, 'remote')).toMatchObject({
      deployment: 'remote',
    });
    const allowed = webhookUrlPolicy({ allowPrivateWebhookTargets: true, resolveHost: dns });
    expect(allowed).toMatchObject({ allowPrivate: true, requireHttps: true });
    expect(await checkBaseUrl('https://inside.example.com/in', allowed)).toMatchObject({
      ok: true,
      pinned: { address: '10.0.0.5' },
    });
    expect(await checkBaseUrl('http://inside.example.com/in', allowed)).toEqual({
      ok: false,
      reason: 'not_https',
    });
    // allowPrivateBaseUrls does not leak into the webhook policy.
    expect(
      webhookUrlPolicy({ allowPrivateBaseUrls: true } as Parameters<typeof webhookUrlPolicy>[0]),
    ).toMatchObject({ allowPrivate: false });
  });
});

describe('pinned fetch', () => {
  let server: Server;
  let port: number;
  beforeAll(async () => {
    server = createHttpServer((request, response) => {
      if (request.url === '/redirect') {
        response.statusCode = 307;
        response.setHeader('location', '/v1/models');
        response.end();
        return;
      }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ host: request.headers.host, path: request.url }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('connects to the checked address whatever the name resolves to later', async () => {
    const fetch = pinnedFetch('model.example.com', { address: '127.0.0.1', family: 4 });
    const response = await fetch(`http://model.example.com:${port}/v1/models`);
    expect(await response.json()).toEqual({
      host: `model.example.com:${port}`,
      path: '/v1/models',
    });
  });

  it('refuses redirects, even to the same host', async () => {
    const fetch = pinnedFetch('model.example.com', { address: '127.0.0.1', family: 4 });
    await expect(fetch(`http://model.example.com:${port}/redirect`)).rejects.toThrow();
  });

  it('reuses one agent per host and address', () => {
    const before = pinnedAgentCount();
    pinnedFetch('reuse.example.com', { address: '127.0.0.1', family: 4 });
    pinnedFetch('reuse.example.com', { address: '127.0.0.1', family: 4 });
    expect(pinnedAgentCount()).toBe(Math.min(before + 1, 32));
    for (let i = 0; i < 40; i += 1) {
      pinnedFetch(`many${i}.example.com`, { address: '127.0.0.1', family: 4 });
    }
    expect(pinnedAgentCount()).toBe(32);
  });

  it('refuses any other host', async () => {
    const fetch = pinnedFetch('model.example.com', { address: '127.0.0.1', family: 4 });
    await expect(fetch(`http://other.example.com:${port}/`)).rejects.toThrow();
  });
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`ai providers (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let direct: Harness;
    let remote: Harness;
    let remoteAllowing: Harness;

    const secrets = async () =>
      rows<{ id: string; kind: string; owner: string }>(
        await handle.db.execute(
          sql`select id, kind, owner from public.secrets where kind = 'ai.provider_key'`,
        ),
      );

    beforeAll(async () => {
      handle = await createAiDatabase(driver);
      direct = await createHarness(handle);
      remote = await createHarness(handle, { deployment: 'remote', parts: [workspaceProviders] });
      remoteAllowing = await createHarness(handle, {
        deployment: 'remote',
        module: { allowPrivateBaseUrls: true },
      });
      for (const h of [remote, remoteAllowing]) {
        h.dns.set('api.example.com', ['93.184.216.34']);
        h.dns.set('ollama.example.com', ['192.168.1.20']);
        h.dns.set('metadata.example.com', ['169.254.169.254']);
      }
    });
    afterAll(async () => {
      await direct?.close();
      await remote?.close();
      await remoteAllowing?.close();
      await handle?.close();
    });
    beforeEach(async () => {
      await resetAi(handle);
      direct.fake.reset();
    });

    it('creates, updates and deletes each provider type, keeping keys only in secrets', async () => {
      const created: AiProvider[] = [];
      for (const [providerType, extra] of [
        ['openai', { apiKey: 'test-openai-key' }],
        ['anthropic', { apiKey: 'test-anthropic-key' }],
        ['openai_compatible', { baseUrl: 'http://localhost:11434/v1' }],
      ] as const) {
        const response = await direct.command(AI_COMMANDS.createProvider, {
          id: newId('aip'),
          providerType,
          displayName: providerType,
          ...extra,
        });
        expect(response.status).toBe('applied');
        created.push((response as { result: AiProvider }).result);
      }
      expect(created.map((p) => [p.providerType, p.hasKey, p.status])).toEqual([
        ['openai', true, 'ok'],
        ['anthropic', true, 'ok'],
        ['openai_compatible', false, 'ok'],
      ]);
      const serialized = JSON.stringify(created);
      expect(serialized).not.toContain('test-openai-key');
      expect(serialized).not.toContain('apiKey');
      const stored = await secrets();
      expect(
        stored.filter((s) => s.owner === direct.identity.userId).length,
      ).toBeGreaterThanOrEqual(2);
      const raw = JSON.stringify(
        rows(
          await handle.db.execute(
            sql`select encode(ciphertext, 'escape') as c from public.secrets`,
          ),
        ),
      );
      expect(raw).not.toContain('test-openai-key');

      // The command log holds no key either.
      const logged = JSON.stringify(
        rows(
          await handle.db.execute(
            sql`select * from public.commands where type like 'ai.provider.%'`,
          ),
        ),
      );
      expect(logged).not.toContain('test-openai-key');

      const [openai] = created;
      const removed = await direct.command(AI_COMMANDS.updateProvider, {
        id: openai!.id,
        apiKey: null,
      });
      expect((removed as { result: AiProvider }).result.hasKey).toBe(false);
      const renamed = await direct.command(AI_COMMANDS.updateProvider, {
        id: openai!.id,
        displayName: 'Renamed',
        apiKey: 'test-new-key',
      });
      expect((renamed as { result: AiProvider }).result).toMatchObject({
        displayName: 'Renamed',
        hasKey: true,
      });
      const before = (await secrets()).length;
      expect((await direct.command(AI_COMMANDS.deleteProvider, { id: openai!.id })).status).toBe(
        'applied',
      );
      expect((await secrets()).length).toBe(before - 1);
      expect(
        rows(await handle.db.execute(sql`select id from ai.ai_providers where id = ${openai!.id}`)),
      ).toHaveLength(0);
      expect((await direct.command(AI_COMMANDS.deleteProvider, { id: openai!.id })).status).toBe(
        'rejected',
      );
    });

    it('seals keys under the organization data key with an envelope cipher', async () => {
      const keys = new OrganizationKeys({
        provider: createEnvKeyProvider([{ version: 1, key: randomBytes(32) }]),
      });
      const envelope = await createHarness(handle, {
        deployment: 'remote',
        module: { cipher: createEnvelopeCipher({ keys }) },
      });
      try {
        const response = await envelope.command(AI_COMMANDS.createProvider, {
          id: newId('aip'),
          providerType: 'openai',
          displayName: 'Envelope',
          apiKey: 'test-envelope-key',
        });
        expect(response.status).toBe('applied');
        const provider = (response as { result: AiProvider }).result;
        const [stored] = rows<{ format: number; key_version: number }>(
          await handle.db.execute(
            sql`select get_byte(s.ciphertext, 0) as format, s.key_version from public.secrets s
                join ai.ai_providers p on p.secret_id = s.id where p.id = ${provider.id}`,
          ),
        );
        expect(stored).toEqual({ format: ENVELOPE_FORMAT, key_version: 1 });
        expect(await keys.find(envelope.identity.organizationId)).toBeDefined();
        const resolved = await resolveProvider(
          envelope.ai.deps,
          handle.db,
          { organizationId: envelope.identity.organizationId, userId: envelope.identity.userId },
          provider.id,
        );
        expect(resolved.ok && resolved.provider.apiKey).toBe('test-envelope-key');
        // A server started with the wrong master key: an internal error, not `key_unreadable`.
        const wrongKeys = new OrganizationKeys({
          provider: createEnvKeyProvider([{ version: 1, key: randomBytes(32) }]),
        });
        wrongKeys.attach(handle.db);
        await expect(
          resolveProvider(
            {
              ...envelope.ai.deps,
              options: {
                ...envelope.ai.deps.options,
                cipher: createEnvelopeCipher({ keys: wrongKeys }),
              },
            },
            handle.db,
            { organizationId: envelope.identity.organizationId, userId: envelope.identity.userId },
            provider.id,
          ),
        ).rejects.toMatchObject({ code: 'internal' });
      } finally {
        await envelope.close();
      }
    });

    it('refuses an OpenAI-compatible provider without a base URL', async () => {
      const response = await direct.command(AI_COMMANDS.createProvider, {
        id: newId('aip'),
        providerType: 'openai_compatible',
        displayName: 'No URL',
      });
      // Refused by the payload schema (400), before the command runs.
      expect(response).toMatchObject({ code: 'bad_request' });
      const id = await direct.addProvider('openai_compatible');
      const cleared = await direct.command(AI_COMMANDS.updateProvider, { id, baseUrl: null });
      expect(cleared).toMatchObject({ status: 'rejected', error: { code: 'bad_request' } });
    });

    it('needs the key again to move a provider with a stored key to another base URL', async () => {
      // A part's command runs only where it says (here: not in the desktop app).
      expect(
        await direct.command(WORKSPACE_PROVIDER_CREATE, {
          id: newId('aip'),
          providerType: 'openai',
          displayName: 'Workspace',
          apiKey: 'test-key-not-real',
        }),
      ).toMatchObject({ code: 'bad_request' });
      remote.dns.set('compat.example.com', ['93.184.216.34']);
      remote.dns.set('elsewhere.example.com', ['93.184.216.35']);
      for (const [h, create] of [
        [direct, AI_COMMANDS.createProvider],
        [remote, WORKSPACE_PROVIDER_CREATE],
      ] as const) {
        const id = newId('aip');
        expect(
          await h.command(create, {
            id,
            providerType: 'openai_compatible',
            displayName: 'Keyed',
            baseUrl: 'https://compat.example.com/v1',
            apiKey: 'test-key-not-real',
          }),
          create,
        ).toMatchObject({ status: 'applied' });
        // The stored key would go to whoever runs the new endpoint: refused without a new key.
        expect(
          await h.command(AI_COMMANDS.updateProvider, {
            id,
            baseUrl: 'https://elsewhere.example.com/v1',
          }),
          create,
        ).toMatchObject({
          status: 'rejected',
          error: { code: 'bad_request', details: { reason: 'key_required' } },
        });
        // With a new key it moves; renaming or the same URL needs nothing.
        expect(
          await h.command(AI_COMMANDS.updateProvider, {
            id,
            baseUrl: 'https://elsewhere.example.com/v1',
            apiKey: 'another-test-key',
          }),
          create,
        ).toMatchObject({
          status: 'applied',
          result: { baseUrl: 'https://elsewhere.example.com/v1' },
        });
        expect(
          await h.command(AI_COMMANDS.updateProvider, {
            id,
            displayName: 'Renamed',
            baseUrl: 'https://elsewhere.example.com/v1',
          }),
          create,
        ).toMatchObject({ status: 'applied' });
      }
    });

    it('refuses private base URLs outside the desktop app unless the server allows them', async () => {
      const create = (h: Harness, baseUrl: string) =>
        h.command(AI_COMMANDS.createProvider, {
          id: newId('aip'),
          providerType: 'openai_compatible',
          displayName: 'Local model server',
          baseUrl,
        });
      for (const url of [
        'http://localhost:11434/v1',
        'http://127.0.0.1:11434/v1',
        'https://ollama.example.com/v1',
        'https://metadata.example.com/v1',
      ]) {
        expect(await create(remote, url), url).toMatchObject({
          status: 'rejected',
          error: { code: 'bad_request', details: { reason: 'blocked_address' } },
        });
        expect((await create(direct, url)).status, url).toBe('applied');
      }
      expect((await create(remote, 'https://api.example.com/v1')).status).toBe('applied');
      expect((await create(remoteAllowing, 'https://ollama.example.com/v1')).status).toBe(
        'applied',
      );
      expect((await create(remoteAllowing, 'http://127.0.0.1:11434/v1')).status).toBe('applied');
      // Updates are checked too.
      const id = ((await create(remote, 'https://api.example.com/v1')) as { result: AiProvider })
        .result.id;
      expect(
        await remote.command(AI_COMMANDS.updateProvider, { id, baseUrl: 'http://10.0.0.1/v1' }),
      ).toMatchObject({ status: 'rejected', error: { details: { reason: 'blocked_address' } } });
    });

    it('re-checks the base URL before each call outside the desktop app', async () => {
      remote.dns.set('rebind.example.com', ['93.184.216.34']);
      const id = await remote.addProvider('openai_compatible', {
        baseUrl: 'https://rebind.example.com/v1',
      });
      await remote.setAi(fakeAiSettings(id));
      remote.fake.on().always({ text: 'ok' });
      expect((await remote.runtime.text(remote.ctx, 'fast', { prompt: 'Hi' })).value).toBe('ok');
      // The name now points inward: the call is not made.
      remote.dns.set('rebind.example.com', ['10.0.0.9']);
      const error = await remote.runtime
        .text(remote.ctx, 'fast', { prompt: 'Hi' })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AiRuntimeError);
      expect((error as AiRuntimeError).code).toBe('provider_unreachable');
      expect(remote.fake.calls).toHaveLength(1);
      const row = rows<{ status: string; last_error_code: string }>(
        await handle.db.execute(
          sql`select status, last_error_code from ai.ai_providers where id = ${id}`,
        ),
      )[0];
      expect(row).toEqual({ status: 'unreachable', last_error_code: 'blocked_base_url' });
    });

    describe('test endpoint', () => {
      const test = (h: Harness, id: string, body?: object) =>
        h.app.inject({ method: 'POST', url: `/v1/ai/providers/${id}/test`, payload: body ?? {} });

      it('makes one minimal call and reports the provider status', async () => {
        const id = await direct.addProvider('anthropic');
        direct.fake.on().reply({ text: 'OK' });
        const ok = await test(direct, id, { model: 'fake-fast' });
        expect(ok.statusCode).toBe(200);
        expect(ok.json<ProviderTestResult>()).toMatchObject({ status: 'ok', code: null });
        expect(ok.json<ProviderTestResult>().latencyMs).toBeGreaterThanOrEqual(0);

        direct.fake.on().reply({ error: 'auth' });
        expect((await test(direct, id, { model: 'fake-fast' })).json()).toEqual({
          status: 'auth_failed',
          code: 'auth',
          latencyMs: expect.any(Number) as number,
        });
        direct.fake.on().reply({ error: 'unreachable' });
        expect((await test(direct, id, { model: 'fake-fast' })).json()).toMatchObject({
          status: 'unreachable',
          code: 'unreachable',
        });
        direct.fake.on().reply({ error: 'rate_limited' });
        expect((await test(direct, id, { model: 'fake-fast' })).json()).toMatchObject({
          status: 'ok',
          code: 'rate_limited',
        });
        // A 400 (an unknown model, a refused request) fails the test, never `ok`.
        direct.fake.on().reply({ error: 'bad_request' });
        expect((await test(direct, id, { model: 'no-such-model' })).json()).toEqual({
          status: 'failed',
          code: 'bad_request',
          latencyMs: expect.any(Number) as number,
        });
        // Every test asks for at least 16 output tokens (some vendors refuse fewer).
        expect(direct.fake.calls.map((c) => c.maxOutputTokens)).toEqual([16, 16, 16, 16, 16]);
        const usage = rows<{ kind: string; outcome: string }>(
          await handle.db.execute(
            sql`select kind, outcome from ai.ai_usage order by created_at, id`,
          ),
        );
        expect(usage.map((u) => u.outcome)).toEqual(['ok', 'error', 'error', 'error', 'error']);
        // A test never pauses AI.
        expect(
          rows(
            await handle.db.execute(sql`select * from ai.ai_state where paused_reason is not null`),
          ),
        ).toHaveLength(0);
      });

      it('tests with the model a tier maps to this provider', async () => {
        const id = await direct.addProvider('openai');
        await direct.setAi(fakeAiSettings(id, { tiers: ['fast'] }));
        direct.fake.on({ model: 'fake-fast' }).reply({ text: 'OK' });
        expect((await test(direct, id)).json()).toMatchObject({ status: 'ok' });
      });

      it('tests an OpenAI-compatible provider, re-checking its base URL outside the desktop app', async () => {
        // Desktop app: a local server needs no key and no resolution.
        const local = await direct.addProvider('openai_compatible');
        direct.fake.on().reply({ text: 'OK' });
        const ok = await test(direct, local, { model: 'llama3' });
        expect(ok.statusCode).toBe(200);
        expect(ok.json<ProviderTestResult>()).toMatchObject({ status: 'ok', code: null });
        expect(direct.fake.calls.map((c) => [c.providerId, c.model])).toEqual([[local, 'llama3']]);
        direct.fake.on().reply({ error: 'unreachable' });
        expect((await test(direct, local, { model: 'llama3' })).json()).toMatchObject({
          status: 'unreachable',
          code: 'unreachable',
        });

        // Outside the desktop app: a public host is called; once it resolves to a private address
        // the test is refused before any call.
        remote.fake.reset();
        remote.dns.set('compat.example.com', ['93.184.216.34']);
        const added = await remote.addProvider('openai_compatible', {
          baseUrl: 'https://compat.example.com/v1',
          apiKey: 'test-key-not-real',
        });
        remote.fake.on().reply({ text: 'OK' });
        expect((await test(remote, added, { model: 'gpt-compatible' })).json()).toMatchObject({
          status: 'ok',
        });
        expect(remote.fake.calls).toHaveLength(1);
        remote.dns.set('compat.example.com', ['10.0.0.5']);
        const blocked = await test(remote, added, { model: 'gpt-compatible' });
        expect(blocked.statusCode).toBe(200);
        expect(blocked.json()).toMatchObject({ status: 'unreachable', code: 'blocked_base_url' });
        expect(remote.fake.calls).toHaveLength(1);
      });

      it('answers 404 for an unknown provider and 400 without a model', async () => {
        expect((await test(direct, newId('aip'), { model: 'm' })).statusCode).toBe(404);
        const id = await direct.addProvider('openai');
        expect((await test(direct, id)).statusCode).toBe(400);
      });
    });
  });
}
