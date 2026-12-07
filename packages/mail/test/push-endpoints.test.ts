// SPDX-License-Identifier: AGPL-3.0-only

// Push endpoints authenticate every notification: Graph's validation handshake and client state,
// Pub/Sub's OIDC token (signature, audience, service account, lifetime), Google Calendar's channel
// token and resource. Forged, unknown and replayed notifications change nothing. The cross-site
// rule exempts only these routes. On PGlite and Postgres.
import type { DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CALENDAR_JOBS, SYNC_JOB } from '../src/sync/schedule.ts';
import { DRIVERS, createMailDatabase } from './helpers.ts';
import {
  GMAIL_AUDIENCE,
  PUBLIC_URL,
  collectingLog,
  pushHarness,
  type PushHarness,
} from './push-helpers.ts';

const graphUrl = `${PUBLIC_URL}/v1/push/graph`;
const calendarUrl = `${PUBLIC_URL}/v1/push/google-calendar`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

for (const driver of DRIVERS) {
  describe.runIf(driver.enabled)(`push endpoints (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: PushHarness;

    beforeEach(async () => {
      handle = await createMailDatabase(driver);
      h = await pushHarness(handle);
    });
    afterEach(async () => {
      await h.close();
      await handle.close();
    });

    async function subscribed(
      provider: 'gmail' | 'microsoft',
      services?: Array<'mail' | 'calendar'>,
    ) {
      const mailboxId = await h.addMailbox(provider, services ? { services } : {});
      if (services?.includes('calendar')) {
        h.sync.push!.setCalendarTargets(() => Promise.resolve(['user@cophrase.test']));
      }
      const log = collectingLog();
      await h.sync.push!.reconcile(handle.db, mailboxId, { log });
      expect(log.warnings).toEqual([]);
      return mailboxId;
    }

    const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
      h.deliver(
        new Request(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify(body),
        }),
      );

    describe('Graph', () => {
      it('creates the subscription through the validation handshake; the secret is stored hashed', async () => {
        const mailboxId = await subscribed('microsoft');
        const [row] = await h.rows(mailboxId);
        const [sub] = h.graph.subscriptions.live();
        expect(sub).toMatchObject({ resource: 'me/messages', notificationUrl: graphUrl });
        expect(row).toMatchObject({ kind: 'graph', status: 'active', externalId: sub!.id });
        expect(row!.secretHash).toMatch(/^[0-9a-f]{64}$/);
        expect(row!.secretHash).not.toContain(sub!.clientState!);
        expect(h.graph.subscriptions.delivered.filter((d) => d.kind === 'validation')).toEqual([
          { url: graphUrl, kind: 'validation', status: 200 },
          { url: graphUrl, kind: 'validation', status: 200 },
        ]);
      });

      it('answers a validation token only while a subscription is being created', async () => {
        const response = await h.deliver(
          new Request(`${graphUrl}?validationToken=hello`, { method: 'POST' }),
        );
        expect(response.status).toBe(403);
        expect(await response.text()).toBe('');
      });

      it('answers the handshake on another instance than the one creating', async () => {
        // Graph's validation request reaches any serving instance (Cloud Run behind a load
        // balancer), not necessarily the one making the create call.
        const other = await pushHarness(handle);
        const statuses: number[] = [];
        h.graph.subscriptions.deliver = async (request) => {
          const response = await other.deliver(request);
          if (new URL(request.url).searchParams.has('validationToken')) {
            statuses.push(response.status);
          }
          return response;
        };
        try {
          await subscribed('microsoft');
        } finally {
          await other.close();
        }
        expect(statuses).toEqual([200, 200]);
        // The window closes with the create: nothing is left to echo.
        const rows = await handle.db.execute(
          sql`select count(*)::int as n from mail.push_validations`,
        );
        expect((rows as { rows: { n: number }[] }).rows[0]!.n).toBe(0);
      });

      it('echoes at most two validation tokens per subscription being created', async () => {
        const deliver = h.graph.subscriptions.deliver!;
        let validations = 0;
        const extra: number[] = [];
        h.graph.subscriptions.deliver = async (request) => {
          const response = await deliver(request);
          if (new URL(request.url).searchParams.has('validationToken')) {
            validations += 1;
            // A third token while the same create is in flight: refused.
            if (validations === 2) {
              const again = await deliver(
                new Request(`${graphUrl}?validationToken=extra`, { method: 'POST' }),
              );
              extra.push(again.status);
            }
          }
          return response;
        };
        await subscribed('microsoft');
        expect(validations).toBe(2);
        expect(extra).toEqual([403]);
      });

      it('refuses a batch naming over 100 subscriptions', async () => {
        await subscribed('microsoft');
        const value = Array.from({ length: 101 }, (_, i) => ({
          subscriptionId: `sub-${i}`,
          clientState: 'x',
        }));
        expect((await post(graphUrl, { value })).status).toBe(400);
      });

      it('queues the mailbox sync for a valid notification', async () => {
        const mailboxId = await subscribed('microsoft');
        const before = Date.now();
        expect(await h.graph.subscriptions.emit('me/messages')).toEqual([202]);
        const [job] = await h.queued(SYNC_JOB, mailboxId);
        expect(job!.runAt.getTime()).toBeGreaterThanOrEqual(before);
        expect(job!.runAt.getTime()).toBeLessThan(Date.now() + 1000);
        expect((await h.rows(mailboxId))[0]!.lastNotifiedAt).not.toBeNull();
      });

      it('refuses a wrong client state, an unknown subscription and a malformed body', async () => {
        const mailboxId = await subscribed('microsoft');
        const [{ body }] = h.graph.subscriptions.notifications('me/messages') as [
          { url: string; body: { value: Array<Record<string, unknown>> } },
        ];
        const item = body.value[0]!;
        const forged = await post(graphUrl, { value: [{ ...item, clientState: 'guess' }] });
        expect(forged.status).toBe(403);
        const unknown = await post(graphUrl, {
          value: [{ ...item, subscriptionId: crypto.randomUUID() }],
        });
        expect(unknown.status).toBe(403);
        expect((await post(graphUrl, { nope: true })).status).toBe(400);
        expect(await h.queued(SYNC_JOB, mailboxId)).toEqual([]);
        expect((await h.rows(mailboxId))[0]!.lastNotifiedAt).toBeNull();
      });

      it('ignores a replayed notification', async () => {
        const mailboxId = await subscribed('microsoft');
        const { body } = h.graph.subscriptions.notifications('me/messages')[0]!;
        expect((await post(graphUrl, body)).status).toBe(202);
        await handle.db.delete((await import('@cophrase/db')).jobs);
        await sleep(80); // past the debounce window
        expect((await post(graphUrl, body)).status).toBe(202);
        expect(await h.queued(SYNC_JOB, mailboxId)).toEqual([]);
      });

      it('debounces a burst into one queued sync', async () => {
        const mailboxId = await subscribed('microsoft');
        for (let i = 0; i < 10; i += 1) await h.graph.subscriptions.emit('me/messages', 'updated');
        expect(await h.queued(SYNC_JOB, mailboxId)).toHaveLength(1);
      });

      it('handles lifecycle events: removal recreates, reauthorization renews', async () => {
        const mailboxId = await subscribed('microsoft');
        const [first] = h.graph.subscriptions.live();
        expect(await h.graph.subscriptions.emitLifecycle(first!.id, 'subscriptionRemoved')).toBe(
          202,
        );
        expect((await h.rows(mailboxId))[0]).toMatchObject({ status: 'lapsed' });
        expect(await h.queued(SYNC_JOB, mailboxId)).toHaveLength(1);
        expect(await h.queued('mail.push', mailboxId)).toHaveLength(1);
        await h.sync.push!.reconcile(handle.db, mailboxId, { log: collectingLog() });
        const [second] = h.graph.subscriptions.live();
        expect(second!.id).not.toBe(first!.id);
        expect((await h.rows(mailboxId))[0]).toMatchObject({
          status: 'active',
          externalId: second!.id,
        });

        const expiry = second!.expiration.getTime();
        await sleep(5);
        expect(
          await h.graph.subscriptions.emitLifecycle(second!.id, 'reauthorizationRequired'),
        ).toBe(202);
        expect((await h.rows(mailboxId))[0]!.errorCode).toBe('reauthorization_required');
        await h.sync.push!.reconcile(handle.db, mailboxId, { log: collectingLog() });
        expect(h.graph.subscriptions.live()[0]!.id).toBe(second!.id);
        expect(h.graph.subscriptions.live()[0]!.expiration.getTime()).toBeGreaterThan(expiry);
        expect((await h.rows(mailboxId))[0]).toMatchObject({ status: 'active', errorCode: null });
      });

      it('is exempt from the cross-site rule, which still applies to other routes', async () => {
        const mailboxId = await subscribed('microsoft');
        const { body } = h.graph.subscriptions.notifications('me/messages')[0]!;
        const browserish = { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' };
        expect((await post(graphUrl, body, browserish)).status).toBe(202);
        expect(await h.queued(SYNC_JOB, mailboxId)).toHaveLength(1);
        // A forged notification from a page still fails its own authentication.
        const forged = await post(
          graphUrl,
          { value: [{ subscriptionId: 'x', clientState: 'y' }] },
          browserish,
        );
        expect(forged.status).toBe(403);
        const command = await h.app.inject({
          method: 'POST',
          url: '/v1/commands',
          headers: browserish,
          payload: { id: newId('cmd'), type: 'mail.mailbox.resync', payload: { mailboxId } },
        });
        expect(command.statusCode).toBe(403);
        expect(command.json()).toMatchObject({ code: 'forbidden' });
      });
    });

    describe('Gmail (Pub/Sub)', () => {
      async function watched(): Promise<Id<'mbx'>> {
        const mailboxId = await subscribed('gmail');
        expect(h.gmail.push.watch?.topicName).toBe('projects/push-project/topics/gmail');
        expect((await h.rows(mailboxId))[0]).toMatchObject({
          kind: 'gmail_watch',
          status: 'active',
          externalId: 'user@cophrase.test',
          lastSequence: String(h.gmail.historyId),
        });
        return mailboxId;
      }
      const newer = () => ({
        emailAddress: 'User@Cophrase.test',
        historyId: h.gmail.historyId + 5,
      });

      it('queues the sync for a notification with a valid token', async () => {
        const mailboxId = await watched();
        expect(await h.pubsub.push(newer())).toBe(204);
        expect(await h.queued(SYNC_JOB, mailboxId)).toHaveLength(1);
        expect((await h.rows(mailboxId))[0]!.lastSequence).toBe(String(h.gmail.historyId + 5));
      });

      it('refuses missing, forged, misaddressed and expired tokens', async () => {
        const mailboxId = await watched();
        const now = Math.floor(Date.now() / 1000);
        const refusals = [
          { token: null },
          { token: 'not.a.jwt' },
          { forged: true },
          { claims: { aud: 'https://other.example/v1/push/gmail' } },
          { claims: { email: 'someone@other-project.iam.gserviceaccount.com' } },
          { claims: { email_verified: false } },
          { claims: { iss: 'https://evil.example' } },
          { claims: { iat: now - 7200, exp: now - 3600 } },
          { header: { alg: 'none' } },
          { header: { kid: 'unknown-key' } },
        ];
        for (const refusal of refusals) {
          expect(await h.pubsub.push(newer(), refusal), JSON.stringify(refusal)).toBe(401);
        }
        expect(await h.queued(SYNC_JOB, mailboxId)).toEqual([]);
        expect((await h.rows(mailboxId))[0]!.lastSequence).toBe(String(h.gmail.historyId));
        expect(GMAIL_AUDIENCE).toBe(`${PUBLIC_URL}/v1/push/gmail`);
      });

      it('acknowledges an unknown address and a replayed history id without side effects', async () => {
        const mailboxId = await watched();
        expect(
          await h.pubsub.push({ emailAddress: 'stranger@example.com', historyId: 99999 }),
        ).toBe(204);
        expect(await h.queued(SYNC_JOB, mailboxId)).toEqual([]);
        // The history id the watch started at, and older: nothing new.
        expect(
          await h.pubsub.push({ emailAddress: 'user@cophrase.test', historyId: h.gmail.historyId }),
        ).toBe(204);
        expect(await h.pubsub.push({ emailAddress: 'user@cophrase.test', historyId: 1 })).toBe(204);
        expect(await h.queued(SYNC_JOB, mailboxId)).toEqual([]);
        expect(await h.pubsub.push(newer())).toBe(204);
        await handle.db.delete((await import('@cophrase/db')).jobs);
        await sleep(80);
        // The same message again (Pub/Sub redelivery or a replay).
        expect(await h.pubsub.push(newer())).toBe(204);
        expect(await h.queued(SYNC_JOB, mailboxId)).toEqual([]);
      });

      it('changes nothing for an account that cannot sync; the same message counts after re-link', async () => {
        const mailboxId = await watched();
        await handle.db.execute(
          sql`update mail.mailboxes set status = 'reconnect_required' where id = ${mailboxId}`,
        );
        expect(await h.pubsub.push(newer())).toBe(204);
        expect(await h.queued(SYNC_JOB, mailboxId)).toEqual([]);
        expect((await h.rows(mailboxId))[0]!.lastSequence).toBe(String(h.gmail.historyId));
        await handle.db.execute(
          sql`update mail.mailboxes set status = 'ready' where id = ${mailboxId}`,
        );
        expect(await h.pubsub.push(newer())).toBe(204);
        expect(await h.queued(SYNC_JOB, mailboxId)).toHaveLength(1);
      });

      it('logs refused tokens at most once a minute per reason', async () => {
        await watched();
        const log = collectingLog();
        for (let i = 0; i < 5; i += 1) {
          const request = h.pubsub.request(newer(), { forged: true });
          const reply = await h.sync.push!.gmailNotification(
            handle.db,
            {
              authorization: request.headers.get('authorization') ?? undefined,
              body: Buffer.from(await request.arrayBuffer()),
            },
            log,
          );
          expect(reply.status).toBe(401);
        }
        expect(log.warnings).toEqual([
          { obj: { reason: 'signature', suppressed: 0 }, message: 'Gmail push refused' },
        ]);
      });

      it('refuses a malformed payload', async () => {
        await watched();
        expect(await h.pubsub.push({ emailAddress: 'user@cophrase.test', historyId: 'x' })).toBe(
          400,
        );
        expect(await h.pubsub.push('nope')).toBe(400);
      });
    });

    describe('Google Calendar channels', () => {
      async function channel() {
        const mailboxId = await subscribed('gmail', ['mail', 'calendar']);
        const rows = await h.rows(mailboxId);
        const row = rows.find((r) => r.resource === 'calendar')!;
        expect(row).toMatchObject({
          kind: 'google_channel',
          status: 'active',
          target: 'user@cophrase.test',
        });
        const live = h.calendar.push.live('user@cophrase.test');
        expect(live).toHaveLength(1);
        expect(live[0]!.address).toBe(calendarUrl);
        return { mailboxId, channel: live[0]! };
      }

      it('queues the calendar sync for a valid notification (not for the sync message)', async () => {
        const { mailboxId } = await channel();
        // The channel's `sync` message arrived before the row existed (refused, harmless).
        expect(await h.queued(CALENDAR_JOBS.sync, mailboxId)).toEqual([]);
        expect(await h.calendar.push.emit('user@cophrase.test')).toEqual([200]);
        expect(await h.queued(CALENDAR_JOBS.sync, mailboxId)).toHaveLength(1);
        expect(await h.queued(SYNC_JOB, mailboxId)).toEqual([]);
      });

      it('refuses a wrong token, a wrong resource and an unknown channel; ignores replays', async () => {
        const { mailboxId, channel: live } = await channel();
        const send = (overrides: Record<string, string>) => {
          const headers = h.calendar.push.headersFor(live, 'exists');
          for (const [name, value] of Object.entries(overrides)) headers.set(name, value);
          return h.deliver(new Request(calendarUrl, { method: 'POST', headers }));
        };
        expect((await send({ 'x-goog-channel-token': 'guess' })).status).toBe(403);
        expect((await send({ 'x-goog-resource-id': 'other' })).status).toBe(403);
        expect((await send({ 'x-goog-channel-id': 'psb-unknown' })).status).toBe(403);
        const headers = h.calendar.push.headersFor(live, 'exists');
        headers.delete('x-goog-channel-token');
        expect(
          (await h.deliver(new Request(calendarUrl, { method: 'POST', headers }))).status,
        ).toBe(403);
        expect(await h.queued(CALENDAR_JOBS.sync, mailboxId)).toEqual([]);

        const valid = h.calendar.push.headersFor(live, 'exists');
        expect(
          (await h.deliver(new Request(calendarUrl, { method: 'POST', headers: valid }))).status,
        ).toBe(200);
        await handle.db.delete((await import('@cophrase/db')).jobs);
        await sleep(80);
        expect(
          (await h.deliver(new Request(calendarUrl, { method: 'POST', headers: valid }))).status,
        ).toBe(200);
        expect(await h.queued(CALENDAR_JOBS.sync, mailboxId)).toEqual([]);
      });
    });

    it('reports the push capability with the caller’s live subscriptions', async () => {
      await subscribed('gmail', ['mail', 'calendar']);
      const response = await h.app.inject({ url: '/v1/capabilities' });
      expect(response.json<{ capabilities: Record<string, unknown> }>().capabilities.push).toEqual({
        version: 1,
        mail: { gmail: true, microsoft: true },
        calendar: { google: true, microsoft: true },
        active: { mail: 1, calendar: 1 },
      });
    });
  });
}
