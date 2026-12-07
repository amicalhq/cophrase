// SPDX-License-Identifier: AGPL-3.0-only

// Tests only: a scripted SMTP submission server on 127.0.0.1 with a throwaway self-signed
// certificate (generated with openssl under $TMPDIR, removed on close). It speaks just enough
// SMTP for the client: EHLO, STARTTLS, AUTH PLAIN/LOGIN, MAIL, RCPT, DATA, RSET, QUIT, and lets a
// test script the replies (4xx/5xx at any stage, SIZE, no STARTTLS, a connection dropped after
// DATA, a server that saves the Sent copy itself).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TLSSocket, createSecureContext, type SecureContext } from 'node:tls';
import SMTPConnection from 'nodemailer/lib/smtp-connection';
import type { SmtpConnectionFactory } from '../smtp.ts';

/** A connection factory that sends every SMTP connection to `port` (a scripted server). */
export function connectionsTo(
  port: () => number,
  extra: Partial<SMTPConnection.Options> = {},
): SmtpConnectionFactory {
  return (options) => new SMTPConnection({ ...options, ...extra, port: port() });
}

export interface TestCertificate {
  cert: string;
  key: string;
}

/** A self-signed certificate for `localhost` (SAN DNS:localhost only, no IP). */
export function createTestCertificate(): TestCertificate {
  const dir = mkdtempSync(join(tmpdir(), 'cophrase-smtp-cert-'));
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        join(dir, 'key.pem'),
        '-out',
        join(dir, 'cert.pem'),
        '-days',
        '2',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=DNS:localhost',
      ],
      { stdio: 'ignore' },
    );
    return {
      cert: readFileSync(join(dir, 'cert.pem'), 'utf8'),
      key: readFileSync(join(dir, 'key.pem'), 'utf8'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface AcceptedMessage {
  from: string;
  to: string[];
  data: string;
}

export interface SmtpScript {
  /** `tls`: TLS from the first byte (port 465 style); `starttls`: plain, upgraded on request. */
  mode: 'tls' | 'starttls';
  /** Advertise STARTTLS (starttls mode). Default true. */
  offerStartTls?: boolean;
  /** Advertise AUTH before TLS too (a careless server). Default false. */
  authBeforeTls?: boolean;
  /** Advertised SIZE, if any. */
  size?: number;
  /** Accepted login. */
  username: string;
  password: string;
  /** Reply to MAIL FROM (default `250 OK`). */
  mailReply?: (from: string) => string;
  /** Reply to RCPT TO (default `250 OK`). */
  rcptReply?: (to: string) => string;
  /** Reply to the DATA command (default `354`). */
  dataReply?: () => string;
  /** Reply after the message (default `250 OK queued`); the string `drop` closes without one. */
  finalReply?: (message: AcceptedMessage) => string;
  /** Close the connection once this many message bytes arrived, before the terminating dot. */
  dropAfterDataBytes?: number;
  /** Called when the server accepts a message (e.g. to store a Sent copy itself). */
  onAccepted?: (message: AcceptedMessage) => void | Promise<void>;
}

export interface ScriptedSmtpServer {
  port: number;
  certificate: TestCertificate;
  /** Commands received, verbs only (`EHLO`, `STARTTLS`, `AUTH`, ...), in order, per session. */
  sessions: Array<{ commands: string[]; authOverTls: boolean[] }>;
  /** Messages the server took (final 2xx reply sent). */
  accepted: AcceptedMessage[];
  /** Transactions whose DATA never ended (the client closed before the terminating dot). */
  abandoned: number;
  script: SmtpScript;
  close(): Promise<void>;
}

export async function startScriptedSmtpServer(
  script: SmtpScript,
  certificate: TestCertificate = createTestCertificate(),
): Promise<ScriptedSmtpServer> {
  const context: SecureContext = createSecureContext({
    cert: certificate.cert,
    key: certificate.key,
  });
  const sockets = new Set<Socket>();
  const state: ScriptedSmtpServer = {
    port: 0,
    certificate,
    sessions: [],
    accepted: [],
    abandoned: 0,
    script,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };

  const server: Server = createServer((raw) => {
    sockets.add(raw);
    raw.on('close', () => sockets.delete(raw));
    raw.on('error', () => undefined);
    const session = { commands: [] as string[], authOverTls: [] as boolean[] };
    state.sessions.push(session);
    let socket: Socket = raw;
    let secure = false;
    let buffer = '';
    let inData = false;
    let data = '';
    let envelope: { from: string; to: string[] } | null = null;
    let pendingAuth: 'plain' | 'login-user' | 'login-pass' | null = null;
    let loginUser = '';

    const write = (line: string) => {
      if (!socket.destroyed) socket.write(`${line}\r\n`);
    };
    const authOk = (user: string, pass: string) => {
      const ok = user === state.script.username && pass === state.script.password;
      write(ok ? '235 2.7.0 Authentication successful' : '535 5.7.8 Authentication failed');
    };

    const ehlo = () => {
      const lines = ['250-scripted.test'];
      if (state.script.mode === 'starttls' && !secure && state.script.offerStartTls !== false)
        lines.push('250-STARTTLS');
      if (secure || state.script.authBeforeTls) lines.push('250-AUTH PLAIN LOGIN');
      if (state.script.size !== undefined) lines.push(`250-SIZE ${state.script.size}`);
      lines.push('250 8BITMIME');
      for (const line of lines) write(line);
    };

    const onLine = (line: string): void => {
      if (pendingAuth) {
        const decoded = Buffer.from(line, 'base64').toString('utf8');
        if (pendingAuth === 'plain') {
          pendingAuth = null;
          const [, user = '', pass = ''] = decoded.split('\0');
          authOk(user, pass);
        } else if (pendingAuth === 'login-user') {
          loginUser = decoded;
          pendingAuth = 'login-pass';
          write('334 UGFzc3dvcmQ6');
        } else {
          pendingAuth = null;
          authOk(loginUser, decoded);
        }
        return;
      }
      const [verbRaw = '', ...rest] = line.split(' ');
      const verb = verbRaw.toUpperCase();
      session.commands.push(verb);
      const arg = rest.join(' ');
      switch (verb) {
        case 'EHLO':
        case 'HELO':
          ehlo();
          return;
        case 'STARTTLS': {
          if (state.script.mode !== 'starttls' || secure || state.script.offerStartTls === false) {
            write('502 5.5.1 Not available');
            return;
          }
          write('220 2.0.0 Ready to start TLS');
          const upgraded = new TLSSocket(raw, { isServer: true, secureContext: context });
          upgraded.on('error', () => undefined);
          upgraded.once('secure', () => {
            secure = true;
          });
          socket = upgraded;
          buffer = '';
          upgraded.on('data', onData);
          raw.removeListener('data', onData);
          return;
        }
        case 'AUTH': {
          session.authOverTls.push(secure);
          const [mechanism = '', initial] = arg.split(' ');
          if (mechanism.toUpperCase() === 'PLAIN') {
            if (initial) {
              const [, user = '', pass = ''] = Buffer.from(initial, 'base64')
                .toString('utf8')
                .split('\0');
              authOk(user, pass);
            } else {
              pendingAuth = 'plain';
              write('334 ');
            }
          } else if (mechanism.toUpperCase() === 'LOGIN') {
            pendingAuth = 'login-user';
            write('334 VXNlcm5hbWU6');
          } else write('504 5.5.4 Unrecognized authentication type');
          return;
        }
        case 'MAIL': {
          const from = /<([^>]*)>/.exec(arg)?.[1] ?? '';
          const reply = state.script.mailReply?.(from) ?? '250 2.1.0 OK';
          if (reply.startsWith('2')) envelope = { from, to: [] };
          write(reply);
          return;
        }
        case 'RCPT': {
          const to = /<([^>]*)>/.exec(arg)?.[1] ?? '';
          const reply = state.script.rcptReply?.(to) ?? '250 2.1.5 OK';
          if (reply.startsWith('2')) envelope?.to.push(to);
          write(reply);
          return;
        }
        case 'DATA': {
          if (!envelope || envelope.to.length === 0) {
            write('554 5.5.1 No valid recipients');
            return;
          }
          const reply = state.script.dataReply?.() ?? '354 End data with <CR><LF>.<CR><LF>';
          if (reply.startsWith('3')) {
            inData = true;
            data = '';
          }
          write(reply);
          return;
        }
        case 'RSET':
          envelope = null;
          write('250 2.0.0 OK');
          return;
        case 'NOOP':
          write('250 2.0.0 OK');
          return;
        case 'QUIT':
          write('221 2.0.0 Bye');
          socket.end();
          return;
        default:
          write('500 5.5.2 Unknown command');
      }
    };

    const finishData = async () => {
      inData = false;
      const message: AcceptedMessage = {
        from: envelope?.from ?? '',
        to: envelope?.to ?? [],
        data: data.replace(/\r\n\.\./g, '\r\n.'),
      };
      envelope = null;
      const reply = state.script.finalReply?.(message) ?? '250 2.0.0 OK queued';
      if (reply === 'drop') {
        // The message was taken, the reply is lost: the client cannot know.
        state.accepted.push(message);
        await state.script.onAccepted?.(message);
        socket.destroy();
        return;
      }
      if (reply.startsWith('2')) {
        state.accepted.push(message);
        await state.script.onAccepted?.(message);
      }
      write(reply);
    };

    let queue = Promise.resolve();
    function onData(chunk: Buffer) {
      buffer += chunk.toString('latin1');
      queue = queue.then(async () => {
        for (;;) {
          if (inData) {
            // The terminator may span chunks: look in everything received since DATA.
            const combined = data + buffer;
            if (combined.startsWith('.\r\n')) {
              data = '';
              buffer = combined.slice(3);
              await finishData();
              continue;
            }
            const end = combined.indexOf('\r\n.\r\n');
            const dropAt = state.script.dropAfterDataBytes;
            if (end === -1 && dropAt !== undefined && combined.length >= dropAt) {
              // Mid-message: no terminating dot arrived, so nothing is taken.
              socket.destroy();
              return;
            }
            if (end === -1) {
              data = combined;
              buffer = '';
              return;
            }
            data = combined.slice(0, end + 2);
            buffer = combined.slice(end + 5);
            await finishData();
            continue;
          }
          const newline = buffer.indexOf('\r\n');
          if (newline === -1) return;
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 2);
          onLine(line);
        }
      });
    }
    raw.on('close', () => {
      if (inData) state.abandoned += 1;
    });

    if (script.mode === 'tls') {
      const tlsSocket = new TLSSocket(raw, { isServer: true, secureContext: context });
      tlsSocket.on('error', () => undefined);
      socket = tlsSocket;
      secure = true;
      tlsSocket.on('data', onData);
      write('220 scripted.test ESMTP');
    } else {
      raw.on('data', onData);
      write('220 scripted.test ESMTP');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  state.port = typeof address === 'object' && address ? address.port : 0;
  return state;
}
