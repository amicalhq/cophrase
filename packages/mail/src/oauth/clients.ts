// SPDX-License-Identifier: AGPL-3.0-only

// OAuth clients: the built-in ones (configuration: `google-desktop`, `google-web`, `microsoft`)
// and bring-your-own apps (`mail.oauth_clients`, client secret in `secrets`). A mailbox records
// the client that issued its grant (`oauth_client_id`) and keeps refreshing with that client.
import { organizationScope, trustedScope } from '@cophrase/db';
import type { Executor } from '@cophrase/db';
import { isId, type Id } from '@cophrase/ids';
import { CALENDAR_CONSENT_SCOPES, hasReadScope, REQUESTED_SCOPES } from '@cophrase/mail-providers';
import { eq } from 'drizzle-orm';
import { openSecret, SECRET_KIND, type SecretCipher } from '../broker/secrets.ts';
import { oauthClients, type OAuthClientKind, type OAuthProviderValue } from '../oauth-schema.ts';

export type BuiltInClientKey = 'google-desktop' | 'google-web' | 'microsoft';

export interface ClientCredentials {
  clientId: string;
  /** Web-application clients; for Google's desktop client it is not confidential but still sent. */
  clientSecret?: string;
}

export type BuiltInClients = Partial<Record<BuiltInClientKey, ClientCredentials>>;

/**
 * Built-in clients from the built-in server's configuration: Google's installed-app client and
 * the Microsoft public client. Unset IDs leave that client unavailable. A host with web-application
 * clients of its own passes them to `linkingFromConfig` as `builtInClients`.
 */
export function builtInClientsFromConfig(config: {
  GOOGLE_DESKTOP_CLIENT_ID?: string | undefined;
  GOOGLE_DESKTOP_CLIENT_SECRET?: string | undefined;
  MICROSOFT_DEFAULT_CLIENT_ID?: string | undefined;
}): BuiltInClients {
  const clients: BuiltInClients = {};
  if (config.GOOGLE_DESKTOP_CLIENT_ID) {
    clients['google-desktop'] = {
      clientId: config.GOOGLE_DESKTOP_CLIENT_ID,
      ...(config.GOOGLE_DESKTOP_CLIENT_SECRET
        ? { clientSecret: config.GOOGLE_DESKTOP_CLIENT_SECRET }
        : {}),
    };
  }
  if (config.MICROSOFT_DEFAULT_CLIENT_ID) {
    clients.microsoft = { clientId: config.MICROSOFT_DEFAULT_CLIENT_ID };
  }
  return clients;
}

export interface ProviderEndpoints {
  authorizeUrl: string;
  tokenUrl: string;
  /**
   * Revokes a grant (RFC 7009), where the provider has one per grant: Google does. Microsoft's
   * identity platform has none (only revoking every session of the account), so a removed
   * Microsoft mailbox's refresh token is deleted here and lapses at Microsoft.
   */
  revokeUrl?: string;
}

export const GOOGLE_ENDPOINTS: ProviderEndpoints = {
  authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  revokeUrl: 'https://oauth2.googleapis.com/revoke',
};

/** Microsoft identity platform v2 endpoints; `common` accepts work and personal accounts. */
export function microsoftEndpoints(tenant = 'common'): ProviderEndpoints {
  if (!/^[A-Za-z0-9.-]+$/.test(tenant)) throw new Error('Invalid Microsoft tenant');
  const base = `https://login.microsoftonline.com/${tenant}/oauth2/v2.0`;
  return { authorizeUrl: `${base}/authorize`, tokenUrl: `${base}/token` };
}

/**
 * Scopes a link or re-consent requests: the whole product's set (mail, settings, calendar,
 * contacts, directory). Users may decline some; each capability comes from what was granted,
 * and only missing mail access refuses the link. Older, narrower grants stay valid for what
 * they cover.
 */
export const OAUTH_SCOPES: Record<OAuthProviderValue, readonly string[]> = REQUESTED_SCOPES;

/** Scopes "Connect calendar" requests (Google: calendar alone, as incremental consent). */
export const CALENDAR_OAUTH_SCOPES: Record<OAuthProviderValue, readonly string[]> =
  CALENDAR_CONSENT_SCOPES;

/** Whether a token response's `scope` grants mail access, read-only or read-write (users can untick scopes). */
export function grantsMailAccess(provider: OAuthProviderValue, scope: string | null): boolean {
  if (scope === null) return true;
  return hasReadScope(provider, scope);
}

export function builtInKey(provider: OAuthProviderValue, kind: OAuthClientKind): BuiltInClientKey {
  if (provider === 'microsoft') return 'microsoft';
  return kind === 'desktop' ? 'google-desktop' : 'google-web';
}

export interface ResolvedClient {
  /** What the mailbox stores in `oauth_client_id`. */
  key: string;
  provider: OAuthProviderValue;
  clientId: string;
  clientSecret?: string;
  endpoints: ProviderEndpoints;
}

export interface ClientResolverOptions {
  builtIn: BuiltInClients;
  cipher: SecretCipher;
  /** Overrides, e.g. a Microsoft tenant. */
  endpoints?: Partial<Record<OAuthProviderValue, ProviderEndpoints>>;
}

export class OAuthClientResolver {
  readonly #options: ClientResolverOptions;

  constructor(options: ClientResolverOptions) {
    this.#options = options;
  }

  endpoints(provider: OAuthProviderValue): ProviderEndpoints {
    return (
      this.#options.endpoints?.[provider] ??
      (provider === 'gmail' ? GOOGLE_ENDPOINTS : microsoftEndpoints())
    );
  }

  /** Whether configuration holds the built-in client for `provider` and `kind`. */
  hasBuiltIn(provider: OAuthProviderValue, kind: OAuthClientKind): boolean {
    return this.#options.builtIn[builtInKey(provider, kind)] !== undefined;
  }

  /**
   * The client named by `oauthClientId` (a built-in key or an `oac_` id the owner holds), for
   * `provider`. Undefined when it is not configured, gone, or not the caller's.
   */
  async resolve(
    db: Executor,
    ref: {
      organizationId: Id<'org'>;
      ownerUserId: Id<'usr'> | null;
      provider: OAuthProviderValue;
      oauthClientId: string;
      kind?: OAuthClientKind;
    },
  ): Promise<ResolvedClient | undefined> {
    const endpoints = this.endpoints(ref.provider);
    if (isId(ref.oauthClientId, 'oac')) {
      if (!ref.ownerUserId) return undefined;
      const [row] = await db
        .select()
        .from(oauthClients)
        .where(
          organizationScope(trustedScope(ref.organizationId)).where(
            oauthClients,
            eq(oauthClients.id, ref.oauthClientId),
            eq(oauthClients.ownerUserId, ref.ownerUserId),
            eq(oauthClients.provider, ref.provider),
          ),
        );
      if (!row || (ref.kind && row.kind !== ref.kind)) return undefined;
      let clientSecret: string | undefined;
      if (row.clientSecretRef) {
        const stored = await openSecret<{ v: 1; clientSecret: string }>(db, this.#options.cipher, {
          organizationId: row.organizationId,
          owner: row.ownerUserId,
          id: row.clientSecretRef,
          kind: SECRET_KIND.oauthClientSecret,
        });
        if (!stored) return undefined;
        clientSecret = stored.clientSecret;
      }
      return {
        key: row.id,
        provider: ref.provider,
        clientId: row.clientId,
        ...(clientSecret ? { clientSecret } : {}),
        endpoints,
      };
    }
    const key = ref.oauthClientId as BuiltInClientKey;
    const expected = ref.provider === 'gmail' ? ['google-desktop', 'google-web'] : ['microsoft'];
    if (!expected.includes(key)) return undefined;
    if (ref.kind && builtInKey(ref.provider, ref.kind) !== key) return undefined;
    const credentials = this.#options.builtIn[key];
    if (!credentials) return undefined;
    return { key, provider: ref.provider, ...credentials, endpoints };
  }
}
