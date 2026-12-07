// SPDX-License-Identifier: AGPL-3.0-only

// Webhook endpoint rows (`ai.webhook_endpoints`, entity `webhook_endpoint`, scope `user`): the
// public shape (never a secret, only whether an auth header is stored), feed changes, the
// owner-scoped reads, and the secrets: a generated signing secret (`ai.webhook_signing`) and an
// optional `Authorization` header value (`ai.webhook_auth`), both sealed with the module's cipher
// into `public.secrets` and opened only in memory to sign or send one attempt.
import { organizationScope } from '@cophrase/db';
import { AI_ENTITIES, WebhookEndpoint } from '@cophrase/contracts';
import type { Executor, NewChange, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { openSecret, type SecretCipher, type SecretRef } from '@cophrase/mail';
import {
  KeyUnavailableError,
  defineEntity,
  keysUnavailable,
  type SnapshotPage,
} from '@cophrase/server';
import { asc, eq, gt } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { webhookEndpoints } from '../schema.ts';

export type WebhookEndpointRow = typeof webhookEndpoints.$inferSelect;

/** `secrets.kind` of an endpoint's signing secret. */
export const WEBHOOK_SIGNING_SECRET_KIND = 'ai.webhook_signing';
/** `secrets.kind` of an endpoint's `Authorization` header value. */
export const WEBHOOK_AUTH_SECRET_KIND = 'ai.webhook_auth';

/** The stored signing secret value. */
export interface WebhookSigningSecret {
  v: 1;
  secret: string;
}

/** The stored auth header value. */
export interface WebhookAuthSecret {
  v: 1;
  header: string;
}

/**
 * A new signing secret in the Standard Webhooks format: `whsec_` and 32 random bytes in base64
 * (the HMAC key is those decoded bytes).
 */
export function generateSigningSecret(): string {
  return `whsec_${randomBytes(32).toString('base64')}`;
}

export function toWebhookEndpoint(row: WebhookEndpointRow): WebhookEndpoint {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    hasAuthHeader: row.authSecretId !== null,
    status: row.status,
    lastErrorCode: row.lastErrorCode,
    revision: row.revision,
  };
}

export function endpointUpsert(row: WebhookEndpointRow): Omit<NewChange, 'actor'> {
  return {
    scopeType: 'user',
    scopeId: row.userId,
    entity: AI_ENTITIES.webhookEndpoint,
    entityId: row.id,
    op: 'upsert',
    revision: row.revision,
    data: toWebhookEndpoint(row),
  };
}

export function endpointDelete(row: Pick<WebhookEndpointRow, 'id' | 'userId' | 'revision'>) {
  return {
    scopeType: 'user' as const,
    scopeId: row.userId,
    entity: AI_ENTITIES.webhookEndpoint,
    entityId: row.id,
    op: 'delete' as const,
    revision: row.revision + 1,
  };
}

/** The owner's endpoint (organization and user scoped). */
export async function ownEndpoint(
  db: Executor,
  owner: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  id: Id<'awh'>,
  lock = false,
): Promise<WebhookEndpointRow | undefined> {
  const query = db
    .select()
    .from(webhookEndpoints)
    .where(
      organizationScope(owner.organizationId).where(
        webhookEndpoints,
        eq(webhookEndpoints.id, id),
        eq(webhookEndpoints.userId, owner.userId),
      ),
    );
  const [row] = await (lock ? query.for('update') : query);
  return row;
}

export function signingSecretRef(row: WebhookEndpointRow): SecretRef {
  return {
    id: row.signingSecretId,
    organizationId: row.organizationId,
    owner: row.userId,
    kind: WEBHOOK_SIGNING_SECRET_KIND,
  };
}

function authSecretRef(row: WebhookEndpointRow, id: Id<'sec'>): SecretRef {
  return {
    id,
    organizationId: row.organizationId,
    owner: row.userId,
    kind: WEBHOOK_AUTH_SECRET_KIND,
  };
}

export type EndpointSecrets =
  | { ok: true; signingSecret: string; authHeader: string | null }
  | { ok: false; code: 'secret_unreadable' };

/** The endpoint's secrets, decrypted in memory (never logged, stored or returned). */
export async function openEndpointSecrets(
  db: Executor,
  cipher: SecretCipher | undefined,
  row: WebhookEndpointRow,
): Promise<EndpointSecrets> {
  if (!cipher) return { ok: false, code: 'secret_unreadable' };
  try {
    const signing = await openSecret<WebhookSigningSecret>(db, cipher, signingSecretRef(row));
    if (!signing?.secret) return { ok: false, code: 'secret_unreadable' };
    let authHeader: string | null = null;
    if (row.authSecretId) {
      const auth = await openSecret<WebhookAuthSecret>(
        db,
        cipher,
        authSecretRef(row, row.authSecretId),
      );
      if (!auth?.header) return { ok: false, code: 'secret_unreadable' };
      authHeader = auth.header;
    }
    return { ok: true, signingSecret: signing.secret, authHeader };
  } catch (error) {
    // The server's keys failing is an operator problem: the endpoint is not marked failing.
    if (error instanceof KeyUnavailableError) throw keysUnavailable();
    return { ok: false, code: 'secret_unreadable' };
  }
}

/** The `webhook_endpoint` entity: the caller's own endpoints, never a secret. */
export const webhookEndpointEntity = defineEntity({
  name: AI_ENTITIES.webhookEndpoint,
  schema: WebhookEndpoint,
  async read(ctx, scope, cursor, limit, tx): Promise<SnapshotPage> {
    if (scope.type !== 'user' || scope.id !== ctx.userId) return { rows: [], hasMore: false };
    const rows = await tx
      .select()
      .from(webhookEndpoints)
      .where(
        organizationScope(ctx.organizationId).where(
          webhookEndpoints,
          eq(webhookEndpoints.userId, ctx.userId),
          cursor ? gt(webhookEndpoints.id, cursor as Id<'awh'>) : undefined,
        ),
      )
      .orderBy(asc(webhookEndpoints.id))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const kept = hasMore ? rows.slice(0, limit) : rows;
    return {
      rows: kept.map((row) => ({
        entityId: row.id,
        revision: row.revision,
        data: toWebhookEndpoint(row),
      })),
      ...(hasMore ? { cursor: kept.at(-1)!.id } : {}),
      hasMore,
    };
  },
});
