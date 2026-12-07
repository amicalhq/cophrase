// SPDX-License-Identifier: AGPL-3.0-only

// Linking and sync together: a Gmail mailbox linked through the OAuth flow (Gmail and OAuth
// fakes) gets its first sync scheduled, the job runs and threads show in the read API; after
// the grant is revoked the mailbox needs reconnecting, and a re-link resumes sync.
import { loadServerConfig } from '@cophrase/config';
import type { ThreadListResponse } from '@cophrase/contracts';
import { jobs, type DatabaseHandle, ensureLocalIdentity } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { GmailFake } from '@cophrase/mail-providers/gmail/fake';
import { createJobRunner, createServer, localServerIdentity } from '@cophrase/server';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createKeyCipher } from '../src/broker/secrets.ts';
import { createSelfBroker } from '../src/broker/self-broker.ts';
import { createMailModule } from '../src/module.ts';
import { OAuthClientResolver } from '../src/oauth/clients.ts';
import { mailboxes } from '../src/schema.ts';
import { createMailSync, type MailSync } from '../src/sync/index.ts';
import { SYNC_JOB } from '../src/sync/schedule.ts';
import { DRIVERS, createMailDatabase } from './helpers.ts';
import { recent } from './sync-helpers.ts';

const DESKTOP_CLIENT = { clientId: 'desktop-client.apps.test', clientSecret: 'desktop-not-secret' };
const REDIRECT = 'http://127.0.0.1:53111/callback';

for (const driver of DRIVERS) {
  describe.runIf(driver.enabled)(`linking then syncing a Gmail mailbox (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let gmail: GmailFake;
    let sync: MailSync;
    let app: FastifyInstance;

    beforeEach(async () => {
      handle = await createMailDatabase(driver);
      const identity = await ensureLocalIdentity(handle.db);
      gmail = new GmailFake({
        oauth: { clients: [{ ...DESKTOP_CLIENT, redirectUris: 'loopback' }] },
      });
      const fetch: typeof globalThis.fetch = (input, init) => gmail.fetch(input, init);
      const cipher = createKeyCipher(randomBytes(32));
      const broker = createSelfBroker({
        cipher,
        clients: new OAuthClientResolver({ builtIn: { 'google-desktop': DESKTOP_CLIENT }, cipher }),
        fetch,
      });
      sync = createMailSync({
        credentials: broker,
        adapters: { fetch, gmail: { sleep: () => Promise.resolve() } },
      });
      const serverConfig = loadServerConfig({ NODE_ENV: 'test' });
      app = await createServer({
        config: serverConfig,
        db: handle.db,
        modules: [
          createMailModule({ sync, linking: { broker, publicUrl: 'http://localhost:8080' } }),
        ],
        deployment: 'embedded',
        serverIdentity: localServerIdentity('embedded', {}, identity),
      });
    });
    afterEach(async () => {
      await app.close();
      await handle.close();
    });

    const post = async <T>(url: string, payload: object) => {
      const response = await app.inject({ method: 'POST', url, payload });
      expect(response.statusCode).toBe(200);
      return response.json<T>();
    };

    /** The desktop flow: start, consent on the fake, hand the loopback query back. */
    const link = async () => {
      const started = await post<{ flowId: string; authorizeUrl: string }>(
        '/v1/mail/oauth/gmail/start',
        { client: 'desktop', redirectUri: REDIRECT },
      );
      const back = new URL(gmail.oauth.authorize(started.authorizeUrl));
      return post<{ mailboxId: Id<'mbx'> }>('/v1/mail/oauth/complete', {
        flowId: started.flowId,
        state: back.searchParams.get('state'),
        code: back.searchParams.get('code'),
      });
    };

    const status = async (id: Id<'mbx'>) =>
      (await handle.db.select().from(mailboxes).where(eq(mailboxes.id, id)))[0]?.status;

    const inbox = async () => {
      const response = await app.inject({ url: '/v1/mail/threads?view=inbox&limit=100' });
      return response.json<ThreadListResponse>().threads.map((thread) => thread.subject);
    };

    const runJobs = () => createJobRunner({ db: handle.db, jobs: sync.jobs }).drain();

    it('schedules and runs the first sync, and resumes after a re-link', async () => {
      for (let i = 0; i < 5; i += 1) {
        gmail.insertMessage({
          from: { email: 'alice@example.test' },
          to: [{ email: gmail.address }],
          subject: `Hello ${i}`,
          date: recent(i),
          text: `Body ${i}`,
        });
      }
      const { mailboxId } = await link();
      const queued = await handle.db.select().from(jobs).where(eq(jobs.kind, SYNC_JOB));
      expect(queued).toHaveLength(1);
      expect(queued[0]!.payload).toEqual({ mailboxId });

      await runJobs();
      expect(await status(mailboxId)).toBe('ready');
      expect((await inbox()).sort()).toEqual([0, 1, 2, 3, 4].map((i) => `Hello ${i}`));

      // The user revokes access: the access token stops working and the grant cannot refresh,
      // so the next run needs reconnecting and stops scheduling itself.
      gmail.oauth.revokeAll();
      gmail.revokeAccess();
      gmail.insertMessage({
        from: { email: 'alice@example.test' },
        to: [{ email: gmail.address }],
        subject: 'After revoke',
        date: new Date(),
        text: 'x',
      });
      expect((await sync.engine.syncMailbox(handle.db, mailboxId)).delayMs).toBeNull();
      expect(await status(mailboxId)).toBe('reconnect_required');

      // Re-linking the same account clears it and queues a sync that picks up the new mail.
      expect((await link()).mailboxId).toBe(mailboxId);
      expect(await status(mailboxId)).not.toBe('reconnect_required');
      await handle.db
        .update(jobs)
        .set({ runAt: new Date(0) })
        .where(eq(jobs.kind, SYNC_JOB));
      await runJobs();
      expect(await status(mailboxId)).toBe('ready');
      expect(await inbox()).toContain('After revoke');
    });
  });
}
