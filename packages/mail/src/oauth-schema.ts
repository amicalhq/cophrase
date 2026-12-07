// SPDX-License-Identifier: AGPL-3.0-only

// OAuth linking tables in the `mail` schema.
// Re-exported from schema.ts so drizzle-kit and the module see them.
import { idColumn, idRef, typeIdColumn } from '@cophrase/db';
import { mailboxes } from './schema.ts';
import { sql, type SQL } from 'drizzle-orm';
import { check, index, pgSchema, text, timestamp, unique } from 'drizzle-orm/pg-core';

const mail = pgSchema('mail');

export const OAUTH_PROVIDERS = ['gmail', 'microsoft'] as const;
export type OAuthProviderValue = (typeof OAUTH_PROVIDERS)[number];
export const OAUTH_CLIENT_KINDS = ['desktop', 'web'] as const;
export type OAuthClientKind = (typeof OAUTH_CLIENT_KINDS)[number];
/**
 * Where a web flow's callback goes once it completes: `app` redirects to the host's app URL
 * (`LinkingOptions.appReturnUrl`); `desktop` (an app client that reached this server over the
 * network and opened the flow in the system browser) shows a page that says to return to the app.
 * Desktop (loopback) flows are always `app`: their callback never reaches the server. Any other
 * kind is one the identity provider names for its clients (`RequestContext.client.flowReturn`):
 * the callback redirects to the host's URL for that kind (`LinkingOptions.linkedRedirects`), or
 * ends on the same page as `desktop` when it has none. Stored in `oauth_flows.return_to`.
 */
export const OAUTH_FLOW_RETURNS = ['app', 'desktop'] as const;
export type OAuthFlowReturn = (typeof OAUTH_FLOW_RETURNS)[number] | (string & {});

function inList(values: readonly string[]): SQL {
  return sql.raw(values.map((value) => `'${value}'`).join(', '));
}

/**
 * Bring-your-own OAuth apps: a user's own Google or Microsoft client. The client secret
 * (web-application clients) lives in `secrets`; desktop clients are public and use loopback
 * redirects.
 */
export const oauthClients = mail.table(
  'oauth_clients',
  {
    id: idColumn('oac'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    ownerUserId: typeIdColumn('owner_user_id', 'usr').notNull(),
    provider: text('provider').$type<OAuthProviderValue>().notNull(),
    kind: text('kind').$type<OAuthClientKind>().notNull(),
    clientId: text('client_id').notNull(),
    /** `secrets` id of the client secret; null for public clients. */
    clientSecretRef: typeIdColumn('client_secret_ref', 'sec'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('oauth_clients_provider_check', sql`${table.provider} in (${inList(OAUTH_PROVIDERS)})`),
    check('oauth_clients_kind_check', sql`${table.kind} in (${inList(OAUTH_CLIENT_KINDS)})`),
    unique('oauth_clients_owner_client_key').on(
      table.organizationId,
      table.ownerUserId,
      table.provider,
      table.clientId,
    ),
    check('oauth_clients_id_typeid_check', sql`${table.id} ~ '^oac_[0-9a-z]{26}$'`),
    check(
      'oauth_clients_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check(
      'oauth_clients_owner_user_id_typeid_check',
      sql`${table.ownerUserId} ~ '^usr_[0-9a-z]{26}$'`,
    ),
    check(
      'oauth_clients_client_secret_ref_typeid_check',
      sql`${table.clientSecretRef} ~ '^sec_[0-9a-z]{26}$'`,
    ),
  ],
);

/**
 * One pending authorization (PKCE + state), single use: completing a flow deletes its row, and
 * rows past `expires_at` are refused and swept. Only the SHA-256 of `state` is stored.
 */
export const oauthFlows = mail.table(
  'oauth_flows',
  {
    id: idColumn('oaf'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    userId: typeIdColumn('user_id', 'usr').notNull(),
    provider: text('provider').$type<OAuthProviderValue>().notNull(),
    /** Built-in client config key (`google-desktop`, `google-web`, `microsoft`) or an `oac_` id. */
    oauthClientId: text('oauth_client_id').notNull(),
    clientKind: text('client_kind').$type<OAuthClientKind>().notNull(),
    stateHash: text('state_hash').notNull(),
    codeVerifier: text('code_verifier').notNull(),
    redirectUri: text('redirect_uri').notNull(),
    /** See `OAUTH_FLOW_RETURNS`. */
    returnTo: text('return_to').$type<OAuthFlowReturn>().notNull().default('app'),
    /**
     * A re-consent for one linked mailbox ("Connect calendar"): completion accepts only that
     * mailbox's account. Null for an ordinary link.
     */
    mailboxId: idRef('mailbox_id', 'mbx', () => mailboxes.id, { onDelete: 'cascade' }),
    /** The address the bound mailbox had when the flow started. */
    expectedAddress: text('expected_address'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    check('oauth_flows_provider_check', sql`${table.provider} in (${inList(OAUTH_PROVIDERS)})`),
    check(
      'oauth_flows_client_kind_check',
      sql`${table.clientKind} in (${inList(OAUTH_CLIENT_KINDS)})`,
    ),
    // Open: the built-in kinds and the identity provider's, by format.
    check('oauth_flows_return_to_check', sql`${table.returnTo} ~ '^[a-z][a-z0-9_]{0,39}$'`),
    unique('oauth_flows_state_hash_key').on(table.stateHash),
    index('oauth_flows_expires_idx').on(table.expiresAt),
    check('oauth_flows_id_typeid_check', sql`${table.id} ~ '^oaf_[0-9a-z]{26}$'`),
    check(
      'oauth_flows_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('oauth_flows_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
  ],
);
