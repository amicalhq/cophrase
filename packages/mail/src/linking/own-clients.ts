// SPDX-License-Identifier: AGPL-3.0-only

// A person's own OAuth clients (their own Google or Microsoft app registration): what the server
// reports about linking, and the list its owner reads. Saving and deleting are the
// `mail.oauth_client.*` commands; a link names one with `oauthClientId` on the start request.
import type { Deployment, MailLinkingCapability, OAuthClientsResponse } from '@cophrase/contracts';
import { organizationScope, type Database } from '@cophrase/db';
import type { RequestContext } from '@cophrase/server';
import { desc, eq, inArray, ne } from 'drizzle-orm';
import { OAUTH_SCOPES } from '../oauth/clients.ts';
import { oauthClients } from '../oauth-schema.ts';
import { mailboxes } from '../schema.ts';
import type { LinkingOptions } from './options.ts';

/**
 * The `mailLinking` capability. An embedded server signs in with desktop clients and lets its
 * person save their own; a server outside the app (`deployment: 'remote'`) signs in with its
 * web-application clients.
 */
export function mailLinkingCapability(
  options: Pick<LinkingOptions, 'broker'>,
  deployment: Deployment,
): MailLinkingCapability {
  const kind = deployment === 'embedded' ? 'desktop' : 'web';
  const clients = options.broker.clients;
  return {
    version: 1,
    builtIn: {
      gmail: clients.hasBuiltIn('gmail', kind),
      microsoft: clients.hasBuiltIn('microsoft', kind),
    },
    ownClients: deployment === 'embedded',
  };
}

/** The caller's saved clients, newest first, each with their own mailboxes linked through it. */
export async function listOwnOAuthClients(
  db: Database,
  ctx: Pick<RequestContext, 'organizationId' | 'userId'>,
): Promise<OAuthClientsResponse> {
  const rows = await db
    .select()
    .from(oauthClients)
    .where(
      organizationScope(ctx.organizationId).where(
        oauthClients,
        eq(oauthClients.ownerUserId, ctx.userId),
      ),
    )
    .orderBy(desc(oauthClients.createdAt), desc(oauthClients.id));
  const linked = rows.length
    ? await db
        .select({ id: mailboxes.id, oauthClientId: mailboxes.oauthClientId })
        .from(mailboxes)
        .where(
          organizationScope(ctx.organizationId).where(
            mailboxes,
            eq(mailboxes.ownerType, 'user'),
            eq(mailboxes.ownerUserId, ctx.userId),
            ne(mailboxes.status, 'removing'),
            inArray(
              mailboxes.oauthClientId,
              rows.map((row) => row.id),
            ),
          ),
        )
        .orderBy(mailboxes.id)
    : [];
  return {
    clients: rows.map((row) => ({
      id: row.id,
      provider: row.provider,
      kind: row.kind,
      clientId: row.clientId,
      createdAt: row.createdAt.toISOString(),
      mailboxIds: linked.filter((box) => box.oauthClientId === row.id).map((box) => box.id),
    })),
    scopes: { gmail: [...OAUTH_SCOPES.gmail], microsoft: [...OAUTH_SCOPES.microsoft] },
  };
}
