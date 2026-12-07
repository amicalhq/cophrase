// SPDX-License-Identifier: AGPL-3.0-only

// SMTP transport against a scripted server: TLS rules (never cleartext AUTH), the host and port
// policy, reply mapping (4xx transient, 5xx permanent), a refused recipient stopping the message
// before any byte, a connection lost after DATA, and SIZE.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import SMTPConnection from 'nodemailer/lib/smtp-connection';
import { ProviderError, SendRefusedError, SmtpLoginRejectedError } from '../adapter.ts';
import { resolveSmtpHost } from './host-policy.ts';
import {
  SmtpNotSentError,
  attachmentLimitFromSize,
  sendSmtp,
  verifySmtp,
  type SmtpLogin,
  type SmtpTransportOptions,
} from './smtp.ts';
import {
  createTestCertificate,
  startScriptedSmtpServer,
  type ScriptedSmtpServer,
  type SmtpScript,
  type TestCertificate,
} from './testing/smtp-server.ts';

const USER = 'sender@example.test';
const PASSWORD = 'smtp-test-password';
const MESSAGE = Buffer.from(
  'From: sender@example.test\r\nTo: alice@example.test\r\nSubject: Hi\r\nMessage-ID: <t1@example.test>\r\n\r\nHello\r\n',
);

let certificate: TestCertificate;
let server: ScriptedSmtpServer | null = null;

beforeAll(() => {
  certificate = createTestCertificate();
});
afterEach(async () => {
  await server?.close();
  server = null;
});
afterAll(async () => {
  await server?.close();
});

async function start(script: Partial<SmtpScript> & Pick<SmtpScript, 'mode'>) {
  server = await startScriptedSmtpServer(
    { username: USER, password: PASSWORD, ...script },
    certificate,
  );
  return server;
}

function login(s: ScriptedSmtpServer, extra: Partial<SmtpLogin> = {}): SmtpLogin {
  return {
    server: { host: 'localhost', port: s.port, security: s.script.mode },
    username: USER,
    password: PASSWORD,
    ...extra,
  };
}

/** Verifies the test certificate (no `rejectUnauthorized: false`), with the local port allowed. */
function transport(s: ScriptedSmtpServer, extra: SmtpTransportOptions = {}): SmtpTransportOptions {
  return {
    tls: { ca: [certificate.cert] },
    extraPorts: [s.port],
    connectionTimeout: 5_000,
    ...extra,
  };
}

const authCommands = (s: ScriptedSmtpServer) =>
  s.sessions.flatMap((x) => x.commands).filter((c) => c === 'AUTH');

describe('SMTP host and port policy', () => {
  it('allows 465 and 587 and refuses 25 and any other port, with or without a policy', async () => {
    await expect(resolveSmtpHost('smtp.example.test', 465, undefined)).resolves.toMatchObject({
      connectHost: 'smtp.example.test',
    });
    await expect(resolveSmtpHost('smtp.example.test', 587, undefined)).resolves.toBeDefined();
    await expect(resolveSmtpHost('smtp.example.test', 25, undefined)).rejects.toThrow(/port/);
    await expect(resolveSmtpHost('smtp.example.test', 2525, undefined)).rejects.toThrow(/port/);
    // Port 25 stays refused even when a test lists it.
    await expect(
      resolveSmtpHost('smtp.example.test', 25, undefined, undefined, [25]),
    ).rejects.toThrow(/port/);
    await expect(
      resolveSmtpHost('smtp.example.test', 993, { allowPrivate: true, allowedPorts: [993] }),
    ).rejects.toThrow(/port/);
  });

  it('without allowPrivate refuses private addresses and pins the first public one', async () => {
    const policy = { allowPrivate: false };
    await expect(resolveSmtpHost('127.0.0.1', 465, policy)).rejects.toThrow(/not allowed/);
    await expect(resolveSmtpHost('[::1]', 465, policy)).rejects.toThrow(/not allowed/);
    await expect(resolveSmtpHost('::ffff:169.254.169.254', 465, policy)).rejects.toThrow(
      /not allowed/,
    );
    const resolver = () =>
      Promise.resolve([
        { address: '10.0.0.5', family: 4 },
        { address: '203.0.113.7', family: 4 },
      ]);
    await expect(resolveSmtpHost('smtp.example.test', 587, policy, resolver)).resolves.toEqual({
      connectHost: '203.0.113.7',
      servername: 'smtp.example.test',
    });
    const onlyPrivate = () => Promise.resolve([{ address: '192.168.1.2', family: 4 }]);
    await expect(resolveSmtpHost('smtp.example.test', 587, policy, onlyPrivate)).rejects.toThrow(
      /not allowed/,
    );
  });

  it('connects to the pinned address and verifies the certificate against the hostname', async () => {
    const s = await start({ mode: 'tls' });
    const seen: SMTPConnection.Options[] = [];
    const result = await verifySmtp(
      login(s),
      transport(s, {
        hostPolicy: { allowPrivate: false, allowHosts: [] },
        resolveHost: () => Promise.resolve([{ address: '127.0.0.1', family: 4 }]),
        createConnection: (options) => {
          seen.push(options);
          return new SMTPConnection(options);
        },
      }),
    );
    // 127.0.0.1 is private: refused before any connection.
    expect(result.status).toBe('host_refused');
    expect(seen).toHaveLength(0);

    const pinned = await verifySmtp(
      login(s),
      transport(s, {
        hostPolicy: { allowPrivate: true },
        createConnection: (options) => {
          seen.push(options);
          return new SMTPConnection(options);
        },
      }),
    );
    expect(pinned.status).toBe('ok');
    expect(seen[0]).toMatchObject({
      secure: true,
      ignoreTLS: false,
      opportunisticTLS: false,
      logger: false,
      name: '[127.0.0.1]',
    });
  });

  it('refuses a certificate that does not name the host', async () => {
    const s = await start({ mode: 'tls' });
    // The certificate names only `localhost`: by IP the check fails, and nothing is sent.
    const result = await verifySmtp(
      { ...login(s), server: { host: '127.0.0.1', port: s.port, security: 'tls' } },
      transport(s),
    );
    expect(result.status).toBe('certificate_invalid');
    expect(authCommands(s)).toEqual([]);
    // A send fails for good with a fix to make, instead of retrying forever as "unreachable".
    const refused = sendSmtp(
      { ...login(s), server: { host: '127.0.0.1', port: s.port, security: 'tls' } },
      { from: USER, to: ['alice@example.test'] },
      MESSAGE,
      transport(s),
    );
    await expect(refused).rejects.toBeInstanceOf(SendRefusedError);
    await expect(refused).rejects.toMatchObject({ reason: 'send_not_allowed' });
    await expect(refused).rejects.toThrow(/certificate/);
    expect(authCommands(s)).toEqual([]);
  });

  it('reports an untrusted certificate after STARTTLS as certificate_invalid', async () => {
    const s = await start({ mode: 'starttls' });
    // Trusting no CA: the upgrade fails verification.
    const result = await verifySmtp(login(s), {
      extraPorts: [s.port],
      connectionTimeout: 5_000,
    });
    expect(result.status).toBe('certificate_invalid');
    expect(authCommands(s)).toEqual([]);
  });

  it('refuses a mismatched port and security pair', async () => {
    const s = await start({ mode: 'tls' });
    const result = await verifySmtp(
      { ...login(s), server: { host: 'localhost', port: 465, security: 'starttls' } },
      transport(s),
    );
    expect(result.status).toBe('host_refused');
  });
});

describe('SMTP TLS', () => {
  it('logs in over implicit TLS and reports SIZE', async () => {
    const s = await start({ mode: 'tls', size: 1_370_000 });
    const result = await verifySmtp(login(s), transport(s));
    expect(result).toEqual({ status: 'ok', maxMessageBytes: 1_370_000 });
    expect(s.sessions[0]!.authOverTls).toEqual([true]);
    expect(s.accepted).toEqual([]);
    expect(attachmentLimitFromSize(1_370_000)).toBe(1_000_000);
    expect(attachmentLimitFromSize(100 * 1024 * 1024)).toBe(25 * 1024 * 1024);
    expect(attachmentLimitFromSize(null)).toBe(25 * 1024 * 1024);
  });

  it('upgrades with STARTTLS before AUTH', async () => {
    const s = await start({ mode: 'starttls' });
    const result = await verifySmtp(login(s), transport(s));
    expect(result.status).toBe('ok');
    const commands = s.sessions[0]!.commands;
    expect(commands.indexOf('STARTTLS')).toBeGreaterThanOrEqual(0);
    expect(commands.indexOf('STARTTLS')).toBeLessThan(commands.indexOf('AUTH'));
    expect(s.sessions[0]!.authOverTls).toEqual([true]);
  });

  it('never authenticates when the server offers no STARTTLS, even if it offers AUTH', async () => {
    const s = await start({ mode: 'starttls', offerStartTls: false, authBeforeTls: true });
    const result = await verifySmtp(login(s), transport(s));
    expect(result.status).toBe('tls_required');
    expect(authCommands(s)).toEqual([]);
    await expect(
      sendSmtp(login(s), { from: USER, to: ['alice@example.test'] }, MESSAGE, transport(s)),
    ).rejects.toBeInstanceOf(SmtpNotSentError);
    expect(authCommands(s)).toEqual([]);
    expect(s.accepted).toEqual([]);
  });

  it('refuses to log in on a connection that is not encrypted (backstop)', async () => {
    const s = await start({ mode: 'starttls', authBeforeTls: true });
    // A connection built to skip TLS: the check before AUTH still refuses it.
    const result = await verifySmtp(
      login(s),
      transport(s, {
        createConnection: (options) =>
          new SMTPConnection({ ...options, requireTLS: false, ignoreTLS: true }),
      }),
    );
    expect(result.status).toBe('tls_required');
    expect(authCommands(s)).toEqual([]);
  });

  it('reports a rejected login and an unreachable server', async () => {
    const s = await start({ mode: 'tls' });
    expect((await verifySmtp(login(s, { password: 'wrong' }), transport(s))).status).toBe(
      'auth_failed',
    );
    const port = s.port;
    await s.close();
    server = null;
    const down = await verifySmtp(
      { server: { host: 'localhost', port, security: 'tls' }, username: USER, password: PASSWORD },
      { tls: { ca: [certificate.cert] }, extraPorts: [port], connectionTimeout: 2_000 },
    );
    expect(down.status).toBe('unreachable');
  });
});

describe('SMTP send replies', () => {
  const envelope = { from: USER, to: ['alice@example.test', 'hidden@example.test'] };

  it('delivers to every envelope recipient', async () => {
    const s = await start({ mode: 'tls' });
    await expect(sendSmtp(login(s), envelope, MESSAGE, transport(s))).resolves.toMatchObject({
      serverMessageId: null,
    });
    expect(s.accepted).toHaveLength(1);
    expect(s.accepted[0]!.to).toEqual(envelope.to);
    expect(s.accepted[0]!.data).toContain('Subject: Hi');
  });

  it('maps a refused sender to identity_refused', async () => {
    const s = await start({ mode: 'tls', mailReply: () => '553 5.7.1 Sender address rejected' });
    const refused = sendSmtp(login(s), envelope, MESSAGE, transport(s));
    await expect(refused).rejects.toBeInstanceOf(SendRefusedError);
    await expect(refused).rejects.toMatchObject({ reason: 'identity_refused' });
    expect(s.accepted).toEqual([]);
  });

  it('stops before any byte when one recipient is refused and another accepted', async () => {
    const s = await start({
      mode: 'tls',
      rcptReply: (to) => (to.startsWith('hidden') ? '550 5.1.1 No such user' : '250 OK'),
    });
    const refused = sendSmtp(login(s), envelope, MESSAGE, transport(s));
    await expect(refused).rejects.toMatchObject({ reason: 'invalid_recipient' });
    await expect(refused).rejects.toThrow(/1 recipient/);
    // Nothing was taken: the transaction never ended.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(s.accepted).toEqual([]);
  });

  it('maps every recipient refused to invalid_recipient and a deferred one to not sent', async () => {
    const s = await start({ mode: 'tls', rcptReply: () => '550 5.1.1 No such user' });
    await expect(sendSmtp(login(s), envelope, MESSAGE, transport(s))).rejects.toMatchObject({
      reason: 'invalid_recipient',
    });
    s.script.rcptReply = () => '450 4.2.1 Try later';
    const deferred = sendSmtp(login(s), envelope, MESSAGE, transport(s));
    await expect(deferred).rejects.toBeInstanceOf(SmtpNotSentError);
    await expect(deferred).rejects.toMatchObject({ code: 'rate_limited' });
    expect(s.accepted).toEqual([]);
  });

  it('maps 4xx after the message to not sent and 5xx to a permanent refusal', async () => {
    const s = await start({ mode: 'tls', finalReply: () => '451 4.3.0 Local error' });
    await expect(sendSmtp(login(s), envelope, MESSAGE, transport(s))).rejects.toMatchObject({
      notSent: true,
      code: 'rate_limited',
    });
    s.script.finalReply = () => '552 5.3.4 Message too big';
    await expect(sendSmtp(login(s), envelope, MESSAGE, transport(s))).rejects.toMatchObject({
      reason: 'too_large',
    });
    s.script.finalReply = () => '550 5.4.5 Daily sending quota exceeded';
    await expect(sendSmtp(login(s), envelope, MESSAGE, transport(s))).rejects.toMatchObject({
      reason: 'sending_limit',
    });
    s.script.finalReply = () => '554 5.7.1 Message rejected';
    await expect(sendSmtp(login(s), envelope, MESSAGE, transport(s))).rejects.toMatchObject({
      reason: 'send_not_allowed',
    });
  });

  it('refuses a message larger than SIZE before sending it', async () => {
    const s = await start({ mode: 'tls', size: 64 });
    await expect(sendSmtp(login(s), envelope, MESSAGE, transport(s))).rejects.toMatchObject({
      reason: 'too_large',
    });
    expect(s.sessions[0]!.commands).not.toContain('MAIL');
  });

  it('reports a connection lost after DATA as unknown, never as not sent', async () => {
    const s = await start({ mode: 'tls', finalReply: () => 'drop' });
    const lost = sendSmtp(login(s), envelope, MESSAGE, transport(s));
    await expect(lost).rejects.toBeInstanceOf(ProviderError);
    await expect(lost).rejects.toMatchObject({ code: 'network' });
    await expect(lost).rejects.not.toBeInstanceOf(SmtpNotSentError);
    // The server did take it.
    expect(s.accepted).toHaveLength(1);
  });

  it('reports a connection lost mid-message, before the terminating dot, as not sent', async () => {
    const s = await start({ mode: 'tls', dropAfterDataBytes: 256 * 1024 });
    const large = Buffer.concat([MESSAGE, Buffer.alloc(2 * 1024 * 1024, 'x')]);
    const lost = sendSmtp(login(s), envelope, large, transport(s));
    await expect(lost).rejects.toBeInstanceOf(SmtpNotSentError);
    await expect(lost).rejects.toMatchObject({ notSent: true, code: 'network' });
    expect(s.accepted).toEqual([]);
  });

  it('reports a failed login and a refused port as permanent, an unreachable server as not sent', async () => {
    const s = await start({ mode: 'tls' });
    await expect(
      sendSmtp(login(s, { password: 'wrong' }), envelope, MESSAGE, transport(s)),
    ).rejects.toBeInstanceOf(SmtpLoginRejectedError);
    await expect(
      sendSmtp(
        { ...login(s), server: { host: 'localhost', port: 25, security: 'starttls' } },
        envelope,
        MESSAGE,
        transport(s),
      ),
    ).rejects.toMatchObject({ reason: 'send_not_allowed' });
    const port = s.port;
    await s.close();
    server = null;
    await expect(
      sendSmtp(
        {
          server: { host: 'localhost', port, security: 'tls' },
          username: USER,
          password: PASSWORD,
        },
        envelope,
        MESSAGE,
        { tls: { ca: [certificate.cert] }, extraPorts: [port], connectionTimeout: 2_000 },
      ),
    ).rejects.toMatchObject({ notSent: true, code: 'network' });
  });
});
