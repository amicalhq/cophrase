// SPDX-License-Identifier: AGPL-3.0-only

// SMTP submission for IMAP mailboxes, on Nodemailer's SMTPConnection (one connection per send or
// check; nothing is pooled).
//
// Rules, each relied on below:
// - The host goes through the IMAP host policy (resolve, check, pin; `allowPrivate: false` where
//   internal addresses are refused). Ports: 465 (implicit TLS) or 587 (STARTTLS, required); 25 is
//   never used.
// - Never cleartext authentication: 465 starts in TLS; 587 sets `requireTLS`, so a missing or
//   stripped STARTTLS fails the connection; and before any AUTH the connection must report
//   itself secure (a backstop that does not trust the options alone).
// - The certificate is checked against the configured hostname even when the connection is
//   pinned to a resolved address (SNI and verification use `servername`).
// - Replies: 4xx is transient and 5xx permanent. A permanent refusal throws `SendRefusedError`:
//   the sender (MAIL FROM) → `identity_refused`; any recipient (RCPT TO) → `invalid_recipient`;
//   size (552, 5.3.4, or larger than the server's SIZE) → `too_large`; 5.4.5 → `sending_limit`;
//   anything else after DATA → `send_not_allowed`.
// - A refused recipient stops the message before any byte of it is sent, even when other
//   recipients were accepted: the connection is closed without ending DATA, so the server
//   discards it and nobody gets a partial send the user would then repeat.
// - `SmtpNotSentError` marks failures that prove nothing was delivered (no connection, TLS or
//   greeting failure, any 4xx reply, a connection lost mid-message before the terminating dot,
//   which makes the server discard the transaction). A connection lost once the message ended
//   is ambiguous: a plain `ProviderError('network')`, so the caller recovers through the Sent
//   search. A certificate not valid for the host is a permanent `send_not_allowed` (retrying
//   cannot fix it) and `certificate_invalid` for login checks.
// - No server text, credentials, addresses or message content in errors or logs (Nodemailer's
//   logger stays off); messages name the stage and the reply code only.
import { Readable } from 'node:stream';
import type { ConnectionOptions } from 'node:tls';
import SMTPConnection from 'nodemailer/lib/smtp-connection';
import { ProviderError, SendRefusedError, SmtpLoginRejectedError } from '../adapter.ts';
import { isCertificateError } from './certificate.ts';
import { HostRefusedError, resolveSmtpHost } from './host-policy.ts';
import type { HostResolver, ImapHostPolicy } from './host-policy.ts';

export interface SmtpServer {
  host: string;
  port: number;
  security: 'tls' | 'starttls';
}

/** A complete SMTP login: the server and the credentials to submit with. */
export interface SmtpLogin {
  server: SmtpServer;
  username: string;
  password: string;
}

export type SmtpConnectionFactory = (options: SMTPConnection.Options) => SMTPConnection;

export interface SmtpTransportOptions {
  /** The IMAP host policy (the same object), `allowPrivate: false` to refuse internal addresses. */
  hostPolicy?: ImapHostPolicy;
  resolveHost?: HostResolver;
  /** Extra TLS options (tests use `rejectUnauthorized: false` against local servers). */
  tls?: ConnectionOptions;
  /** Connection and greeting timeout in milliseconds (default 30 s). */
  connectionTimeout?: number;
  /** Tests only: ports allowed besides 465 and 587, for a local server. Port 25 stays refused. */
  extraPorts?: readonly number[];
  /** Tests only: builds the connection (to observe it); defaults to `new SMTPConnection()`. */
  createConnection?: SmtpConnectionFactory;
}

/** What a login check found (`mail.mailbox.set_smtp` results). */
export type SmtpCheckStatus =
  | 'ok'
  | 'auth_failed'
  | 'tls_required'
  /** TLS was offered but the certificate is not valid for the host (expired, untrusted, name). */
  | 'certificate_invalid'
  | 'unreachable'
  | 'host_refused';

/** Largest total attachment size a send may carry: SIZE ÷ 1.37 (base64 and headers), ≤ 25 MB. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export function attachmentLimitFromSize(maxMessageBytes: number | null): number {
  if (!maxMessageBytes || maxMessageBytes <= 0) return MAX_ATTACHMENT_BYTES;
  return Math.min(MAX_ATTACHMENT_BYTES, Math.floor((maxMessageBytes * 100) / 137));
}

/**
 * A failure that proves the server did not take the message (connection, TLS, any 4xx reply):
 * sending it again cannot duplicate it.
 */
export class SmtpNotSentError extends ProviderError {
  readonly notSent = true as const;

  constructor(
    code: 'network' | 'rate_limited',
    message: string,
    retryAfterMs: number | null = null,
  ) {
    super(code, message, retryAfterMs);
    this.name = 'SmtpNotSentError';
  }
}

export function isNotSent(error: unknown): error is SmtpNotSentError {
  return error instanceof SmtpNotSentError;
}

/** A session that could not be opened or logged in, classified for `set_smtp`. */
class SmtpSessionError extends Error {
  readonly status: Exclude<SmtpCheckStatus, 'ok'>;

  constructor(status: Exclude<SmtpCheckStatus, 'ok'>, message: string) {
    super(message);
    this.name = 'SmtpSessionError';
    this.status = status;
  }
}

interface SmtpErrorShape {
  code?: unknown;
  command?: unknown;
  responseCode?: unknown;
  response?: unknown;
  rejectedErrors?: unknown;
}

const DEFERRED_RETRY_MS = 60_000;
/** Message bytes handed to the data stream at a time (see sendSmtp). */
const BODY_SLICE_BYTES = 64 * 1024;
/** The EHLO name: an address literal, so the machine's host name never leaves it. */
const EHLO_NAME = '[127.0.0.1]';

function shape(error: unknown): SmtpErrorShape {
  return error && typeof error === 'object' ? error : {};
}

function replyCode(error: SmtpErrorShape): number | null {
  return typeof error.responseCode === 'number' ? error.responseCode : null;
}

/** The enhanced status code (RFC 3463) of a reply, e.g. `5.1.1`, or null. */
function enhancedCode(error: SmtpErrorShape): string | null {
  const response = typeof error.response === 'string' ? error.response : '';
  return /^\d{3}[ -]([245]\.\d{1,3}\.\d{1,3})\b/.exec(response)?.[1] ?? null;
}

function classifySessionError(error: unknown): SmtpSessionError {
  if (error instanceof SmtpSessionError) return error;
  if (error instanceof HostRefusedError) return new SmtpSessionError('host_refused', error.message);
  if (isCertificateError(error))
    return new SmtpSessionError(
      'certificate_invalid',
      'SMTP server certificate is not valid for this host',
    );
  const { code } = shape(error);
  if (code === 'ETLS')
    return new SmtpSessionError('tls_required', 'SMTP server did not provide a secure connection');
  if (code === 'EAUTH' || code === 'ENOAUTH')
    return new SmtpSessionError('auth_failed', 'SMTP server rejected the login');
  return new SmtpSessionError('unreachable', 'Could not connect to the SMTP server');
}

interface Session {
  connection: SMTPConnection;
  /** The server's SIZE limit, when it advertised one. */
  maxMessageBytes: number | null;
}

/**
 * Runs one connection step. Some failures (a refused connection, a TLS failure) arrive only as
 * an 'error' or 'end' event, never through the step's callback: they end the step too.
 */
function step<T = void>(
  connection: SMTPConnection,
  run: (done: (error: Error | null, value?: T) => void) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (error: Error | null, value?: T) => {
      if (settled) return;
      settled = true;
      connection.removeListener('error', onError);
      connection.removeListener('end', onEnd);
      if (error) reject(error);
      else resolve(value as T);
    };
    const onError = (error: Error) => finish(error);
    const onEnd = () =>
      finish(Object.assign(new Error('SMTP connection closed'), { code: 'ECONNECTION' }));
    connection.on('error', onError);
    connection.once('end', onEnd);
    run(finish);
  });
}

/** Connects (TLS required), then logs in. Throws `SmtpSessionError`. */
async function openSession(login: SmtpLogin, options: SmtpTransportOptions): Promise<Session> {
  const { server } = login;
  const implicitTls = server.security === 'tls';
  if ((server.port === 465 && !implicitTls) || (server.port === 587 && implicitTls))
    throw new SmtpSessionError('host_refused', 'SMTP port and security do not match');
  let target: { connectHost: string; servername: string | undefined };
  try {
    target = await resolveSmtpHost(
      server.host,
      server.port,
      options.hostPolicy,
      options.resolveHost,
      options.extraPorts,
    );
  } catch (error) {
    throw classifySessionError(error);
  }
  const timeout = options.connectionTimeout ?? 30_000;
  const connectionOptions: SMTPConnection.Options = {
    host: target.connectHost,
    port: server.port,
    // Pinned to a resolved address: the certificate is still checked against the hostname.
    ...(target.servername ? { servername: target.servername } : {}),
    secure: implicitTls,
    requireTLS: !implicitTls,
    ignoreTLS: false,
    opportunisticTLS: false,
    name: EHLO_NAME,
    logger: false,
    debug: false,
    transactionLog: false,
    connectionTimeout: timeout,
    greetingTimeout: timeout,
    socketTimeout: 120_000,
    tls: { minVersion: 'TLSv1.2', ...options.tls },
  };
  const connection = (options.createConnection ?? ((o) => new SMTPConnection(o)))(
    connectionOptions,
  );
  // Outside a step an unhandled 'error' event would crash the process.
  connection.on('error', () => undefined);
  try {
    await step(connection, (done) => connection.connect((error) => done(error ?? null)));
    // Backstop: never authenticate on a connection that is not encrypted.
    if (!connection.secure)
      throw new SmtpSessionError('tls_required', 'SMTP server did not provide a secure connection');
    const size = (connection as unknown as { _maxAllowedSize?: unknown })._maxAllowedSize;
    await step(connection, (done) =>
      connection.login({ user: login.username, pass: login.password }, (error) =>
        done(error ?? null),
      ),
    );
    return {
      connection,
      maxMessageBytes: typeof size === 'number' && size > 0 ? size : null,
    };
  } catch (error) {
    connection.close();
    throw classifySessionError(error);
  }
}

/** Sends QUIT and waits (up to 5 s) for the server to close; then closes the socket anyway. */
async function quit(connection: SMTPConnection): Promise<void> {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, 2_000);
    function done() {
      clearTimeout(timer);
      connection.removeListener('end', done);
      connection.removeListener('error', done);
      resolve();
    }
    connection.once('end', done);
    connection.once('error', done);
    try {
      connection.quit();
    } catch {
      done();
    }
  });
  connection.close();
}

/**
 * Checks an SMTP login without sending mail: connect, TLS, AUTH, QUIT. Also reports the
 * server's SIZE limit (for `maxAttachmentBytes`).
 */
export async function verifySmtp(
  login: SmtpLogin,
  options: SmtpTransportOptions = {},
): Promise<{ status: SmtpCheckStatus; maxMessageBytes: number | null }> {
  try {
    const session = await openSession(login, options);
    await quit(session.connection);
    return { status: 'ok', maxMessageBytes: session.maxMessageBytes };
  } catch (error) {
    return { status: classifySessionError(error).status, maxMessageBytes: null };
  }
}

export interface SmtpEnvelope {
  from: string;
  /** Every recipient, Bcc included (`envelopeOf`). */
  to: string[];
}

export interface SmtpSendResult {
  /** The Message-ID the server says it gave the message instead of ours, when it names one. */
  serverMessageId: string | null;
  maxMessageBytes: number | null;
}

/** A 5xx reply mapped onto the refusal the draft keeps. */
function permanentRefusal(error: SmtpErrorShape, code: number): SendRefusedError {
  const enhanced = enhancedCode(error);
  const stage = typeof error.command === 'string' ? error.command : '';
  const tag = `${code}${enhanced ? ` ${enhanced}` : ''}`;
  if (enhanced === '5.3.4' || (code === 552 && stage !== 'RCPT TO'))
    return new SendRefusedError('too_large', `SMTP server refused the message size (${tag})`);
  if (enhanced === '5.4.5')
    return new SendRefusedError('sending_limit', `SMTP server sending limit reached (${tag})`);
  if (stage === 'MAIL FROM')
    return new SendRefusedError('identity_refused', `SMTP server refused the sender (${tag})`);
  if (stage === 'RCPT TO')
    return new SendRefusedError('invalid_recipient', `SMTP server refused a recipient (${tag})`);
  return new SendRefusedError('send_not_allowed', `SMTP server refused the message (${tag})`);
}

/** Refused recipients: any 5xx is permanent (the user edits them); only 4xx is a deferral. */
function recipientRefusal(errors: unknown): SendRefusedError | SmtpNotSentError {
  const list = (Array.isArray(errors) ? errors : []).map(shape);
  const permanent = list.find((e) => (replyCode(e) ?? 500) >= 500);
  if (permanent) {
    const refusal = permanentRefusal(
      { ...permanent, command: 'RCPT TO' },
      replyCode(permanent) ?? 550,
    );
    return refusal.reason === 'sending_limit'
      ? refusal
      : new SendRefusedError(
          'invalid_recipient',
          `SMTP server refused ${list.length} recipient${list.length === 1 ? '' : 's'}`,
        );
  }
  return new SmtpNotSentError(
    'rate_limited',
    'SMTP server deferred a recipient',
    DEFERRED_RETRY_MS,
  );
}

/**
 * How far the message bytes got when the connection failed: `none` (DATA never started),
 * `partial` (bytes started but the stream had not ended: no terminating dot was written, so the
 * server discards the transaction), or `ended` (the dot may have reached the server).
 */
type DataProgress = 'none' | 'partial' | 'ended';

function classifySendError(error: unknown, data: DataProgress): ProviderError {
  if (error instanceof ProviderError) return error;
  const e = shape(error);
  const code = replyCode(e);
  if (code !== null) {
    if (e.command === 'RCPT TO' && Array.isArray(e.rejectedErrors))
      return recipientRefusal(e.rejectedErrors);
    // Any 4xx (and 503, a session out of step) means the server did not take the message.
    if (code < 500 || code === 503)
      return new SmtpNotSentError(
        'rate_limited',
        `SMTP server deferred the message (${code})`,
        DEFERRED_RETRY_MS,
      );
    return permanentRefusal(e, code);
  }
  // Nodemailer's own size check against the advertised SIZE (no reply involved).
  if (e.code === 'EMESSAGE' && e.command === 'MAIL FROM')
    return new SendRefusedError('too_large', 'Message is larger than the SMTP server accepts');
  if (isCertificateError(error))
    return new SendRefusedError(
      'send_not_allowed',
      'SMTP server certificate is not valid for this host',
    );
  if (data === 'ended')
    return new ProviderError('network', 'SMTP connection lost after the message; outcome unknown');
  if (data === 'partial')
    return new SmtpNotSentError(
      'network',
      'SMTP connection lost mid-message; nothing was accepted',
    );
  return new SmtpNotSentError('network', 'SMTP connection failed before the message was sent');
}

/**
 * Submits `data` (the message without its Bcc header) to `envelope`. Resolves once the server
 * accepted it; throws `SendRefusedError` (permanent), `SmtpNotSentError` (nothing delivered,
 * retry) or `ProviderError('network')` (outcome unknown).
 */
export async function sendSmtp(
  login: SmtpLogin,
  envelope: SmtpEnvelope,
  data: Buffer,
  options: SmtpTransportOptions = {},
): Promise<SmtpSendResult> {
  if (envelope.to.length === 0) throw new SendRefusedError('invalid_recipient', 'No recipients');
  let session: Session;
  try {
    session = await openSession(login, options);
  } catch (error) {
    const failure = classifySessionError(error);
    switch (failure.status) {
      case 'auth_failed':
        throw new SmtpLoginRejectedError('SMTP server rejected the login');
      case 'host_refused':
        throw new SendRefusedError(
          'send_not_allowed',
          'SMTP server address or port is not allowed',
        );
      case 'certificate_invalid':
        // Retrying cannot fix a certificate: the draft fails with a fix to make (settings).
        throw new SendRefusedError('send_not_allowed', failure.message);
      default:
        throw new SmtpNotSentError('network', failure.message);
    }
  }
  const { connection, maxMessageBytes } = session;
  if (maxMessageBytes !== null && data.length > maxMessageBytes) {
    await quit(connection);
    throw new SendRefusedError('too_large', 'Message is larger than the SMTP server accepts');
  }

  const progress: { data: DataProgress; stopped: ProviderError | null } = {
    data: 'none',
    stopped: null,
  };
  // Read by Nodemailer only after DATA was accepted, i.e. after every RCPT TO reply: a refused
  // recipient stops the message here, before its first byte (the connection is then closed
  // without the terminating dot, so the server discards the transaction).
  function* body(): Iterable<Buffer> {
    const state = (
      connection as unknown as { _envelope?: { rejected?: unknown; rejectedErrors?: unknown } }
    )._envelope;
    if (!state || !Array.isArray(state.rejected)) {
      // Cannot tell whether a recipient was refused: send nothing rather than risk a partial send.
      progress.stopped = new SmtpNotSentError(
        'network',
        'SMTP client state unavailable; nothing was sent',
      );
      throw progress.stopped;
    }
    if (state.rejected.length > 0) {
      progress.stopped = recipientRefusal(state.rejectedErrors);
      throw progress.stopped;
    }
    progress.data = 'partial';
    // Slices through a small byte buffer, so the generator only gets past the last slice once
    // nearly all bytes went through Nodemailer's data stream (backpressure from the socket).
    for (let offset = 0; offset < data.length; offset += BODY_SLICE_BYTES)
      yield data.subarray(offset, offset + BODY_SLICE_BYTES);
    // The stream ends next and the terminating dot follows: from here a lost connection may have
    // delivered the message. (The last slices may still be buffered; that errs towards unknown.)
    progress.data = 'ended';
  }

  try {
    const info = await step<SMTPConnection.SentMessageInfo>(connection, (done) =>
      connection.send(
        { from: envelope.from, to: envelope.to, size: data.length },
        Readable.from(body(), { objectMode: false, highWaterMark: BODY_SLICE_BYTES }),
        (error, result) => done(error ?? null, result),
      ),
    );
    await quit(connection);
    return { serverMessageId: info.serverMessageId ?? null, maxMessageBytes };
  } catch (error) {
    connection.close();
    if (progress.stopped) throw progress.stopped;
    throw classifySendError(error, progress.data);
  }
}
