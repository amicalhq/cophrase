// SPDX-License-Identifier: AGPL-3.0-only

// The seam between the sync engine and the credential broker. The engine never reads
// `secrets` itself: it asks a CredentialProvider for what an adapter needs, asks it to refresh
// when the provider rejects an access token, and tells it when a credential stopped working.
// Implementations (the `self` broker over `secrets`, external brokers) never log or return
// refresh tokens; only short-lived access tokens and IMAP passwords reach the engine, in memory.
import type { Id } from '@cophrase/ids';
import { ProviderError } from '@cophrase/mail-providers';

export interface ImapServerConfig {
  host: string;
  port: number;
  security: 'tls' | 'starttls';
}

/**
 * Names the stored credential; a re-link changes it. It lets a caller bind a failure to the
 * credential it used. Providers that report none have their failures taken as current.
 */
export type CredentialGeneration = string;

export type MailboxCredentials =
  | {
      kind: 'oauth';
      accessToken: string;
      /** When the access token expires; null when unknown. */
      expiresAt: Date | null;
      /** IMAP over XOAUTH2 only. */
      username?: string;
      imap?: ImapServerConfig;
      /** The grant's scope (space-delimited), when the broker knows it. */
      scope?: string | null;
      /** See `CredentialGeneration`. */
      generation?: CredentialGeneration;
    }
  | {
      kind: 'password';
      username: string;
      password: string;
      imap: ImapServerConfig;
      /** The SMTP login, when SMTP is set up (the IMAP login unless a separate one is stored). */
      smtp?: SmtpCredentialsConfig;
      /** See `CredentialGeneration`. */
      generation?: CredentialGeneration;
    };

export interface SmtpCredentialsConfig {
  server: { host: string; port: number; security: 'tls' | 'starttls' };
  username: string;
  password: string;
  /** `providerConfig.smtpSavesSent`: how long to look for a server-saved Sent copy. */
  savesSent: boolean;
}

/** Why a credential stopped working; stored as the mailbox's error code. */
export type RevokeOutcome = 'done' | 'retry';

/** Account removal's unlink step met a transient revocation failure; the job tries again. */
export class RevokeRetryError extends Error {
  readonly code = 'provider_revoke_unavailable';
  constructor() {
    super('The provider could not revoke the grant now');
    this.name = 'RevokeRetryError';
  }
}

export type CredentialInvalidReason = 'auth_expired' | 'auth_revoked' | 'auth_failed';

export interface CredentialProvider {
  /**
   * Current credentials for a mailbox (a cached access token while it is valid). Throws a
   * `ProviderError` with code `auth_revoked` when the mailbox has no usable credential.
   */
  getCredentials(mailboxId: Id<'mbx'>): Promise<MailboxCredentials>;
  /**
   * Forces a new access token (the provider answered 401 to the cached one). Single-flight per
   * mailbox; a rotated refresh token is persisted before the new access token is returned.
   * Throws `ProviderError('auth_revoked')` when the grant is gone.
   */
  refresh(mailboxId: Id<'mbx'>): Promise<MailboxCredentials>;
  /**
   * Records that the credential no longer works; cached tokens are dropped. With `generation`
   * only that credential is meant: when a re-link has replaced it nothing is recorded and the
   * result is false.
   */
  markInvalid(
    mailboxId: Id<'mbx'>,
    reason: CredentialInvalidReason,
    generation?: CredentialGeneration | null,
  ): Promise<boolean | void>;
  /** Deletes the mailbox's stored credential (mailbox removal). Idempotent. */
  remove(mailboxId: Id<'mbx'>): Promise<void>;
  /**
   * Asks the provider to revoke the mailbox's grant (account removal), where the provider has a
   * revocation endpoint. Idempotent and never throws: `retry` when the endpoint could not be
   * reached or failed for now (network, 5xx, 429), so the caller tries again before deleting the
   * credential; `done` otherwise (revoked, unknown to the provider, nothing to revoke, or shared
   * with another mailbox). `remove` still deletes the stored credential afterwards.
   */
  revoke?(mailboxId: Id<'mbx'>): Promise<RevokeOutcome>;
}

/**
 * A provider with no credentials: every mailbox needs reconnecting. For hosts that run the
 * engine before a credential broker is configured.
 */
export const noCredentials: CredentialProvider = {
  getCredentials: () => Promise.reject(new ProviderError('auth_revoked', 'No credential broker')),
  refresh: () => Promise.reject(new ProviderError('auth_revoked', 'No credential broker')),
  markInvalid: () => Promise.resolve(),
  remove: () => Promise.resolve(),
};
