// SPDX-License-Identifier: AGPL-3.0-only

// One ImapFlow client per adapter: connects lazily, reconnects after a drop, and maps ImapFlow
// failures onto ProviderError codes. No message content or credentials are logged.
import { ImapFlow } from 'imapflow';
import type { ConnectionOptions } from 'node:tls';
import type { ImapFlowOptions, MailboxObject } from 'imapflow';
import { ProviderError } from '../adapter.ts';
import type { CredentialSource } from '../adapter.ts';
import { isCertificateError } from './certificate.ts';
import { resolveImapHost } from './host-policy.ts';
import type { HostResolver, ImapHostPolicy } from './host-policy.ts';

/** IMAP extensions the adapter adapts to, detected after login. */
export interface ImapServerFeatures {
  /** RFC 7162 CONDSTORE (or implied by QRESYNC): FETCH CHANGEDSINCE for flag changes. */
  condstore: boolean;
  /** RFC 7162 QRESYNC enabled: FETCH ... VANISHED reports expunges. */
  qresync: boolean;
  /** RFC 6154 SPECIAL-USE; otherwise system folders come from name heuristics. */
  specialUse: boolean;
  /** RFC 6851 MOVE (writes). */
  move: boolean;
  /** RFC 4315 UIDPLUS (writes). */
  uidplus: boolean;
  /**
   * Gmail's IMAP extensions (X-GM-EXT-1). Labels appear as folders and `[Gmail]/All Mail` holds
   * every message; copies share Message-ID and content, so they collapse into one message with
   * several placements. The dedicated Gmail adapter is the preferred path for these accounts.
   */
  gmail: boolean;
}

export type ImapClientFactory = (options: ImapFlowOptions) => ImapFlow;

export interface ImapConnectionOptions {
  /** Extra TLS options (tests use `rejectUnauthorized: false` against Greenmail). */
  tls?: ConnectionOptions;
  /** Socket and greeting timeout in milliseconds. */
  connectionTimeout?: number;
  /** Injected for tests (scripted fakes); defaults to `new ImapFlow(options)`. */
  createClient?: ImapClientFactory;
  /**
   * Which hosts and ports may be reached. Without one everything is allowed (the desktop
   * app); a server that must not reach internal addresses passes `allowPrivate: false`.
   */
  hostPolicy?: ImapHostPolicy;
  /** DNS lookup for the host policy; injected for tests. */
  resolveHost?: HostResolver;
  /**
   * Tests only: extensions to treat as absent although the server advertises them, so the
   * fallback paths (no MOVE, no UIDPLUS, no CONDSTORE) run against a real server. Masking only
   * ever removes capabilities, so a masked view never claims more than the server has.
   */
  maskCapabilities?: ReadonlyArray<MaskableCapability>;
}

/**
 * The folder itself is missing (SELECT/EXAMINE refused and LIST does not show it), as opposed to
 * a `not_found` from a command inside the folder.
 */
export class ImapFolderMissingError extends ProviderError {
  constructor(operation: string) {
    super('not_found', `IMAP ${operation}: folder not found`);
    this.name = 'ImapFolderMissingError';
  }
}

export function isFolderMissing(error: unknown): error is ImapFolderMissingError {
  return error instanceof ImapFolderMissingError;
}

export type MaskableCapability = 'MOVE' | 'UIDPLUS' | 'CONDSTORE' | 'QRESYNC';

export interface ImapServer {
  host: string;
  port: number;
  security: 'tls' | 'starttls';
}

const CONNECTION_ERRORS = new Set([
  'NoConnection',
  'EConnectionClosed',
  'ClosedAfterConnectText',
  'ClosedAfterConnectTLS',
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ETIMEDOUT',
  'ETIMEOUT',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'CONNECT_TIMEOUT',
  'GREETING_TIMEOUT',
]);

interface ErrorShape {
  code?: unknown;
  authenticationFailed?: unknown;
  serverResponseCode?: unknown;
  responseText?: unknown;
  responseStatus?: unknown;
  tlsFailed?: unknown;
}

export function isConnectionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code } = error as ErrorShape;
  return typeof code === 'string' && CONNECTION_ERRORS.has(code);
}

/** Maps any ImapFlow/socket failure onto a ProviderError without leaking server text. */
export function toProviderError(error: unknown, operation: string): ProviderError {
  if (error instanceof ProviderError) return error;
  const shape = (error && typeof error === 'object' ? error : {}) as ErrorShape;
  if (isCertificateError(error))
    return new ProviderError(
      'provider',
      `IMAP server certificate is not valid for this host during ${operation}`,
    );
  if (shape.tlsFailed === true)
    return new ProviderError(
      'provider',
      `IMAP server did not provide a secure connection during ${operation}`,
    );
  if (shape.authenticationFailed === true)
    return new ProviderError('auth_expired', `IMAP authentication failed during ${operation}`);
  if (isConnectionError(error))
    return new ProviderError('network', `IMAP connection failed during ${operation}`);
  const responseCode =
    typeof shape.serverResponseCode === 'string' ? shape.serverResponseCode.toUpperCase() : '';
  const text = typeof shape.responseText === 'string' ? shape.responseText.toLowerCase() : '';
  if (
    responseCode === 'NONEXISTENT' ||
    /no such|does not exist|doesn't exist|not exist|unknown mailbox|mailbox not found/.test(text)
  )
    return new ProviderError('not_found', `IMAP ${operation}: mailbox or message not found`);
  if (responseCode === 'LIMIT' || responseCode === 'INUSE')
    return new ProviderError('rate_limited', `IMAP ${operation}: server busy`, 30_000);
  return new ProviderError('provider', `IMAP ${operation} failed`);
}

type ImapAuth = { user: string; pass: string } | { user: string; accessToken: string };

/** The server a credential source names; OAuth sources must name one to use IMAP. */
function serverFor(credentials: CredentialSource): ImapServer {
  if (credentials.kind === 'password') return credentials.imap;
  if (!credentials.username || !credentials.imap)
    throw new ProviderError('provider', 'IMAP over OAuth needs a username and server');
  return credentials.imap;
}

/** The login: a password, or an OAuth access token (ImapFlow then uses XOAUTH2/OAUTHBEARER). */
async function authFor(credentials: CredentialSource): Promise<ImapAuth> {
  if (credentials.kind === 'password')
    return { user: credentials.username, pass: await credentials.getPassword() };
  return { user: credentials.username ?? '', accessToken: await credentials.getAccessToken() };
}

export class ImapConnection {
  readonly #credentials: CredentialSource;
  readonly #options: ImapConnectionOptions;
  #client: ImapFlow | null = null;
  #connecting: Promise<ImapFlow> | null = null;
  #features: ImapServerFeatures | null = null;
  #closed = false;

  constructor(credentials: CredentialSource, options: ImapConnectionOptions = {}) {
    this.#credentials = credentials;
    this.#options = options;
  }

  get features(): ImapServerFeatures | null {
    return this.#features;
  }

  async #open(): Promise<ImapFlow> {
    const server = serverFor(this.#credentials);
    // The host policy runs before any secret is fetched for the connection.
    const { connectHost, servername } = await resolveImapHost(
      server.host,
      server.port,
      this.#options.hostPolicy,
      this.#options.resolveHost,
    );
    const auth = await authFor(this.#credentials);
    const starttls = server.security === 'starttls';
    const options: ImapFlowOptions = {
      host: connectHost,
      port: server.port,
      // Pinned to a resolved address: the certificate is still checked against the hostname.
      ...(servername ? { servername } : {}),
      secure: !starttls,
      // Required upgrade: ImapFlow refuses to authenticate when STARTTLS is missing or stripped.
      ...(starttls ? { doSTARTTLS: true } : {}),
      auth,
      logger: false,
      qresync: true,
      disableAutoIdle: true,
      connectionTimeout: this.#options.connectionTimeout ?? 30_000,
      greetingTimeout: this.#options.connectionTimeout ?? 30_000,
      ...(this.#options.tls ? { tls: this.#options.tls } : {}),
    };
    const client = (this.#options.createClient ?? ((o) => new ImapFlow(o)))(options);
    const drop = () => {
      if (this.#client === client) this.#client = null;
    };
    client.on('error', drop);
    client.on('close', drop);
    try {
      await client.connect();
    } catch (error) {
      client.close();
      throw toProviderError(error, 'connect');
    }
    // Backstop: never keep a session that is not encrypted.
    if (!client.secureConnection) {
      client.close();
      throw new ProviderError('provider', 'IMAP server did not upgrade the connection to TLS');
    }
    const masked = new Set<string>(this.#options.maskCapabilities ?? []);
    const has = (name: string) => client.capabilities.has(name) && !masked.has(name);
    const condstore = has('CONDSTORE') || has('QRESYNC');
    this.#features = {
      condstore,
      qresync: condstore && client.enabled.has('QRESYNC') && !masked.has('QRESYNC'),
      specialUse: has('SPECIAL-USE'),
      move: has('MOVE'),
      uidplus: has('UIDPLUS'),
      gmail: has('X-GM-EXT-1'),
    };
    this.#client = client;
    return client;
  }

  async client(): Promise<ImapFlow> {
    if (this.#closed) throw new ProviderError('provider', 'IMAP adapter is closed');
    if (this.#client?.usable) return this.#client;
    this.#client = null;
    this.#connecting ??= this.#open().finally(() => {
      this.#connecting = null;
    });
    return this.#connecting;
  }

  async detectFeatures(): Promise<ImapServerFeatures> {
    await this.client();
    return this.#features!;
  }

  /** Runs `fn` with a connected client, reconnecting once if the connection dropped. */
  async run<T>(operation: string, fn: (client: ImapFlow) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      const client = await this.client();
      try {
        return await fn(client);
      } catch (error) {
        const dropped = isConnectionError(error) || !client.usable;
        if (dropped && attempt === 0 && !this.#closed && !(error instanceof ProviderError)) {
          if (this.#client === client) this.#client = null;
          client.close();
          continue;
        }
        throw toProviderError(error, operation);
      }
    }
  }

  /** Runs `fn` with `folder` selected read-only (EXAMINE), or read-write (SELECT) for writes. */
  async withFolder<T>(
    operation: string,
    folder: string,
    fn: (client: ImapFlow, mailbox: MailboxObject) => Promise<T>,
    access: 'read' | 'write' = 'read',
  ): Promise<T> {
    return this.run(operation, async (client) => {
      let lock: Awaited<ReturnType<ImapFlow['getMailboxLock']>>;
      try {
        lock = await client.getMailboxLock(folder, { readOnly: access === 'read' });
      } catch (error) {
        // ImapFlow marks a SELECT refused for a mailbox LIST does not show.
        if (
          error &&
          typeof error === 'object' &&
          (error as { mailboxMissing?: unknown }).mailboxMissing === true
        )
          throw new ImapFolderMissingError(operation);
        throw error;
      }
      try {
        const mailbox = client.mailbox;
        if (!mailbox) throw new ProviderError('not_found', `IMAP ${operation}: folder not open`);
        // A server may grant only EXAMINE on a folder (shared or ACL-limited): no writes there.
        if (access === 'write' && mailbox.readOnly)
          throw new ProviderError('invalid_request', `IMAP ${operation}: folder is read-only`);
        return await fn(client, mailbox);
      } finally {
        lock.release();
      }
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    const client = this.#client ?? (await this.#connecting?.catch(() => null)) ?? null;
    this.#client = null;
    if (!client) return;
    try {
      await client.logout();
    } catch {
      client.close();
    }
  }
}
