// SPDX-License-Identifier: AGPL-3.0-only

// SMTP for IMAP mailboxes: `mail.mailbox.set_smtp` against a scripted SMTP server (no Docker),
// and `mail.mailbox.link_imap` with SMTP against Greenmail's IMAP plus the scripted server. The
// login is checked (never mail sent), nothing is stored on failure, secrets stay out of command
// rows and responses, and the broker serves the SMTP login to the engine.
import { loadServerConfig } from '@cophrase/config';
import { CommandResponse, MAIL_COMMANDS, type MailboxCapabilities } from '@cophrase/contracts';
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
import {
  connectionsTo,
  createTestCertificate,
  startScriptedSmtpServer,
  type ScriptedSmtpServer,
  type TestCertificate,
} from '@cophrase/mail-providers/imap/testing/smtp-server';
import { createServer, type ServerModule, localServerIdentity } from '@cophrase/server';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  SECRET_KIND,
  createKeyCipher,
  insertSecret,
  newSecretRef,
  seal,
} from '../src/broker/secrets.ts';
import { createSelfBroker, type SelfBroker } from '../src/broker/self-broker.ts';
import type { LinkingOptions } from '../src/linking/options.ts';
import { relatedHost } from '../src/linking/smtp.ts';
import { createMailModule } from '../src/module.ts';
import { OAuthClientResolver } from '../src/oauth/clients.ts';
import { createMailbox } from '../src/repository.ts';
import { mailboxes } from '../src/schema.ts';
import { SEND_JOB } from '../src/sync/schedule.ts';
import { DRIVERS, addMailbox, createMailDatabase, otherIdentity } from './helpers.ts';

const IMAP_PASSWORD = 'imap-test-password';
const SMTP_USER = 'smtp-login@example.test';
const SMTP_PASSWORD = 'separate-smtp-password';
const CAPABILITIES: MailboxCapabilities = {
  multiLabel: false,
  categories: false,
  folders: true,
  serverSearch: true,
  write: true,
  move: true,
};

let certificate: TestCertificate;
let smtp: ScriptedSmtpServer;

/** Every SMTP connection goes to the scripted server, whatever port the command named. */
function smtpOptions(): NonNullable<LinkingOptions['smtp']> {
  return {
    tls: { ca: [certificate.cert] },
    // Generous: under a parallel test run the local TLS handshake can take seconds.
    connectionTimeout: 20_000,
    createConnection: connectionsTo(() => smtp.port),
  };
}

function linkingWith(imap: LinkingOptions['imap']): {
  broker: SelfBroker;
  linking: LinkingOptions;
} {
  const cipher = createKeyCipher(randomBytes(32));
  const broker = createSelfBroker({
    cipher,
    clients: new OAuthClientResolver({ builtIn: {}, cipher }),
  });
  return {
    broker,
    linking: { broker, publicUrl: 'http://localhost:8080', imap, smtp: smtpOptions() },
  };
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

async function command(target: FastifyInstance, type: string, payload: unknown) {
  const id = newId('cmd');
  const response = await target.inject({
    method: 'POST',
    url: '/v1/commands',
    payload: { id, type, payload },
  });
  return { id, status: response.statusCode, response: CommandResponse.parse(response.json()) };
}

/** A payload the command's schema refuses: HTTP 400 before anything runs. */
async function invalid(target: FastifyInstance, type: string, payload: unknown) {
  const response = await target.inject({
    method: 'POST',
    url: '/v1/commands',
    payload: { id: newId('cmd'), type, payload },
  });
  return response.statusCode;
}

/** An IMAP mailbox with a stored password, as `link_imap` leaves it. */
async function imapMailbox(
  handle: DatabaseHandle,
  broker: SelfBroker,
  identity: LocalIdentity,
): Promise<Id<'mbx'>> {
  const ref = newSecretRef({
    organizationId: identity.organizationId,
    owner: identity.userId,
    kind: SECRET_KIND.imapPassword,
  });
  const sealed = await seal(broker.cipher, ref, { v: 1, password: IMAP_PASSWORD });
  return handle.db.transaction(async (tx) => {
    const secretId = await insertSecret(tx, sealed);
    return createMailbox(tx, {
      organizationId: identity.organizationId,
      ownerUserId: identity.userId,
      provider: 'imap',
      address: `${newId('usr')}@example.test`,
      capabilities: CAPABILITIES,
      authMethod: 'password',
      credentialRef: secretId,
      status: 'ready',
      providerConfig: {
        // The scripted SMTP server is `localhost` too: the stored password may go there.
        imap: { host: 'localhost', port: 993, security: 'tls' },
        username: 'imap-user@example.test',
      },
    });
  });
}

const smtpPayload = (mailboxId: Id<'mbx'>, extra: Record<string, unknown> = {}) => ({
  mailboxId,
  host: 'localhost',
  port: 465,
  security: 'tls',
  ...extra,
});

beforeAll(async () => {
  certificate = createTestCertificate();
  smtp = await startScriptedSmtpServer(
    { mode: 'tls', username: 'imap-user@example.test', password: IMAP_PASSWORD, size: 13_700_000 },
    certificate,
  );
});
afterAll(async () => {
  await smtp?.close();
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`mail.mailbox.set_smtp on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let identity: LocalIdentity;
    let broker: SelfBroker;
    let desktop: FastifyInstance;
    let remote: FastifyInstance;

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
      identity = await ensureLocalIdentity(handle.db);
      const local = linkingWith(undefined);
      broker = local.broker;
      desktop = await app(
        handle,
        identity,
        createMailModule({ linking: local.linking }),
        'embedded',
      );
      // A server outside the app: the scripted server on 127.0.0.1 is off limits there.
      const shared = linkingWith(undefined);
      shared.linking.broker = broker;
      remote = await app(handle, identity, createMailModule({ linking: shared.linking }), 'remote');
    });
    beforeEach(() => {
      smtp.script.username = 'imap-user@example.test';
      smtp.script.password = IMAP_PASSWORD;
      smtp.script.mode = 'tls';
      smtp.accepted.length = 0;
    });
    afterAll(async () => {
      await desktop?.close();
      await remote?.close();
      await handle?.close();
    });

    const row = async (id: Id<'mbx'>) =>
      (await handle.db.select().from(mailboxes).where(eq(mailboxes.id, id)))[0]!;

    it('a corrected login ends the pause and runs the waiting sends', async () => {
      const mailboxId = await imapMailbox(handle, broker, identity);
      const before = await row(mailboxId);
      await handle.db
        .update(mailboxes)
        .set({ capabilities: { ...before.capabilities, send: false, smtpLoginRejected: true } })
        .where(eq(mailboxes.id, mailboxId));
      const { response } = await command(desktop, MAIL_COMMANDS.setSmtp, smtpPayload(mailboxId));
      expect(response).toMatchObject({ status: 'applied', result: { status: 'ok' } });
      const after = await row(mailboxId);
      expect(after.capabilities.send).toBe(true);
      expect(after.capabilities.smtpLoginRejected).toBeUndefined();
      const waiting = await handle.db.select().from(jobs).where(eq(jobs.kind, SEND_JOB));
      expect(waiting.map((job) => job.payload)).toContainEqual({ mailboxId });
    });

    it('checks the IMAP login on the SMTP server and turns sending on', async () => {
      const mailboxId = await imapMailbox(handle, broker, identity);
      const before = await row(mailboxId);
      const { response } = await command(desktop, MAIL_COMMANDS.setSmtp, smtpPayload(mailboxId));
      expect(response).toMatchObject({ status: 'applied', result: { status: 'ok' } });
      const after = await row(mailboxId);
      expect(after.providerConfig.smtp).toEqual({ host: 'localhost', port: 465, security: 'tls' });
      expect(after.providerConfig.smtpUsername).toBeUndefined();
      expect(after.capabilities).toMatchObject({ send: true, maxAttachmentBytes: 10_000_000 });
      expect(after.revision).toBeGreaterThan(before.revision);
      // No mail was sent by the check.
      expect(smtp.accepted).toEqual([]);
      await expect(broker.getCredentials(mailboxId)).resolves.toMatchObject({
        kind: 'password',
        smtp: {
          server: { host: 'localhost', port: 465, security: 'tls' },
          username: 'imap-user@example.test',
          password: IMAP_PASSWORD,
          savesSent: false,
        },
      });
    });

    it('stores a separate SMTP login encrypted and clears it again', async () => {
      const mailboxId = await imapMailbox(handle, broker, identity);
      smtp.script.username = SMTP_USER;
      smtp.script.password = SMTP_PASSWORD;
      const { id, response } = await command(
        desktop,
        MAIL_COMMANDS.setSmtp,
        smtpPayload(mailboxId, { username: SMTP_USER, password: SMTP_PASSWORD }),
      );
      expect(response).toMatchObject({ status: 'applied', result: { status: 'ok' } });
      expect(JSON.stringify(response)).not.toContain(SMTP_PASSWORD);
      const [stored] = await handle.db.select().from(commands).where(eq(commands.id, id));
      expect(JSON.stringify(stored)).not.toContain(SMTP_PASSWORD);
      const after = await row(mailboxId);
      expect(after.providerConfig.smtpUsername).toBe(SMTP_USER);
      expect(JSON.stringify(after)).not.toContain(SMTP_PASSWORD);
      const [secret] = await handle.db
        .select()
        .from(secrets)
        .where(eq(secrets.id, after.credentialRef as Id<'sec'>));
      expect(Buffer.from(secret!.ciphertext).toString('latin1')).not.toContain(SMTP_PASSWORD);
      await expect(broker.getCredentials(mailboxId)).resolves.toMatchObject({
        password: IMAP_PASSWORD,
        smtp: { username: SMTP_USER, password: SMTP_PASSWORD },
      });

      // Back to the IMAP login: the separate password is gone.
      smtp.script.username = 'imap-user@example.test';
      smtp.script.password = IMAP_PASSWORD;
      const reset = await command(desktop, MAIL_COMMANDS.setSmtp, smtpPayload(mailboxId));
      expect(reset.response).toMatchObject({ result: { status: 'ok' } });
      expect((await row(mailboxId)).providerConfig.smtpUsername).toBeUndefined();
      await expect(broker.getCredentials(mailboxId)).resolves.toMatchObject({
        smtp: { username: 'imap-user@example.test', password: IMAP_PASSWORD },
      });
    });

    it('reports a rejected login and changes nothing', async () => {
      const mailboxId = await imapMailbox(handle, broker, identity);
      const before = await row(mailboxId);
      const { response } = await command(
        desktop,
        MAIL_COMMANDS.setSmtp,
        smtpPayload(mailboxId, { username: SMTP_USER, password: 'wrong-password' }),
      );
      expect(response).toMatchObject({ status: 'applied', result: { status: 'auth_failed' } });
      const after = await row(mailboxId);
      expect(after.providerConfig).toEqual(before.providerConfig);
      expect(after.capabilities).toEqual(before.capabilities);
      expect(after.revision).toBe(before.revision);
      await expect(broker.getCredentials(mailboxId)).resolves.not.toHaveProperty('smtp');
    });

    it('requires TLS before AUTH (587 without STARTTLS)', async () => {
      const mailboxId = await imapMailbox(handle, broker, identity);
      const plain = await startScriptedSmtpServer(
        {
          mode: 'starttls',
          offerStartTls: false,
          authBeforeTls: true,
          username: 'imap-user@example.test',
          password: IMAP_PASSWORD,
        },
        certificate,
      );
      const local = linkingWith(undefined);
      local.linking.broker = broker;
      local.linking.smtp = {
        ...smtpOptions(),
        createConnection: connectionsTo(() => plain.port),
      };
      const target = await app(
        handle,
        identity,
        createMailModule({ linking: local.linking }),
        'embedded',
      );
      try {
        const { response } = await command(
          target,
          MAIL_COMMANDS.setSmtp,
          smtpPayload(mailboxId, { port: 587, security: 'starttls' }),
        );
        expect(response).toMatchObject({ result: { status: 'tls_required' } });
        expect(plain.sessions.flatMap((s) => s.commands)).not.toContain('AUTH');
        expect((await row(mailboxId)).capabilities.send).toBeUndefined();
      } finally {
        await target.close();
        await plain.close();
      }
    });

    it('refuses private addresses outside the app, port 25 and a port/security mismatch', async () => {
      const mailboxId = await imapMailbox(handle, broker, identity);
      for (const host of ['127.0.0.1', 'localhost', '[::1]', '169.254.169.254']) {
        const { response } = await command(
          remote,
          MAIL_COMMANDS.setSmtp,
          smtpPayload(mailboxId, { host, password: SMTP_PASSWORD }),
        );
        expect(response).toMatchObject({ result: { status: 'host_refused' } });
      }
      expect(
        await invalid(desktop, MAIL_COMMANDS.setSmtp, smtpPayload(mailboxId, { port: 25 })),
      ).toBe(400);
      expect(
        await invalid(
          desktop,
          MAIL_COMMANDS.setSmtp,
          smtpPayload(mailboxId, { port: 587, security: 'tls' }),
        ),
      ).toBe(400);
      expect((await row(mailboxId)).providerConfig.smtp).toBeUndefined();
    });

    it('sends the stored IMAP password only to a server related to the IMAP one', async () => {
      const mailboxId = await imapMailbox(handle, broker, identity);
      const sessions = smtp.sessions.length;
      const { response } = await command(
        desktop,
        MAIL_COMMANDS.setSmtp,
        smtpPayload(mailboxId, { host: 'smtp.elsewhere.example' }),
      );
      expect(response).toMatchObject({
        status: 'rejected',
        error: { code: 'bad_request', details: { reason: 'password_required' } },
      });
      // Refused before any connection: the stored password went nowhere.
      expect(smtp.sessions.length).toBe(sessions);
      // A different login name without a password: refused the same way.
      const renamed = await command(
        desktop,
        MAIL_COMMANDS.setSmtp,
        smtpPayload(mailboxId, { username: 'someone-else@example.test' }),
      );
      expect(renamed.response).toMatchObject({
        status: 'rejected',
        error: { details: { reason: 'password_required' } },
      });
      expect(smtp.sessions.length).toBe(sessions);
      expect(relatedHost('smtp.example.com', 'imap.example.com')).toBe(true);
      expect(relatedHost('SMTP.Example.com.', 'imap.example.com')).toBe(true);
      expect(relatedHost('mail.example.com', 'mail.example.com')).toBe(true);
      expect(relatedHost('smtp.attacker.com', 'imap.example.com')).toBe(false);
      expect(relatedHost('evil.example.com', 'imap.example.com')).toBe(false);
      expect(relatedHost('example.com', 'imap.example.com')).toBe(false);
      expect(relatedHost('10.0.0.2', '10.0.0.1')).toBe(false);
      expect(relatedHost('10.0.0.1', '10.0.0.1')).toBe(true);
      expect(relatedHost('smtp.example.com', undefined)).toBe(false);
    });

    it('rejects a certificate that is not valid for the host, naming it', async () => {
      const mailboxId = await imapMailbox(handle, broker, identity);
      // The test certificate names only `localhost`: by IP the check fails before AUTH.
      const { response } = await command(
        desktop,
        MAIL_COMMANDS.setSmtp,
        smtpPayload(mailboxId, { host: '127.0.0.1', password: IMAP_PASSWORD }),
      );
      expect(response).toMatchObject({
        status: 'rejected',
        error: { code: 'bad_request', details: { reason: 'certificate_invalid' } },
      });
      expect((await row(mailboxId)).providerConfig.smtp).toBeUndefined();
    });

    it('reports an unreachable server', async () => {
      const mailboxId = await imapMailbox(handle, broker, identity);
      const local = linkingWith(undefined);
      local.linking.broker = broker;
      local.linking.smtp = {
        ...smtpOptions(),
        connectionTimeout: 2_000,
        createConnection: connectionsTo(() => 1),
      };
      const target = await app(
        handle,
        identity,
        createMailModule({ linking: local.linking }),
        'embedded',
      );
      try {
        const { response } = await command(target, MAIL_COMMANDS.setSmtp, smtpPayload(mailboxId));
        expect(response).toMatchObject({ result: { status: 'unreachable' } });
      } finally {
        await target.close();
      }
    });

    it('a server key problem is an internal error, not a reconnect prompt', async () => {
      const mailboxId = await imapMailbox(handle, broker, identity);
      const secretId = (await row(mailboxId)).credentialRef as Id<'sec'>;
      // The stored password's key version is not configured on this server.
      await handle.db.update(secrets).set({ keyVersion: 7 }).where(eq(secrets.id, secretId));
      const failed = await desktop.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: { id: newId('cmd'), type: MAIL_COMMANDS.setSmtp, payload: smtpPayload(mailboxId) },
      });
      expect(failed.statusCode).toBe(500);
      expect(failed.json()).toMatchObject({ code: 'internal' });
      // An unreadable credential is still a reconnect prompt.
      await handle.db
        .update(secrets)
        .set({ keyVersion: 2, ciphertext: new Uint8Array([1, 2, 3]) })
        .where(eq(secrets.id, secretId));
      const broken = await command(desktop, MAIL_COMMANDS.setSmtp, smtpPayload(mailboxId));
      expect(broken.response).toMatchObject({ status: 'rejected', error: { code: 'conflict' } });
    });

    it("refuses another user's mailbox and mailboxes without an IMAP password", async () => {
      const other = await otherIdentity(handle);
      const theirs = await imapMailbox(handle, broker, other);
      const foreign = await command(desktop, MAIL_COMMANDS.setSmtp, smtpPayload(theirs));
      expect(foreign.response).toMatchObject({ status: 'rejected', error: { code: 'not_found' } });
      expect((await row(theirs)).providerConfig.smtp).toBeUndefined();
      const gmail = await addMailbox(handle, identity, { provider: 'gmail' });
      const notImap = await command(desktop, MAIL_COMMANDS.setSmtp, smtpPayload(gmail.id));
      expect(notImap.response).toMatchObject({
        status: 'rejected',
        error: { code: 'bad_request' },
      });
    });
  });
}

describe.runIf(greenmailEnabled())('IMAP linking with SMTP on Greenmail', () => {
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
      let broker: SelfBroker;

      beforeAll(async () => {
        handle = await createMailDatabase(driver);
        identity = await ensureLocalIdentity(handle.db);
        const local = linkingWith({
          tls: { rejectUnauthorized: false },
          connectionTimeout: 10_000,
        });
        broker = local.broker;
        desktop = await app(
          handle,
          identity,
          createMailModule({ linking: local.linking }),
          'embedded',
        );
      });
      afterAll(async () => {
        await desktop?.close();
        await handle?.close();
      });

      const linkPayload = (extra: Record<string, unknown> = {}) => ({
        mailboxId: newId('mbx'),
        address: server.user,
        imap: { host: server.host, port: server.imapPort, security: 'tls' },
        username: server.user,
        password: server.password,
        smtp: { host: 'localhost', port: 465, security: 'tls' },
        ...extra,
      });

      it('refuses a link whose SMTP login fails, storing nothing', async () => {
        smtp.script.username = SMTP_USER;
        smtp.script.password = SMTP_PASSWORD;
        const body = linkPayload({ smtpUsername: SMTP_USER, smtpPassword: 'wrong-password' });
        const { id, response } = await command(desktop, MAIL_COMMANDS.linkImap, body);
        expect(response).toMatchObject({
          status: 'rejected',
          error: { code: 'bad_request', details: { reason: 'smtp_auth_failed' } },
        });
        const [stored] = await handle.db.select().from(commands).where(eq(commands.id, id));
        expect(JSON.stringify(stored)).not.toContain('wrong-password');
        expect(JSON.stringify(stored)).not.toContain(server.password);
        expect(await handle.db.select().from(mailboxes)).toHaveLength(0);
      });

      it('links with a separate SMTP login and serves it to the engine', async () => {
        smtp.script.username = SMTP_USER;
        smtp.script.password = SMTP_PASSWORD;
        const body = linkPayload({ smtpUsername: SMTP_USER, smtpPassword: SMTP_PASSWORD });
        const { id, response } = await command(desktop, MAIL_COMMANDS.linkImap, body);
        expect(response).toMatchObject({ status: 'applied' });
        const [stored] = await handle.db.select().from(commands).where(eq(commands.id, id));
        expect(JSON.stringify(stored)).not.toContain(SMTP_PASSWORD);
        const [row] = await handle.db
          .select()
          .from(mailboxes)
          .where(eq(mailboxes.id, body.mailboxId));
        expect(row).toMatchObject({
          capabilities: { send: true, maxAttachmentBytes: 10_000_000 },
          providerConfig: { smtp: body.smtp, smtpUsername: SMTP_USER, username: server.user },
        });
        expect(JSON.stringify(row)).not.toContain(SMTP_PASSWORD);
        await expect(broker.getCredentials(body.mailboxId)).resolves.toMatchObject({
          password: server.password,
          smtp: { username: SMTP_USER, password: SMTP_PASSWORD, server: body.smtp },
        });
        expect(smtp.accepted).toEqual([]);
      });
    });
  }
});
