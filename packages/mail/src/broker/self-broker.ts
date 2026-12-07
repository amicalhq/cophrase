// SPDX-License-Identifier: AGPL-3.0-only

// The `self` credential broker: OAuth grants and IMAP passwords in `public.secrets`, encrypted
// by the host's SecretCipher. Access tokens are cached in memory per mailbox; refresh is
// single-flight per mailbox and a rotated refresh token is written before the new access token
// is handed out. A refused refresh, or a stored credential that cannot be read (unknown key,
// tampered or foreign ciphertext), marks the mailbox `reconnect_required`.
//
// Across processes (several servers on one Postgres), a refresh runs under an advisory lock on
// its credential and re-reads the grant inside it: when another process refreshed meanwhile its
// access token is used and no token request is made, so a rotating provider never sees the
// same refresh token twice. The embedded database has one process; there the in-memory
// single-flight suffices and no transaction is held across the network call.
//
// A re-link stores a new secret and deletes the old one in one transaction, so
// `mailboxes.credential_ref` names the credential's generation. It takes no refresh lock (a
// consent callback must not wait for a token request of the grant it replaces). Instead
// everything here is bound to that ref: cache entries, the secret a refresh writes (the old row
// is gone, so old tokens have nowhere to land) and `markInvalid`, which compares it under the
// mailbox row lock the re-link also takes. A refresh that outlives its credential ends as
// `REPLACED`, whatever the provider answered, and its callers get the current credential.
//
// Nothing here logs or returns a refresh token; only access tokens and IMAP passwords leave,
// in memory, to the sync engine's adapters.
import { embeddedRuntime, writeBatch, type Database, type Executor } from '@cophrase/db';
import { isId, type Id } from '@cophrase/ids';
import { ProviderError } from '@cophrase/mail-providers';
import { and, eq, isNotNull, isNull, ne, not, sql } from 'drizzle-orm';
import type {
  CredentialInvalidReason,
  CredentialProvider,
  MailboxCredentials,
  RevokeOutcome,
} from '../credentials.ts';
import type { OAuthClientResolver } from '../oauth/clients.ts';
import { refreshAccessToken, revokeToken } from '../oauth/token.ts';
import { saveSyncState, setMailboxStatus } from '../repository.ts';
import { mailboxes } from '../schema.ts';
import {
  deleteSecret,
  openSecret,
  replaceSecret,
  seal,
  SECRET_KIND,
  SecretUnreadableError,
  type SecretRef,
  type OAuthGrantSecret,
  type PasswordSecret,
  type SecretCipher,
} from './secrets.ts';

export const SELF_BROKER = 'self';

/** Actor for status changes the broker records. */
export const BROKER_ACTOR = 'system:mail-credentials';

export interface SelfBrokerOptions {
  cipher: SecretCipher;
  clients: OAuthClientResolver;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  /** Refresh this long before the access token expires. Default 60 s. */
  refreshSkewMs?: number;
  /**
   * Serialize refreshes across processes with a Postgres advisory lock. Default: on, except on
   * an embedded database (one process, one connection).
   */
  crossProcessLock?: boolean;
}

/** The credential a refresh started from was replaced; its result means nothing now. */
const REPLACED = Symbol('credential replaced');

type RefreshOutcome =
  | { kind: 'token'; token: CachedToken }
  | { kind: 'failed'; error: 'invalid_grant' | 'invalid_client' | 'temporary' | 'rejected' }
  | { kind: 'unreadable' }
  | { kind: 'gone' };

type MailboxRow = typeof mailboxes.$inferSelect;

interface CachedToken {
  accessToken: string;
  expiresAt: number | null;
  /** The grant's scope, so adapters can report write access (`capabilities.write`). */
  scope?: string | null;
  /** The credential it came from; an entry for another one is not used. */
  credentialRef: string;
}

function revoked(message: string): ProviderError {
  return new ProviderError('auth_revoked', message);
}

export class SelfBroker implements CredentialProvider {
  readonly #options: SelfBrokerOptions;
  readonly #cache = new Map<Id<'mbx'>, CachedToken>();
  readonly #inflight = new Map<Id<'mbx'>, Promise<MailboxCredentials | typeof REPLACED>>();
  #db: Database | undefined;

  constructor(options: SelfBrokerOptions) {
    this.#options = options;
  }

  get cipher(): SecretCipher {
    return this.#options.cipher;
  }

  get clients(): OAuthClientResolver {
    return this.#options.clients;
  }

  get fetch(): typeof globalThis.fetch | undefined {
    return this.#options.fetch;
  }

  /** Binds the broker (and its cipher) to the server's database (the mail module does this at startup). */
  attach(db: Database): void {
    if (this.#db && this.#db !== db) throw new Error('The broker is attached to another database');
    this.#db = db;
    this.#options.cipher.attach?.(db);
  }

  get db(): Database {
    if (!this.#db) throw new Error('The credential broker is not attached to a database');
    return this.#db;
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  /**
   * After re-linking: drops the cached access token, and later refreshes stop joining one of
   * the old grant still in flight.
   */
  forget(mailboxId: Id<'mbx'>): void {
    this.#cache.delete(mailboxId);
    this.#inflight.delete(mailboxId);
  }

  async #mailbox(mailboxId: Id<'mbx'>): Promise<MailboxRow> {
    const [row] = await this.db.select().from(mailboxes).where(eq(mailboxes.id, mailboxId));
    if (!row || row.status === 'removing') throw revoked('Mailbox is not linked');
    if (row.credentialBroker !== SELF_BROKER) throw revoked('Mailbox uses another broker');
    if (row.status === 'reconnect_required') throw revoked('Mailbox needs to be reconnected');
    if (!row.credentialRef) throw revoked('Mailbox has no stored credential');
    return row;
  }

  #fresh(token: CachedToken | undefined): token is CachedToken {
    if (!token) return false;
    if (token.expiresAt === null) return true;
    return token.expiresAt - (this.#options.refreshSkewMs ?? 60_000) > this.#now();
  }

  /** Whether a re-link gave the mailbox another credential since `row` was read. */
  async #replaced(row: MailboxRow): Promise<boolean> {
    const [current] = await this.db
      .select({ credentialRef: mailboxes.credentialRef })
      .from(mailboxes)
      .where(eq(mailboxes.id, row.id));
    return !!current?.credentialRef && current.credentialRef !== row.credentialRef;
  }

  async getCredentials(mailboxId: Id<'mbx'>): Promise<MailboxCredentials> {
    const row = await this.#mailbox(mailboxId);
    try {
      return await this.#current(row);
    } catch (error) {
      if (error instanceof ProviderError && (await this.#replaced(row))) {
        return this.getCredentials(mailboxId);
      }
      throw error;
    }
  }

  async #current(row: MailboxRow): Promise<MailboxCredentials> {
    if (row.authMethod !== 'oauth') return this.#password(row);
    const cached = this.#cache.get(row.id);
    if (cached?.credentialRef === row.credentialRef && this.#fresh(cached)) {
      return this.#oauthCredentials(cached);
    }
    const grant = await this.#readable(row, () => this.#grant(this.db, row));
    const stored = {
      accessToken: grant.accessToken ?? '',
      expiresAt: grant.expiresAt,
      scope: grant.scope,
      credentialRef: row.credentialRef!,
    };
    if (grant.accessToken && this.#fresh(stored)) {
      this.#cache.set(row.id, stored);
      return this.#oauthCredentials(stored);
    }
    return this.refresh(row.id);
  }

  async refresh(mailboxId: Id<'mbx'>): Promise<MailboxCredentials> {
    let running = this.#inflight.get(mailboxId);
    if (!running) {
      const started = this.#refresh(mailboxId).finally(() => {
        if (this.#inflight.get(mailboxId) === started) this.#inflight.delete(mailboxId);
      });
      this.#inflight.set(mailboxId, started);
      running = started;
    }
    const result = await running;
    return result === REPLACED ? this.getCredentials(mailboxId) : result;
  }

  async #refresh(mailboxId: Id<'mbx'>): Promise<MailboxCredentials | typeof REPLACED> {
    const cached = this.#cache.get(mailboxId);
    this.#cache.delete(mailboxId);
    const row = await this.#mailbox(mailboxId);
    try {
      return await this.#refreshCredential(
        row,
        cached?.credentialRef === row.credentialRef ? cached.accessToken : null,
      );
    } catch (error) {
      if (error instanceof ProviderError && (await this.#replaced(row))) return REPLACED;
      throw error;
    }
  }

  async #refreshCredential(row: MailboxRow, cached: string | null): Promise<MailboxCredentials> {
    const mailboxId = row.id;
    const credentialRef = row.credentialRef!;
    if (row.authMethod !== 'oauth') return this.#password(row);
    // The token this refresh replaces (the one the caller saw rejected, or the stored one). Only
    // a different token found under the lock means another process already refreshed.
    const stale =
      cached ?? (await this.#readable(row, () => this.#grant(this.db, row))).accessToken;
    const client = await this.#options.clients.resolve(this.db, {
      organizationId: row.organizationId,
      ownerUserId: row.ownerUserId,
      provider: row.provider as 'gmail' | 'microsoft',
      oauthClientId: row.oauthClientId ?? '',
    });
    if (!client) {
      // The user deleted their own OAuth client: the grant cannot be refreshed any more.
      if (isId(row.oauthClientId, 'oac')) {
        await this.markInvalid(mailboxId, 'auth_failed', credentialRef);
        throw revoked('The OAuth client was removed');
      }
      // A built-in client is unconfigured: not the user's doing, so the mailbox is not
      // marked; the sync engine reports a provider error and retries later.
      throw new ProviderError('provider', 'The OAuth client is not configured');
    }
    const outcome = await this.#locked(
      credentialRef,
      async (db, write): Promise<RefreshOutcome> => {
        let grant: OAuthGrantSecret;
        try {
          grant = await this.#grant(db, row);
        } catch (error) {
          if (error instanceof SecretUnreadableError) return { kind: 'unreadable' };
          throw error;
        }
        const stored = {
          accessToken: grant.accessToken ?? '',
          expiresAt: grant.expiresAt,
          scope: grant.scope,
          credentialRef,
        };
        if (grant.accessToken && grant.accessToken !== stale && this.#fresh(stored)) {
          // Another process refreshed while this one waited for the lock.
          return { kind: 'token', token: stored };
        }
        const result = await refreshAccessToken(client, grant.refreshToken, {
          ...(this.#options.fetch ? { fetch: this.#options.fetch } : {}),
          now: () => this.#now(),
        });
        if (!result.ok) return { kind: 'failed', error: result.error };
        const next: OAuthGrantSecret = {
          v: 1,
          refreshToken: result.tokens.refreshToken ?? grant.refreshToken,
          accessToken: result.tokens.accessToken,
          expiresAt: result.tokens.expiresAt,
          scope: result.tokens.scope ?? grant.scope,
        };
        // Persist before use: a rotated refresh token that only lived in memory would be lost on
        // a crash, and the old one no longer works.
        // Inside the refresh lock's transaction: seal on its connection (a data key miss would
        // otherwise wait for a second one).
        const sealed = await seal(
          this.cipher,
          this.#secretRef(row, SECRET_KIND.oauthGrant),
          next,
          db,
        );
        if (!(await write((executor) => replaceSecret(executor, sealed)))) return { kind: 'gone' };
        return {
          kind: 'token',
          token: {
            accessToken: next.accessToken!,
            expiresAt: next.expiresAt,
            scope: next.scope,
            credentialRef,
          },
        };
      },
    );
    switch (outcome.kind) {
      case 'token':
        this.#cache.set(mailboxId, outcome.token);
        return this.#oauthCredentials(outcome.token);
      case 'unreadable':
        await this.markInvalid(mailboxId, 'auth_failed', credentialRef);
        throw revoked('The stored credential cannot be read');
      case 'gone':
        throw revoked('Mailbox credential was removed');
      case 'failed':
        if (outcome.error === 'invalid_grant') {
          await this.markInvalid(mailboxId, 'auth_revoked', credentialRef);
          throw revoked('The provider revoked access');
        }
        if (outcome.error === 'temporary') {
          throw new ProviderError('network', 'The token endpoint is unavailable');
        }
        throw new ProviderError('provider', 'The token endpoint refused the refresh');
    }
  }

  /**
   * Runs `fn` under the credential's refresh lock. With the cross-process lock, `fn` reads and
   * writes in one transaction holding `pg_advisory_xact_lock`; otherwise reads go to the
   * database and writes are a short `writeBatch`.
   */
  #locked<T>(
    credentialRef: string,
    fn: (
      db: Executor,
      write: <R>(op: (executor: Executor) => Promise<R>) => Promise<R>,
    ) => Promise<T>,
  ): Promise<T> {
    const crossProcess = this.#options.crossProcessLock ?? embeddedRuntime(this.db) === undefined;
    if (!crossProcess) {
      return fn(this.db, (op) =>
        writeBatch(this.db, (tx) => op(tx), { label: 'mail.credentials.refresh' }),
      );
    }
    return this.db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`mail.credentials:${credentialRef}`}, 0))`,
      );
      return fn(tx, (op) => op(tx));
    });
  }

  /** Runs a secret read; an unreadable credential marks the mailbox and becomes auth_revoked. */
  async #readable<T>(row: MailboxRow, read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (error) {
      if (!(error instanceof SecretUnreadableError)) throw error;
      await this.markInvalid(row.id, 'auth_failed', row.credentialRef);
      throw revoked('The stored credential cannot be read');
    }
  }

  #secretRef(row: MailboxRow, kind: string): SecretRef {
    return {
      id: row.credentialRef as Id<'sec'>,
      organizationId: row.organizationId,
      owner: row.ownerUserId ?? row.organizationId,
      kind,
    };
  }

  async markInvalid(
    mailboxId: Id<'mbx'>,
    reason: CredentialInvalidReason,
    generation?: string | null,
  ): Promise<boolean> {
    return writeBatch(
      this.db,
      async (tx) => {
        const [row] = await tx
          .select({
            id: mailboxes.id,
            organizationId: mailboxes.organizationId,
            status: mailboxes.status,
            credentialRef: mailboxes.credentialRef,
          })
          .from(mailboxes)
          .where(eq(mailboxes.id, mailboxId))
          .for('no key update');
        if (generation && row?.credentialRef && row.credentialRef !== generation) return false;
        this.#cache.delete(mailboxId);
        if (!row || row.status === 'removing') return true;
        const ref = { id: row.id, organizationId: row.organizationId };
        await saveSyncState(tx, ref, {}, { errorCode: reason }, { actor: BROKER_ACTOR });
        if (row.status !== 'reconnect_required') {
          await setMailboxStatus(tx, ref, 'reconnect_required', { actor: BROKER_ACTOR });
        }
        return true;
      },
      { label: 'mail.credentials.invalid' },
    );
  }

  async revoke(mailboxId: Id<'mbx'>): Promise<RevokeOutcome> {
    this.#cache.delete(mailboxId);
    try {
      const [row] = await this.db.select().from(mailboxes).where(eq(mailboxes.id, mailboxId));
      if (!row?.credentialRef || row.credentialBroker !== SELF_BROKER) return 'done';
      if (row.authMethod !== 'oauth') return 'done';
      // Revoking a refresh token ends the whole grant of that provider account and client. When
      // another mailbox outside this removal (another member's, another workspace's, or one of
      // this person's that is not being removed) still holds a grant of the same account and
      // client, only the stored credential goes.
      if (await this.#grantShared(row)) return 'done';
      const grant = await this.#grant(this.db, row);
      const client = await this.#options.clients.resolve(this.db, {
        organizationId: row.organizationId,
        ownerUserId: row.ownerUserId,
        provider: row.provider as 'gmail' | 'microsoft',
        oauthClientId: row.oauthClientId ?? '',
      });
      if (!client) return 'done';
      const outcome = await revokeToken(client, grant.refreshToken, {
        ...(this.#options.fetch ? { fetch: this.#options.fetch } : {}),
      });
      return outcome === 'transient' ? 'retry' : 'done';
    } catch {
      // An unreadable or missing grant has nothing left to revoke here.
      return 'done';
    }
  }

  /**
   * Whether another mailbox with a stored credential shares `row`'s provider account (provider
   * and address) and OAuth client, other than mailboxes of the same owner in the same workspace
   * that are being removed too.
   */
  async #grantShared(row: MailboxRow): Promise<boolean> {
    const [other] = await this.db
      .select({ id: mailboxes.id })
      .from(mailboxes)
      .where(
        and(
          ne(mailboxes.id, row.id),
          eq(mailboxes.provider, row.provider),
          sql`lower(${mailboxes.address}) = lower(${row.address})`,
          row.oauthClientId === null
            ? isNull(mailboxes.oauthClientId)
            : eq(mailboxes.oauthClientId, row.oauthClientId),
          isNotNull(mailboxes.credentialRef),
          not(
            and(
              eq(mailboxes.status, 'removing'),
              eq(mailboxes.organizationId, row.organizationId),
              row.ownerUserId === null
                ? isNull(mailboxes.ownerUserId)
                : eq(mailboxes.ownerUserId, row.ownerUserId),
            )!,
          ),
        ),
      )
      .limit(1);
    return other !== undefined;
  }

  async remove(mailboxId: Id<'mbx'>): Promise<void> {
    this.#cache.delete(mailboxId);
    await writeBatch(
      this.db,
      async (tx) => {
        const [row] = await tx
          .select({
            organizationId: mailboxes.organizationId,
            credentialRef: mailboxes.credentialRef,
            credentialBroker: mailboxes.credentialBroker,
          })
          .from(mailboxes)
          .where(eq(mailboxes.id, mailboxId))
          .for('no key update');
        if (!row?.credentialRef || row.credentialBroker !== SELF_BROKER) return;
        await deleteSecret(tx, row.organizationId, row.credentialRef as Id<'sec'>);
        await tx.update(mailboxes).set({ credentialRef: null }).where(eq(mailboxes.id, mailboxId));
      },
      { label: 'mail.credentials.remove' },
    );
  }

  async #grant(db: Executor, row: MailboxRow): Promise<OAuthGrantSecret> {
    const grant = await openSecret<OAuthGrantSecret>(
      db,
      this.cipher,
      this.#secretRef(row, SECRET_KIND.oauthGrant),
    );
    if (!grant?.refreshToken) throw revoked('Mailbox has no stored credential');
    return grant;
  }

  async #password(row: MailboxRow): Promise<MailboxCredentials> {
    const imap = row.providerConfig.imap;
    if (!imap) throw new ProviderError('provider', 'Mailbox has no IMAP server configured');
    const secret = await this.#readable(row, () =>
      openSecret<PasswordSecret>(
        this.db,
        this.cipher,
        this.#secretRef(row, SECRET_KIND.imapPassword),
      ),
    );
    if (!secret) throw revoked('Mailbox has no stored credential');
    const config = row.providerConfig;
    const username = config.username ?? row.address;
    return {
      kind: 'password',
      generation: row.credentialRef!,
      username,
      password: secret.password,
      imap,
      ...(config.smtp
        ? {
            smtp: {
              server: config.smtp,
              username: config.smtpUsername ?? username,
              password: secret.smtpPassword ?? secret.password,
              savesSent: config.smtpSavesSent === true,
            },
          }
        : {}),
    };
  }

  #oauthCredentials(token: CachedToken): MailboxCredentials {
    return {
      kind: 'oauth',
      generation: token.credentialRef,
      accessToken: token.accessToken,
      expiresAt: token.expiresAt === null ? null : new Date(token.expiresAt),
      ...(token.scope !== undefined ? { scope: token.scope } : {}),
    };
  }
}

export function createSelfBroker(options: SelfBrokerOptions): SelfBroker {
  return new SelfBroker(options);
}
