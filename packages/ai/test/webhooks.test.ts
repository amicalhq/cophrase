// SPDX-License-Identifier: AGPL-3.0-only

// Webhook endpoints and the webhook automation step against the local `FakeWebhookReceiver` (no
// other network): signing, the egress policy at save and at every attempt (http: and private
// targets outside the desktop app, DNS rebinding, redirects), timeouts and the response cap, retries
// with backoff, 410, the failing state, content opt-in, suggest-mode proposals (content read at
// accept), and deliveries surviving a restart, on PGlite and Postgres.
import { WebhookPayload, type WebhookEndpoint } from '@cophrase/contracts';
import { jobs, type DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { createKeyCipher, type ResolvedAddress } from '@cophrase/mail';
import { messages } from '@cophrase/mail/schema';
import { createJobRunner } from '@cophrase/server';
import { and, eq, sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { executeAutomation } from '../src/automations/index.ts';
import type { AiDeps } from '../src/contribution.ts';
import { loadRun } from '../src/runs/index.ts';
import { aiProposals, webhookEndpoints } from '../src/schema.ts';
import { openEndpointSecrets } from '../src/webhooks/repository.ts';
import {
  FakeWebhookReceiver,
  verifyWebhookSignature,
  webhookSignature,
  type ReceivedWebhook,
} from '../src/testing/index.ts';
import {
  AI_WEBHOOK_JOB,
  attemptWebhook,
  nextAttemptAt,
  resetWebhookLimits,
  setWebhookTransport,
  signingKey,
  signWebhook,
  WEBHOOK_TEST_LIMIT,
  verdictOf,
  WEBHOOK_BACKOFF_MS,
  type WebhookDeliveryStep,
  type WebhookFetchFor,
} from '../src/webhooks/index.ts';
import {
  createAiDatabase,
  createHarness,
  DRIVERS,
  fakeAiSettings,
  rows,
  type Harness,
} from './helpers.ts';
import { addMailbox, seed, type Mailbox } from './labeling-helpers.ts';
import {
  commandWithId,
  createAutomation,
  hostOf,
  resetPipeline,
  ruleRow,
} from './pipeline-helpers.ts';
import { mailWithCommands } from './run-helpers.ts';

const HOUR = 3_600_000;

/** Sends every attempt to the receiver over plain HTTP, recording where it was pinned. */
function toReceiver(
  receiver: FakeWebhookReceiver,
  seen: { host: string; pinned: ResolvedAddress | null }[] = [],
): WebhookFetchFor {
  return (url, pinned) => {
    seen.push({ host: url.hostname, pinned });
    return (_input: unknown, init?: RequestInit) =>
      fetch(receiver.url(url.pathname), { ...init, redirect: 'manual' });
  };
}

function fakeDeps(options: AiDeps['options'], now = () => Date.now()): AiDeps {
  return {
    options,
    now,
    adapters: null,
    database: () => {
      throw new Error('no database here');
    },
    api: () => {
      throw new Error('no server here');
    },
  };
}

function resolver(dns: Map<string, string[]>) {
  return (hostname: string) => {
    const addresses = dns.get(hostname);
    if (!addresses) return Promise.reject(new Error('ENOTFOUND'));
    return Promise.resolve(
      addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
    );
  };
}

const request = (url: string) => ({
  url,
  headers: { 'content-type': 'application/json' },
  body: '{}',
});

describe('webhook signing and retry policy', () => {
  it('signs as the Standard Webhooks specification (its published test vector)', () => {
    expect(
      signWebhook(
        'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
        'msg_p5jXN8AQM9LWM0D4loKWxJek',
        1614265330,
        '{"test": 2432232314}',
      ),
    ).toBe('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=');
  });

  it('signs id.timestamp.body with HMAC-SHA256 under the secret (the receiver helper agrees)', () => {
    const secret = 'whsec_test';
    expect(signWebhook(secret, 'whd_1', 1_700_000_000, '{"a":1}')).toBe(
      webhookSignature(secret, 'whd_1', 1_700_000_000, '{"a":1}'),
    );
    const received: ReceivedWebhook = {
      method: 'POST',
      path: '/hook',
      headers: {
        'webhook-id': 'whd_1',
        'webhook-timestamp': '1700000000',
        'webhook-signature': signWebhook(secret, 'whd_1', 1_700_000_000, '{"a":1}'),
      },
      body: '{"a":1}',
      receivedAt: 0,
    };
    expect(verifyWebhookSignature(received, secret)).toBe(true);
    expect(verifyWebhookSignature({ ...received, body: '{"a":2}' }, secret)).toBe(false);
    expect(verifyWebhookSignature(received, 'whsec_other')).toBe(false);
    // A replayed request with a new timestamp needs a new signature.
    expect(
      verifyWebhookSignature(
        { ...received, headers: { ...received.headers, 'webhook-timestamp': '1700000999' } },
        secret,
      ),
    ).toBe(false);
  });

  it('retries 429, 5xx, timeouts and network errors; fails other 4xx, redirects and refusals', () => {
    const response = (status: number) =>
      verdictOf({ kind: 'response', status, retryAfterMs: null, latencyMs: 1 });
    expect(response(200)).toMatchObject({ outcome: 'delivered' });
    expect(response(204)).toMatchObject({ outcome: 'delivered' });
    expect(response(500)).toMatchObject({ outcome: 'retry', code: 'http_500' });
    expect(response(503)).toMatchObject({ outcome: 'retry' });
    expect(response(429)).toMatchObject({ outcome: 'retry' });
    expect(response(410)).toMatchObject({ outcome: 'failed', code: 'gone', gone: true });
    expect(response(400)).toMatchObject({ outcome: 'failed', code: 'http_400' });
    expect(response(404)).toMatchObject({ outcome: 'failed' });
    expect(verdictOf({ kind: 'error', code: 'timeout', latencyMs: 1 }).outcome).toBe('retry');
    expect(verdictOf({ kind: 'error', code: 'network', latencyMs: 1 }).outcome).toBe('retry');
    expect(verdictOf({ kind: 'error', code: 'redirect', latencyMs: 1 }).outcome).toBe('failed');
    expect(verdictOf({ kind: 'refused', code: 'blocked_address' }).outcome).toBe('failed');
    expect(verdictOf({ kind: 'refused', code: 'not_https' }).outcome).toBe('failed');
    expect(verdictOf({ kind: 'refused', code: 'no_address' }).outcome).toBe('retry');
  });

  it('backs off for up to 8 attempts within 24 hours, honouring a longer Retry-After', () => {
    const queuedAt = 0;
    let now = 0;
    const delays: number[] = [];
    for (let attempt = 1; ; attempt += 1) {
      const next = nextAttemptAt(attempt, now, queuedAt);
      if (next === null) {
        expect(attempt).toBe(8);
        break;
      }
      delays.push(next - now);
      now = next;
    }
    expect(delays).toEqual(WEBHOOK_BACKOFF_MS);
    expect(now).toBeLessThan(24 * HOUR);
    expect(nextAttemptAt(1, 0, 0, 5 * 60_000)).toBe(5 * 60_000);
    // Retry-After is capped at 6 hours.
    expect(nextAttemptAt(1, 0, 0, 48 * HOUR)).toBe(6 * HOUR);
    // Never past 24 hours after queuing.
    expect(nextAttemptAt(5, 23.5 * HOUR, 0)).toBeNull();
  });
});

describe('webhook egress at every attempt', () => {
  let receiver: FakeWebhookReceiver;
  const dns = new Map<string, string[]>();

  beforeAll(async () => {
    receiver = await FakeWebhookReceiver.start();
  });
  afterAll(async () => {
    await receiver.close();
  });
  beforeEach(() => {
    receiver.reset();
    dns.clear();
  });

  it('refuses http:, private, loopback, link-local, local names and credentials outside the desktop app', async () => {
    dns.set('inside.example.com', ['10.0.0.5']);
    dns.set('metadata.example.com', ['169.254.169.254']);
    dns.set('mixed.example.com', ['93.184.216.34', '192.168.1.1']);
    dns.set('hooks.example.com', ['93.184.216.34']);
    const deps = fakeDeps({ deployment: 'remote', resolveHost: resolver(dns) });
    setWebhookTransport(deps, { fetchFor: toReceiver(receiver) });
    const cases: [string, string][] = [
      ['http://hooks.example.com/in', 'not_https'],
      [receiver.url(), 'not_https'],
      ['https://127.0.0.1/in', 'blocked_address'],
      ['https://[::1]/in', 'blocked_address'],
      ['https://10.1.2.3/in', 'blocked_address'],
      ['https://localhost/in', 'blocked_address'],
      ['https://printer.local/in', 'blocked_address'],
      ['https://inside.example.com/in', 'blocked_address'],
      ['https://metadata.example.com/in', 'blocked_address'],
      ['https://mixed.example.com/in', 'blocked_address'],
      ['https://user:pass@hooks.example.com/in', 'credentials'],
      ['https://nowhere.example.com/in', 'no_address'],
    ];
    for (const [url, code] of cases) {
      expect(await attemptWebhook(deps, 'remote', request(url)), url).toEqual({
        kind: 'refused',
        code,
      });
    }
    expect(receiver.requests).toHaveLength(0);
    // Private targets allowed by the server still need https:.
    const allowing = fakeDeps({
      deployment: 'remote',
      resolveHost: resolver(dns),
      allowPrivateWebhookTargets: true,
    });
    setWebhookTransport(allowing, { fetchFor: toReceiver(receiver) });
    expect(
      await attemptWebhook(allowing, 'remote', request('http://inside.example.com/in')),
    ).toEqual({ kind: 'refused', code: 'not_https' });
    expect(
      await attemptWebhook(allowing, 'remote', request('https://inside.example.com/in')),
    ).toMatchObject({ kind: 'response', status: 200 });
  });

  it('pins the connection to the address checked for this attempt (a DNS change cannot redirect it)', async () => {
    const seen: { host: string; pinned: ResolvedAddress | null }[] = [];
    const deps = fakeDeps({ deployment: 'remote', resolveHost: resolver(dns) });
    setWebhookTransport(deps, { fetchFor: toReceiver(receiver, seen) });
    dns.set('rebind.example.com', ['93.184.216.34']);
    expect(
      await attemptWebhook(deps, 'remote', request('https://rebind.example.com/in')),
    ).toMatchObject({ kind: 'response', status: 200 });
    expect(seen).toEqual([
      { host: 'rebind.example.com', pinned: { address: '93.184.216.34', family: 4 } },
    ]);
    // The name now answers a private address: the next attempt is refused before connecting.
    dns.set('rebind.example.com', ['10.0.0.9']);
    expect(await attemptWebhook(deps, 'remote', request('https://rebind.example.com/in'))).toEqual({
      kind: 'refused',
      code: 'blocked_address',
    });
    expect(seen).toHaveLength(1);
    expect(receiver.requests).toHaveLength(1);
  });

  it('reaches http://localhost in the desktop app, refuses redirects, times out and caps the body', async () => {
    const deps = fakeDeps({ deployment: 'embedded' });
    setWebhookTransport(deps, { timeoutMs: 300 });
    expect(await attemptWebhook(deps, 'embedded', request(receiver.url()))).toMatchObject({
      kind: 'response',
      status: 200,
    });
    receiver.reply({ redirect: receiver.url('/elsewhere') });
    expect(await attemptWebhook(deps, 'embedded', request(receiver.url()))).toMatchObject({
      kind: 'error',
      code: 'redirect',
    });
    expect(receiver.received('/elsewhere')).toHaveLength(0);
    receiver.reply({ hang: true });
    expect(await attemptWebhook(deps, 'embedded', request(receiver.url()))).toMatchObject({
      kind: 'error',
      code: 'timeout',
    });
    // A huge answer is cut after 64 KB, well inside the timeout.
    receiver.reply({ bodyBytes: 20 * 1024 * 1024 });
    expect(await attemptWebhook(deps, 'embedded', request(receiver.url()))).toMatchObject({
      kind: 'response',
      status: 200,
    });
    receiver.reply({ status: 503, headers: { 'retry-after': '120' } });
    expect(await attemptWebhook(deps, 'embedded', request(receiver.url()))).toMatchObject({
      kind: 'response',
      status: 503,
      retryAfterMs: 120_000,
    });
  });
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`webhook endpoints and deliveries (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let remote: Harness;
    let receiver: FakeWebhookReceiver;
    let mailbox: Mailbox;
    const cipher = createKeyCipher(randomBytes(32));

    const harness = async (deployment: 'embedded' | 'remote') => {
      const made = await createHarness(handle, {
        deployment,
        mail: mailWithCommands(),
        module: { cipher },
      });
      setWebhookTransport(made.ai.deps, { timeoutMs: 500 });
      return made;
    };
    const createEndpoint = async (
      on: Harness = h,
      extra: { url?: string; authHeader?: string } = {},
    ) => {
      const id = newId('awh');
      const response = await on.command('ai.webhook.create', {
        id,
        name: 'Receiver',
        url: extra.url ?? receiver.url(),
        ...(extra.authHeader ? { authHeader: extra.authHeader } : {}),
      });
      expect(response).toMatchObject({ status: 'applied' });
      const secret = (response as { result: { signingSecret: string } }).result.signingSecret;
      return { id, secret };
    };
    const endpointRow = async (id: Id<'awh'>) =>
      (await handle.db.select().from(webhookEndpoints).where(eq(webhookEndpoints.id, id)))[0]!;
    const runJobs = (on: Harness = h) =>
      createJobRunner({
        db: handle.db,
        jobs: { [AI_WEBHOOK_JOB]: on.ai.module.jobs![AI_WEBHOOK_JOB]! },
      }).drain();
    const webhookJobs = () =>
      handle.db.select().from(jobs).where(eq(jobs.kind, AI_WEBHOOK_JOB)).orderBy(jobs.createdAt);
    /** Makes queued retries due now (they wait for their backoff otherwise). */
    const dueNow = () =>
      handle.db.execute(
        sql`update public.jobs set run_at = now() - interval '1 second'
             where kind = ${AI_WEBHOOK_JOB} and status = 'queued'`,
      );
    const automation = async (
      endpointId: Id<'awh'>,
      options: { includeContent?: boolean; mode?: 'auto' | 'suggest' } = {},
    ) =>
      createAutomation(h, {
        name: 'Hook',
        trigger: { kind: 'manual' },
        steps: [{ kind: 'webhook', endpointId, includeContent: options.includeContent ?? false }],
        mode: options.mode ?? 'auto',
      });
    const runOn = async (ruleId: Id<'rul'>, threadId: Id<'thr'> | undefined) =>
      executeAutomation(
        h.ai.deps,
        await ruleRow(h, ruleId),
        { kind: 'manual', commandId: newId('cmd'), ...(threadId ? { threadId } : {}) },
        { host: hostOf(h) },
      );
    const deliverySteps = async (runId: Id<'run'>) =>
      ((await loadRun(handle.db, h.identity, runId))!.steps as WebhookDeliveryStep[]).filter(
        (step) => step.kind === 'webhook_delivery',
      );
    /** Finished delivery rows that still hold a body (should be none). */
    const finishedWithBody = async () =>
      rows<{ n: number }>(
        await handle.db.execute(
          sql`select count(*)::int as n from public.jobs
               where kind = ${AI_WEBHOOK_JOB} and status <> 'queued'
                 and jsonb_exists(payload, 'body')`,
        ),
      )[0]!.n;
    const notices = async () =>
      rows<{ data: { kind: string } & Record<string, unknown> }>(
        await handle.db.execute(sql`select data from public.notifications order by id`),
      ).map((row) => row.data);
    const queueOne = async (endpointId: Id<'awh'>, options = {}) => {
      const message = await seed(handle, mailbox, h.clock.now, { body: 'Hello there' });
      const ruleId = await automation(endpointId, options);
      const outcome = await runOn(ruleId, message.threadId);
      expect(outcome).toMatchObject({ status: 'done', errorCode: null });
      return { ruleId, message, runId: (outcome as { runId: Id<'run'> }).runId };
    };

    beforeAll(async () => {
      handle = await createAiDatabase(driver);
      receiver = await FakeWebhookReceiver.start();
      h = await harness('embedded');
      remote = await harness('remote');
      const provider = await h.addProvider('openai');
      await h.setAi(fakeAiSettings(provider));
    });
    afterAll(async () => {
      await h?.close();
      await remote?.close();
      await receiver?.close();
      await handle?.close();
    });
    beforeEach(async () => {
      await resetPipeline(handle);
      await handle.db.execute(sql`delete from public.notifications`);
      await handle.db.execute(sql`delete from public.jobs where kind like 'ai.%'`);
      await handle.db.execute(sql`delete from ai.webhook_endpoints`);
      await handle.db.execute(sql`delete from mail.mailboxes`);
      receiver.reset();
      h.clock.now = Date.now();
      remote.clock.now = h.clock.now;
      remote.dns.clear();
      resetWebhookLimits(h.ai.deps);
      resetWebhookLimits(remote.ai.deps);
      mailbox = await addMailbox(handle, h.identity);
    });
    afterEach(() => {
      setWebhookTransport(remote.ai.deps, { timeoutMs: 500 });
    });

    it('registers endpoints with a secret shown once, sealed at rest and never in the feed', async () => {
      const { id, secret } = await createEndpoint(h, { authHeader: 'Bearer not-a-real-token' });
      expect(secret).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
      expect(signingKey(secret)).toHaveLength(32);
      const feed = (
        await h.app.inject({
          method: 'GET',
          url: `/v1/snapshot?entity=webhook_endpoint&scopeType=user&scopeId=${h.identity.userId}`,
        })
      ).json<{ rows: { data: WebhookEndpoint }[] }>().rows;
      expect(feed.map((row) => row.data)).toEqual([
        {
          id,
          name: 'Receiver',
          url: receiver.url(),
          hasAuthHeader: true,
          status: 'ok',
          lastErrorCode: null,
          revision: 1,
        },
      ]);
      expect(JSON.stringify(feed)).not.toContain(secret);
      const stored = rows<{ kind: string; ciphertext: unknown }>(
        await handle.db.execute(sql`select kind, ciphertext from public.secrets
          where id in (select signing_secret_id from ai.webhook_endpoints union
                       select auth_secret_id from ai.webhook_endpoints) order by kind`),
      );
      expect(stored.map((row) => row.kind)).toEqual(['ai.webhook_auth', 'ai.webhook_signing']);
      for (const row of stored) {
        expect(Buffer.from(row.ciphertext as Uint8Array).toString('latin1')).not.toContain(
          'whsec_',
        );
      }
      // The change log carries the public shape only.
      const changes = rows<{ data: unknown }>(
        await handle.db.execute(
          sql`select data from public.changes where entity = 'webhook_endpoint'`,
        ),
      );
      expect(JSON.stringify(changes)).not.toContain(secret);
      expect(JSON.stringify(changes)).not.toContain('not-a-real-token');

      // Rotation: a new secret; the old one stops signing at once.
      const rotated = await h.command('ai.webhook.rotate_secret', { id });
      const fresh = (rotated as { result: { signingSecret: string } }).result.signingSecret;
      expect(fresh).not.toBe(secret);
      expect(
        (await h.app.inject({ method: 'POST', url: `/v1/ai/webhooks/${id}/test` })).json(),
      ).toMatchObject({ ok: true, statusCode: 200, code: null });
      const [tested] = receiver.requests;
      expect(verifyWebhookSignature(tested!, fresh)).toBe(true);
      expect(verifyWebhookSignature(tested!, secret)).toBe(false);
      expect(tested!.headers.authorization).toBe('Bearer not-a-real-token');
      expect(WebhookPayload.parse(JSON.parse(tested!.body))).toMatchObject({ message: null });

      // Removing the auth header and deleting take their secrets with them.
      expect(await h.command('ai.webhook.update', { id, authHeader: null })).toMatchObject({
        status: 'applied',
      });
      expect(await h.command('ai.webhook.delete', { id })).toMatchObject({ status: 'applied' });
      expect(
        rows<{ n: number }>(
          await handle.db.execute(
            sql`select count(*)::int as n from public.secrets where kind like 'ai.webhook%'`,
          ),
        )[0]!.n,
      ).toBe(0);
    });

    it('a server key problem is an internal error, not an unreadable secret', async () => {
      const { id } = await createEndpoint();
      const row = await endpointRow(id);
      // The secret's key version is not configured: an operator problem.
      await expect(
        openEndpointSecrets(handle.db, createKeyCipher(randomBytes(32), { keyVersion: 7 }), row),
      ).rejects.toMatchObject({ code: 'internal' });
      // A key that does not open it: the secret itself is unusable.
      expect(await openEndpointSecrets(handle.db, createKeyCipher(randomBytes(32)), row)).toEqual({
        ok: false,
        code: 'secret_unreadable',
      });
    });

    it('shows the signing secret once: never in the command record or a replay', async () => {
      const id = newId('awh');
      const commandId = newId('cmd');
      const payload = { id, name: 'Receiver', url: receiver.url() };
      const first = await commandWithId(h, commandId, 'ai.webhook.create', payload);
      const secret = (first as { result: { signingSecret: string } }).result.signingSecret;
      expect(secret).toMatch(/^whsec_/);
      const stored = rows<{ result: unknown }>(
        await handle.db.execute(sql`select result from public.commands where id = ${commandId}`),
      )[0]!;
      expect(JSON.stringify(stored)).not.toContain(secret);
      expect(stored.result).toMatchObject({ result: { signingSecretShown: true } });
      const replay = await commandWithId(h, commandId, 'ai.webhook.create', payload);
      expect(replay).toMatchObject({ status: 'applied', result: { signingSecretShown: true } });
      expect(JSON.stringify(replay)).not.toContain(secret);
      // Rotation alike.
      const rotateId = newId('cmd');
      const rotated = await commandWithId(h, rotateId, 'ai.webhook.rotate_secret', { id });
      const fresh = (rotated as { result: { signingSecret: string } }).result.signingSecret;
      expect(fresh).toMatch(/^whsec_/);
      expect(await commandWithId(h, rotateId, 'ai.webhook.rotate_secret', { id })).toMatchObject({
        result: { signingSecretShown: true },
      });
      const all = JSON.stringify(
        rows(await handle.db.execute(sql`select result from public.commands`)),
      );
      expect(all).not.toContain(secret);
      expect(all).not.toContain(fresh);
    });

    it('refuses http:, private and local URLs at save outside the desktop app, and allows 20 endpoints', async () => {
      remote.dns.set('inside.example.com', ['10.0.0.5']);
      remote.dns.set('hooks.example.com', ['93.184.216.34']);
      for (const [url, reason] of [
        ['http://hooks.example.com/in', 'not_https'],
        ['https://inside.example.com/in', 'blocked_address'],
        ['https://127.0.0.1/in', 'blocked_address'],
        ['https://localhost/in', 'blocked_address'],
        ['https://user:pw@hooks.example.com/in', 'credentials'],
      ] as const) {
        expect(
          await remote.command('ai.webhook.create', { id: newId('awh'), name: 'X', url }),
          url,
        ).toMatchObject({
          status: 'rejected',
          error: { code: 'bad_request', details: { reason } },
        });
      }
      const { id } = await createEndpoint(remote, { url: 'https://hooks.example.com/in' });
      expect(
        await remote.command('ai.webhook.update', { id, url: 'https://inside.example.com/in' }),
      ).toMatchObject({ status: 'rejected', error: { details: { reason: 'blocked_address' } } });
      // The desktop app allows this machine.
      await createEndpoint(h);
      for (let i = 2; i < 20; i += 1) await createEndpoint(h);
      expect(
        await h.command('ai.webhook.create', { id: newId('awh'), name: 'X', url: receiver.url() }),
      ).toMatchObject({ status: 'rejected', error: { details: { code: 'webhook_limit' } } });
    });

    it('validates the endpoint when an automation is saved', async () => {
      for (const endpointId of [newId('awh')]) {
        expect(
          await h.command('ai.automation.create', {
            id: newId('rul'),
            name: 'Hook',
            trigger: { kind: 'manual' },
            steps: [{ kind: 'webhook', endpointId }],
            mode: 'auto',
          }),
        ).toMatchObject({ status: 'rejected', error: { code: 'not_found' } });
      }
      const { id } = await createEndpoint();
      await automation(id);
    });

    it('auto mode: delivers once per run and step, signed, metadata only', async () => {
      const { id, secret } = await createEndpoint();
      const message = await seed(handle, mailbox, h.clock.now, { body: 'Hello there' });
      const ruleId = await automation(id);
      const commandId = newId('cmd');
      const execute = async () =>
        executeAutomation(
          h.ai.deps,
          await ruleRow(h, ruleId),
          { kind: 'manual', commandId, threadId: message.threadId },
          { host: hostOf(h) },
        );
      const { runId } = (await execute()) as { runId: Id<'run'> };
      // Queued, not yet sent; a second execution of the same run queues nothing more.
      expect(await webhookJobs()).toHaveLength(1);
      expect(receiver.requests).toHaveLength(0);
      await execute();
      expect(await webhookJobs()).toHaveLength(1);
      expect(await runJobs()).toBe(1);
      expect(receiver.requests).toHaveLength(1);
      const [delivered] = receiver.requests;
      expect(delivered!.method).toBe('POST');
      expect(delivered!.headers['content-type']).toBe('application/json');
      expect(verifyWebhookSignature(delivered!, secret)).toBe(true);
      expect(Number(delivered!.headers['webhook-timestamp'])).toBe(Math.floor(h.clock.now / 1000));
      const body = WebhookPayload.parse(JSON.parse(delivered!.body));
      expect(body).toMatchObject({
        version: 1,
        type: 'automation.step',
        id: delivered!.headers['webhook-id'],
        automationId: ruleId,
        runId,
        trigger: 'manual',
        message: {
          id: message.messageId,
          threadId: message.threadId,
          mailboxId: mailbox.id,
          direction: 'inbound',
          hasAttachment: false,
        },
        event: null,
      });
      for (const field of ['from', 'to', 'cc', 'subject', 'date', 'text']) {
        expect(body.message).not.toHaveProperty(field);
      }
      expect(delivered!.body).not.toContain('Hello there');
      expect(await deliverySteps(runId)).toMatchObject([
        { attempt: 1, outcome: 'delivered', statusCode: 200, errorCode: null },
      ]);
      // The run's record has no body and no secret.
      const record = JSON.stringify((await loadRun(handle.db, h.identity, runId))!.steps);
      expect(record).not.toContain(secret);
      expect(record).not.toContain(delivered!.body);
      expect(await runJobs()).toBe(0);
    });

    it('sends headers and the text body only with includeContent, truncated', async () => {
      const { id } = await createEndpoint();
      const long = `Line one.\n${'word '.repeat(40_000)}\n\nOn Mon, Bob wrote:\n> quoted secret`;
      const message = await seed(handle, mailbox, h.clock.now, {
        body: long,
        subject: 'Quarterly numbers',
        cc: [{ name: 'Carol', email: 'carol@example.com' }],
      });
      const ruleId = await automation(id, { includeContent: true });
      await runOn(ruleId, message.threadId);
      await runJobs();
      const body = WebhookPayload.parse(JSON.parse(receiver.requests[0]!.body));
      expect(body.message).toMatchObject({
        from: 'Alice Example <alice@example.com>',
        to: [mailbox.address],
        cc: ['Carol <carol@example.com>'],
        subject: 'Quarterly numbers',
      });
      expect(body.message!.text!.startsWith('Line one.')).toBe(true);
      expect(body.message!.text!.length).toBeLessThanOrEqual(6_000 * 4);
      expect(body.message!.text).not.toContain('quoted secret');
      // Delivered: the opted-in content is not kept in the job row.
      expect(await finishedWithBody()).toBe(0);
      expect(JSON.stringify((await webhookJobs()).map((job) => job.payload))).not.toContain(
        'Quarterly numbers',
      );
    });

    it('retries 5xx and 429 with backoff, same id and bytes, then delivers', async () => {
      const { id, secret } = await createEndpoint();
      receiver.replies({ status: 500 }, { status: 429 }, { status: 200 });
      const { runId } = await queueOne(id);
      await runJobs();
      let queued = (await webhookJobs()).filter((job) => job.status === 'queued');
      expect(queued).toHaveLength(1);
      expect(queued[0]!.runAt.getTime()).toBe(h.clock.now + WEBHOOK_BACKOFF_MS[0]!);
      expect((await endpointRow(id)).lastErrorCode).toBe('http_500');
      expect(await runJobs()).toBe(0);
      await dueNow();
      h.clock.now += 60_000;
      await runJobs();
      queued = (await webhookJobs()).filter((job) => job.status === 'queued');
      expect(queued[0]!.runAt.getTime()).toBe(h.clock.now + WEBHOOK_BACKOFF_MS[1]!);
      await dueNow();
      h.clock.now += 3 * 60_000;
      await runJobs();
      expect(receiver.requests).toHaveLength(3);
      const ids = new Set(receiver.requests.map((r) => r.headers['webhook-id']));
      const bodies = new Set(receiver.requests.map((r) => r.body));
      expect(ids.size).toBe(1);
      expect(bodies.size).toBe(1);
      for (const r of receiver.requests) expect(verifyWebhookSignature(r, secret)).toBe(true);
      expect(await deliverySteps(runId)).toMatchObject([
        { attempt: 1, outcome: 'retrying', statusCode: 500, errorCode: 'http_500' },
        { attempt: 2, outcome: 'retrying', statusCode: 429, errorCode: 'http_429' },
        { attempt: 3, outcome: 'delivered', statusCode: 200, errorCode: null },
      ]);
      expect(await endpointRow(id)).toMatchObject({
        status: 'ok',
        lastErrorCode: null,
        consecutiveFailures: 0,
      });
      // No finished attempt keeps the payload.
      expect((await webhookJobs()).every((job) => job.status === 'succeeded')).toBe(true);
      expect(await finishedWithBody()).toBe(0);
    });

    it('fails after 8 attempts, and marks the endpoint failing after three failed deliveries', async () => {
      const { id } = await createEndpoint();
      receiver.always({ status: 503 });
      const first = await queueOne(id);
      for (let attempt = 1; attempt <= 8; attempt += 1) {
        await runJobs();
        await dueNow();
        h.clock.now += WEBHOOK_BACKOFF_MS[attempt - 1] ?? 0;
      }
      expect(receiver.requests).toHaveLength(8);
      const steps = await deliverySteps(first.runId);
      expect(steps.map((s) => s.outcome)).toEqual([...Array<string>(7).fill('retrying'), 'failed']);
      expect(await endpointRow(id)).toMatchObject({ status: 'ok', consecutiveFailures: 1 });
      // Two more failed deliveries (other 4xx fail at once): failing, one notice.
      receiver.reset();
      receiver.always({ status: 400 });
      h.clock.now = Date.now();
      await queueOne(id);
      await queueOne(id);
      await runJobs();
      expect(receiver.requests).toHaveLength(2);
      expect(await endpointRow(id)).toMatchObject({
        status: 'failing',
        consecutiveFailures: 3,
        lastErrorCode: 'http_400',
      });
      await queueOne(id);
      await runJobs();
      expect((await notices()).filter((n) => n.kind === 'webhook_failing')).toEqual([
        { kind: 'webhook_failing', endpointId: id },
      ]);
      // Failing endpoints still deliver; a success makes it ok again.
      receiver.reset();
      await queueOne(id);
      await runJobs();
      expect(await endpointRow(id)).toMatchObject({ status: 'ok', consecutiveFailures: 0 });
      expect(await finishedWithBody()).toBe(0);
    });

    it('disables the endpoint on 410 and refuses redirects without following them', async () => {
      const { id } = await createEndpoint();
      receiver.reply({ redirect: receiver.url('/elsewhere') });
      const redirected = await queueOne(id);
      await runJobs();
      expect(receiver.received('/elsewhere')).toHaveLength(0);
      expect(await deliverySteps(redirected.runId)).toMatchObject([
        { outcome: 'failed', errorCode: 'redirect' },
      ]);
      receiver.reply({ status: 410 });
      await queueOne(id);
      await runJobs();
      expect(await endpointRow(id)).toMatchObject({ status: 'disabled', lastErrorCode: 'gone' });
      // A disabled endpoint takes nothing: the step fails, no request.
      receiver.reset();
      const message = await seed(handle, mailbox, h.clock.now);
      const ruleId = await automation(id);
      expect(await runOn(ruleId, message.threadId)).toMatchObject({
        errorCode: 'endpoint_disabled',
      });
      expect(receiver.requests).toHaveLength(0);
      // Re-enabling starts a clean record.
      expect(await h.command('ai.webhook.update', { id, status: 'ok' })).toMatchObject({
        status: 'applied',
      });
      expect(await endpointRow(id)).toMatchObject({
        status: 'ok',
        consecutiveFailures: 0,
        lastErrorCode: null,
      });
    });

    it('fails queued deliveries of a deleted endpoint or past 24 hours without sending', async () => {
      const { id } = await createEndpoint();
      const deleted = await queueOne(id);
      // An endpoint an automation sends to can't be deleted; the automation goes first.
      await h.command('ai.automation.delete', { id: deleted.ruleId });
      expect(await h.command('ai.webhook.delete', { id })).toMatchObject({ status: 'applied' });
      await runJobs();
      expect(await deliverySteps(deleted.runId)).toMatchObject([
        { outcome: 'failed', errorCode: 'endpoint_missing' },
      ]);
      const other = await createEndpoint();
      const late = await queueOne(other.id);
      h.clock.now += 25 * HOUR;
      await runJobs();
      expect(await deliverySteps(late.runId)).toMatchObject([
        { outcome: 'failed', errorCode: 'expired' },
      ]);
      expect(receiver.requests).toHaveLength(0);
    });

    it('keeps an endpoint an automation sends to, and never hands its id to a new endpoint', async () => {
      const { id } = await createEndpoint();
      const ruleId = await automation(id);
      expect(await h.command('ai.webhook.delete', { id })).toMatchObject({
        status: 'rejected',
        error: { code: 'conflict', details: { code: 'endpoint_in_use' } },
      });
      // Gone behind the command's back (a restore from a backup): its id is not reused.
      await handle.db.delete(webhookEndpoints).where(eq(webhookEndpoints.id, id));
      expect(
        await h.command('ai.webhook.create', { id, name: 'Again', url: receiver.url() }),
      ).toMatchObject({
        status: 'rejected',
        error: { code: 'conflict', details: { code: 'endpoint_id_used' } },
      });
      await h.command('ai.automation.delete', { id: ruleId });
    });

    it('suggest mode: proposes, and builds the payload with its content setting at accept', async () => {
      const { id, secret } = await createEndpoint();
      const message = await seed(handle, mailbox, h.clock.now, {
        body: 'Original body',
        subject: 'Before',
      });
      const ruleId = await automation(id, { includeContent: true, mode: 'suggest' });
      const outcome = await runOn(ruleId, message.threadId);
      expect(outcome).toMatchObject({ status: 'done', errorCode: null });
      expect(await webhookJobs()).toHaveLength(0);
      const [proposal] = await handle.db
        .select()
        .from(aiProposals)
        .where(eq(aiProposals.ruleId, ruleId));
      expect(proposal!.action).toEqual({ kind: 'webhook', endpointId: id, includeContent: true });
      // The step is edited to metadata only and the message changes before the accept: the
      // accept sends what the proposal showed (content), read now.
      expect(
        await h.command('ai.automation.update', {
          id: ruleId,
          steps: [{ kind: 'webhook', endpointId: id, includeContent: false }],
        }),
      ).toMatchObject({ status: 'applied' });
      await handle.db
        .update(messages)
        .set({ subject: 'After' })
        .where(and(eq(messages.id, message.messageId)));
      const accepted = await h.command('ai.proposal.accept', { id: proposal!.id });
      expect(accepted).toMatchObject({ status: 'applied', result: { state: 'accepted' } });
      // A retried accept (new outer id) queues nothing more.
      await h.command('ai.proposal.accept', { id: proposal!.id });
      expect(await webhookJobs()).toHaveLength(1);
      await runJobs();
      expect(receiver.requests).toHaveLength(1);
      expect(verifyWebhookSignature(receiver.requests[0]!, secret)).toBe(true);
      const body = WebhookPayload.parse(JSON.parse(receiver.requests[0]!.body));
      expect(body.message).toMatchObject({ subject: 'After', text: 'Original body' });
    });

    it('suggest mode without content sends metadata only', async () => {
      const { id } = await createEndpoint();
      const message = await seed(handle, mailbox, h.clock.now, { body: 'Private words' });
      const ruleId = await automation(id, { includeContent: false, mode: 'suggest' });
      await runOn(ruleId, message.threadId);
      const [proposal] = await handle.db
        .select()
        .from(aiProposals)
        .where(eq(aiProposals.ruleId, ruleId));
      await h.command('ai.proposal.accept', { id: proposal!.id });
      await runJobs();
      expect(receiver.requests[0]!.body).not.toContain('Private words');
      expect(
        WebhookPayload.parse(JSON.parse(receiver.requests[0]!.body)).message,
      ).not.toHaveProperty('subject');
    });

    it('refuses control characters in the auth header and rate-limits tests per user', async () => {
      for (const authHeader of ['Bearer a\r\nX-Evil: 1', 'Bearer a\nb', 'Bearer \u0000']) {
        expect(
          await h.command('ai.webhook.create', {
            id: newId('awh'),
            name: 'X',
            url: receiver.url(),
            authHeader,
          }),
        ).toMatchObject({ code: 'bad_request' });
      }
      const { id } = await createEndpoint();
      const test = () => h.app.inject({ method: 'POST', url: `/v1/ai/webhooks/${id}/test` });
      for (let i = 0; i < WEBHOOK_TEST_LIMIT; i += 1) expect((await test()).statusCode).toBe(200);
      const refused = await test();
      expect(refused.statusCode).toBe(429);
      expect(refused.json()).toMatchObject({ code: 'rate_limited' });
      expect(receiver.requests).toHaveLength(WEBHOOK_TEST_LIMIT);
      // A minute later it may test again.
      h.clock.now += 61_000;
      expect((await test()).statusCode).toBe(200);
    });

    it('accepts a proposal while another delivery of the same run records: no deadlock, one POST each', async () => {
      const { id } = await createEndpoint();
      const message = await seed(handle, mailbox, h.clock.now);
      const ruleId = await createAutomation(h, {
        name: 'Two hooks',
        trigger: { kind: 'manual' },
        steps: [
          { kind: 'webhook', endpointId: id, includeContent: false },
          { kind: 'webhook', endpointId: id, includeContent: true },
        ],
        mode: 'suggest',
      });
      await runOn(ruleId, message.threadId);
      const proposals = await handle.db
        .select()
        .from(aiProposals)
        .where(eq(aiProposals.ruleId, ruleId))
        .orderBy(aiProposals.createdAt);
      expect(proposals).toHaveLength(2);
      expect(await h.command('ai.proposal.accept', { id: proposals[0]!.id })).toMatchObject({
        result: { state: 'accepted' },
      });
      receiver.always({ status: 200, delayMs: 50 });
      // The first delivery records (run row, endpoint, change log) while the second accept
      // queues (run row, change log, keyed job), repeatedly.
      const [, accepted] = await Promise.all([
        runJobs(),
        h.command('ai.proposal.accept', { id: proposals[1]!.id }),
      ]);
      expect(accepted).toMatchObject({ status: 'applied', result: { state: 'accepted' } });
      await runJobs();
      expect(receiver.requests).toHaveLength(2);
      expect(new Set(receiver.requests.map((r) => r.headers['webhook-id'])).size).toBe(2);
      expect(await runJobs()).toBe(0);
      expect(receiver.requests).toHaveLength(2);
    });

    it('resumes a delivery mid-retry after a restart, with the same id and bytes', async () => {
      const { id, secret } = await createEndpoint();
      receiver.replies({ status: 502 }, { status: 200 });
      const { runId } = await queueOne(id);
      await runJobs();
      expect(receiver.requests).toHaveLength(1);
      // A new process on the same database (same key cipher), as after a restart.
      const restarted = await harness('embedded');
      try {
        restarted.clock.now = h.clock.now + WEBHOOK_BACKOFF_MS[0]!;
        await dueNow();
        expect(await runJobs(restarted)).toBe(1);
      } finally {
        await restarted.close();
      }
      expect(receiver.requests).toHaveLength(2);
      expect(receiver.requests[1]!.headers['webhook-id']).toBe(
        receiver.requests[0]!.headers['webhook-id'],
      );
      expect(receiver.requests[1]!.body).toBe(receiver.requests[0]!.body);
      expect(verifyWebhookSignature(receiver.requests[1]!, secret)).toBe(true);
      expect((await deliverySteps(runId)).map((s) => s.outcome)).toEqual(['retrying', 'delivered']);
    });

    it('re-sends an attempt whose outcome was not recorded (at least once), never a recorded one', async () => {
      const { id } = await createEndpoint();
      await queueOne(id);
      // The first claim crashes after the POST, before recording: its lease expires.
      await handle.db.execute(
        sql`update public.jobs set status = 'running', attempts = 1, lease_owner = 'gone',
                   lease_token = 'gone', lease_expires_at = now() - interval '1 second'
             where kind = ${AI_WEBHOOK_JOB}`,
      );
      await runJobs();
      expect(receiver.requests).toHaveLength(1);
      // The same job claimed again after its attempt was recorded sends nothing.
      await handle.db.execute(
        sql`update public.jobs set status = 'queued', run_at = now() - interval '1 second'
             where kind = ${AI_WEBHOOK_JOB}`,
      );
      await runJobs();
      expect(receiver.requests).toHaveLength(1);
    });

    it('checks the URL again before every remote attempt (a DNS change refuses it)', async () => {
      remote.dns.set('hooks.example.com', ['93.184.216.34']);
      const seen: { host: string; pinned: ResolvedAddress | null }[] = [];
      setWebhookTransport(remote.ai.deps, { fetchFor: toReceiver(receiver, seen) });
      const { id } = await createEndpoint(remote, { url: 'https://hooks.example.com/in' });
      expect(
        (await remote.app.inject({ method: 'POST', url: `/v1/ai/webhooks/${id}/test` })).json(),
      ).toMatchObject({ ok: true, statusCode: 200 });
      expect(seen.at(-1)).toEqual({
        host: 'hooks.example.com',
        pinned: { address: '93.184.216.34', family: 4 },
      });
      remote.dns.set('hooks.example.com', ['10.0.0.7']);
      expect(
        (await remote.app.inject({ method: 'POST', url: `/v1/ai/webhooks/${id}/test` })).json(),
      ).toMatchObject({ ok: false, statusCode: null, code: 'blocked_address' });
      expect(receiver.requests).toHaveLength(1);
    });
  });
}
