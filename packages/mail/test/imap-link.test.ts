// SPDX-License-Identifier: AGPL-3.0-only

// `mail.mailbox.link_imap`: the host policy (no Docker needed) and real logins against
// Greenmail (skipped locally without Docker, required in CI).
import { loadServerConfig } from '@cophrase/config';
import { CommandResponse, MAIL_COMMANDS } from '@cophrase/contracts';
import {
  commands,
  jobs,
  secrets,
  type DatabaseHandle,
  ensureLocalIdentity,
  type LocalIdentity,
} from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import {
  greenmailEnabled,
  startGreenmail,
  type Greenmail,
} from '@cophrase/mail-providers/imap/testing';
import { createServer, type ServerModule, localServerIdentity } from '@cophrase/server';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createKeyCipher } from '../src/broker/secrets.ts';
import { createSelfBroker, type SelfBroker } from '../src/broker/self-broker.ts';
import type { CalDavLinkCheck, CalDavLinkStatus, LinkingOptions } from '../src/linking/options.ts';
import type { ServicesChange } from '../src/linking/services.ts';
import { createMailModule } from '../src/module.ts';
import { OAuthClientResolver } from '../src/oauth/clients.ts';
import { mailboxes } from '../src/schema.ts';
import { DRIVERS, createMailDatabase } from './helpers.ts';

function linkingWith(imap: LinkingOptions['imap']): {
  broker: SelfBroker;
  linking: LinkingOptions;
} {
  const cipher = createKeyCipher(randomBytes(32));
  const broker = createSelfBroker({
    cipher,
    clients: new OAuthClientResolver({ builtIn: {}, cipher }),
  });
  return { broker, linking: { broker, publicUrl: 'http://localhost:8080', imap } };
}

async function app(
  handle: DatabaseHandle,
  identity: LocalIdentity,
  module: ServerModule,
  deployment: 'embedded' | 'remote',
): Promise<FastifyInstance> {
  const serverConfig = loadServerConfig({ NODE_ENV: 'test' });
  return createServer({
    config: serverConfig,
    db: handle.db,
    modules: [module],
    deployment,
    localIdentityPolicy: { allowed: true },
    serverIdentity: localServerIdentity(deployment, { allowed: true }, identity),
  });
}

function payload(
  server: { host: string; port: number },
  overrides: { password?: string; username?: string } = {},
) {
  return {
    mailboxId: newId('mbx'),
    address: 'user@cophrase.test',
    displayName: 'IMAP test',
    imap: { host: server.host, port: server.port, security: 'tls' as const },
    username: overrides.username ?? 'user@cophrase.test',
    password: overrides.password ?? 'wrong-password',
  };
}

async function link(
  target: FastifyInstance,
  body: ReturnType<typeof payload> & { caldav?: { url: string; username?: string } },
) {
  const id = newId('cmd');
  const response = await target.inject({
    method: 'POST',
    url: '/v1/commands',
    payload: { id, type: MAIL_COMMANDS.linkImap, payload: body },
  });
  const json: unknown = response.json();
  if (response.statusCode !== 200)
    throw new Error(`HTTP ${response.statusCode}: ${JSON.stringify(json)}`);
  return { id, response: CommandResponse.parse(json) };
}

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`IMAP link host policy on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let identity: LocalIdentity;
    let remote: FastifyInstance;

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
      identity = await ensureLocalIdentity(handle.db);
      remote = await app(
        handle,
        identity,
        createMailModule({ linking: linkingWith(undefined).linking }),
        'remote',
      );
    });
    afterAll(async () => {
      await remote?.close();
      await handle?.close();
    });

    it('refuses private and metadata addresses and unusual ports outside the app', async () => {
      for (const host of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '[::1]', 'localhost']) {
        const { response } = await link(remote, payload({ host, port: 993 }));
        expect(response).toMatchObject({
          status: 'rejected',
          error: { details: { reason: 'host_not_allowed' } },
        });
      }
      const { response } = await link(remote, payload({ host: '93.184.215.14', port: 25 }));
      expect(response).toMatchObject({ error: { details: { reason: 'host_not_allowed' } } });
      expect(await handle.db.select().from(mailboxes)).toHaveLength(0);
      expect(await handle.db.select().from(secrets)).toHaveLength(0);
    });
  });
}

describe.runIf(greenmailEnabled())('IMAP linking on Greenmail', () => {
  let server: Greenmail;

  beforeAll(async () => {
    server = await startGreenmail();
  }, 120_000);
  afterAll(async () => {
    await server?.stop();
  });

  for (const driver of DRIVERS) {
    describe.skipIf(!driver.enabled)(driver.name, () => {
      let handle: DatabaseHandle;
      let identity: LocalIdentity;
      let desktop: FastifyInstance;
      let remote: FastifyInstance;
      let broker: SelfBroker;
      const tls = { rejectUnauthorized: false };

      beforeAll(async () => {
        handle = await createMailDatabase(driver);
        identity = await ensureLocalIdentity(handle.db);
        const local = linkingWith({ tls, connectionTimeout: 10_000 });
        broker = local.broker;
        desktop = await app(
          handle,
          identity,
          createMailModule({ linking: local.linking }),
          'embedded',
        );
        // A server outside the app with the default policy: Greenmail on 127.0.0.1 is off limits.
        remote = await app(
          handle,
          identity,
          createMailModule({ linking: linkingWith({ tls }).linking }),
          'remote',
        );
      });
      afterAll(async () => {
        await desktop?.close();
        await remote?.close();
        await handle?.close();
      });

      it('rejects a bad password without storing anything', async () => {
        const body = payload({ host: server.host, port: server.imapPort });
        const { id, response } = await link(desktop, body);
        expect(response).toMatchObject({
          status: 'rejected',
          error: { code: 'bad_request', details: { reason: 'auth_failed' } },
        });
        expect(JSON.stringify(response)).not.toContain(body.password);
        const [stored] = await handle.db.select().from(commands).where(eq(commands.id, id));
        expect(JSON.stringify(stored)).not.toContain(body.password);
        expect(await handle.db.select().from(mailboxes)).toHaveLength(0);
      });

      it('rejects the loopback server outside the app', async () => {
        const { response } = await link(
          remote,
          payload({ host: server.host, port: server.imapPort }, { password: server.password }),
        );
        expect(response).toMatchObject({ error: { details: { reason: 'host_not_allowed' } } });
      });

      it('tells a certificate the app does not trust apart from an unreachable server', async () => {
        // Certificates checked as usual: Greenmail's own is self-signed.
        const strict = await app(
          handle,
          identity,
          createMailModule({
            linking: linkingWith({ tls: {}, connectionTimeout: 10_000 }).linking,
          }),
          'embedded',
        );
        try {
          const { response } = await link(
            strict,
            payload({ host: server.host, port: server.imapPort }, { password: server.password }),
          );
          expect(response).toMatchObject({
            status: 'rejected',
            error: { code: 'bad_request', details: { reason: 'certificate_invalid' } },
          });
        } finally {
          await strict.close();
        }
      });

      it('rejects an unreachable server', async () => {
        const { response } = await link(desktop, payload({ host: '127.0.0.1', port: 1 }));
        expect(response).toMatchObject({
          status: 'rejected',
          error: { code: 'provider_error', details: { reason: 'unreachable' } },
        });
      });

      it('adds the CalDAV calendar with the same password when asked, after checking its login', async () => {
        const checks: CalDavLinkCheck[] = [];
        const changes: ServicesChange[] = [];
        let answer: CalDavLinkStatus = 'auth_failed';
        const local = linkingWith({ tls, connectionTimeout: 10_000 });
        const withCalendar = await app(
          handle,
          identity,
          createMailModule({
            linking: {
              ...local.linking,
              caldav: {
                verify: (input) => {
                  checks.push(input);
                  return Promise.resolve(answer);
                },
              },
              onServicesChanged: (_tx, change) => {
                changes.push(change);
              },
            },
          }),
          'embedded',
        );
        try {
          const caldav = {
            url: 'https://caldav.icloud.com/',
            username: 'apple-account@example.test',
          };
          const refused = {
            ...payload({ host: server.host, port: server.imapPort }, { password: server.password }),
            caldav,
          };
          const { response } = await link(withCalendar, refused);
          expect(response).toMatchObject({
            status: 'rejected',
            error: { code: 'bad_request', details: { reason: 'caldav_auth_failed' } },
          });
          expect(checks).toEqual([
            {
              url: caldav.url,
              username: caldav.username,
              password: server.password,
              address: refused.address,
              publicOnly: false,
            },
          ]);
          expect(
            await handle.db.select().from(mailboxes).where(eq(mailboxes.id, refused.mailboxId)),
          ).toEqual([]);

          answer = 'ok';
          const body = {
            ...refused,
            mailboxId: newId('mbx'),
            address: 'second@cophrase.test',
            caldav: { url: caldav.url },
          };
          const linked = await link(withCalendar, body);
          expect(linked.response).toMatchObject({ status: 'applied' });
          // Without its own login, the IMAP username is the CalDAV one.
          expect(checks.at(-1)?.username).toBe(body.username);
          const [row] = await handle.db
            .select()
            .from(mailboxes)
            .where(eq(mailboxes.id, body.mailboxId));
          expect(row).toMatchObject({
            services: ['mail', 'calendar'],
            capabilities: {
              calendar: { read: true, write: true, conference: null, sendUpdatesChoice: false },
            },
            providerConfig: { caldav: { url: caldav.url, username: body.username } },
          });
          expect(changes).toEqual([
            {
              mailbox: { id: body.mailboxId, organizationId: identity.organizationId },
              before: ['mail'],
              after: ['mail', 'calendar'],
              reason: 'granted',
            },
          ]);
        } finally {
          await withCalendar.close();
        }
        // A server without CalDAV support refuses the calendar instead of linking without it.
        const plain = await link(desktop, {
          ...payload({ host: server.host, port: server.imapPort }, { password: server.password }),
          address: 'third@cophrase.test',
          caldav: { url: 'https://caldav.icloud.com/' },
        });
        expect(plain.response).toMatchObject({
          error: { details: { reason: 'caldav_not_supported' } },
        });
      });

      it('links with the right password and serves it to the sync engine', async () => {
        const body = payload(
          { host: server.host, port: server.imapPort },
          { password: server.password },
        );
        const { id, response } = await link(desktop, body);
        expect(response).toMatchObject({
          status: 'applied',
          result: { mailboxId: body.mailboxId },
        });
        expect(JSON.stringify(response)).not.toContain(server.password);
        const [stored] = await handle.db.select().from(commands).where(eq(commands.id, id));
        expect(JSON.stringify(stored)).not.toContain(server.password);
        const [row] = await handle.db
          .select()
          .from(mailboxes)
          .where(eq(mailboxes.id, body.mailboxId));
        expect(row).toMatchObject({
          provider: 'imap',
          authMethod: 'password',
          credentialBroker: 'self',
          status: 'connecting',
          providerConfig: {
            imap: body.imap,
            username: body.username,
          },
        });
        expect(JSON.stringify(row)).not.toContain(server.password);
        const [secret] = await handle.db
          .select()
          .from(secrets)
          .where(eq(secrets.id, row!.credentialRef as Id<'sec'>));
        expect(Buffer.from(secret!.ciphertext).toString('latin1')).not.toContain(server.password);
        await expect(broker.getCredentials(body.mailboxId)).resolves.toEqual({
          kind: 'password',
          username: body.username,
          password: server.password,
          imap: body.imap,
          generation: row!.credentialRef,
        });
        const queued = await handle.db.select().from(jobs).where(eq(jobs.kind, 'mail.sync'));
        expect(queued.map((job) => job.payload)).toContainEqual({ mailboxId: body.mailboxId });

        const again = await link(desktop, { ...body, mailboxId: newId('mbx') });
        expect(again.response).toMatchObject({ status: 'rejected', error: { code: 'conflict' } });
      });
    });
  }
});
