// SPDX-License-Identifier: AGPL-3.0-only

// `ai.webhook.create`, `ai.webhook.update`, `ai.webhook.rotate_secret`, `ai.webhook.delete`.
// The URL is checked with the webhook egress policy in `prepare` (and again before every
// delivery, since DNS can change). The signing secret is generated and sealed in `prepare`
// (outside the transaction) and returned by create and rotate in the live response only: the
// stored command record, and so a replay, holds `signingSecretShown: true` (`storedResult`), so
// the plain secret is never at rest outside its sealed copy. The auth header value is a secret
// payload field (out of the idempotency digest), sealed and never returned. A user has at most
// `MAX_WEBHOOK_ENDPOINTS` endpoints. Models cannot reach any of this: there is no webhook tool.
import { organizationScope } from '@cophrase/db';
import {
  AI_COMMANDS,
  CreateWebhookPayload,
  DeleteWebhookPayload,
  MAX_WEBHOOK_ENDPOINTS,
  RotateWebhookSecretPayload,
  UpdateWebhookPayload,
  type WebhookSecretResult,
} from '@cophrase/contracts';
import type { Transaction, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { deleteSecret, insertSecret, newSecretRef, seal, type SealedSecret } from '@cophrase/mail';
import { defineCommand, ServerError, type RequestContext } from '@cophrase/server';
import { count, eq, sql } from 'drizzle-orm';
import type { AiDeps } from '../contribution.ts';
import { checkBaseUrl, webhookUrlPolicy } from '../providers/base-url.ts';
import { aiProposals, rules, webhookEndpoints } from '../schema.ts';
import { takeWebhookToken } from './limits.ts';
import { deleteEndpointSubscriptions } from './subscriptions.ts';
import {
  endpointDelete,
  endpointUpsert,
  generateSigningSecret,
  ownEndpoint,
  WEBHOOK_AUTH_SECRET_KIND,
  WEBHOOK_SIGNING_SECRET_KIND,
  type WebhookAuthSecret,
  type WebhookSigningSecret,
} from './repository.ts';

/** The URL as stored, after the egress check for the caller's deployment. */
async function checkedUrl(deps: AiDeps, ctx: RequestContext, raw: string): Promise<string> {
  // Each save resolves the host: rate-limited per user like the test endpoint.
  takeWebhookToken(deps, 'url', ctx);
  const checked = await checkBaseUrl(raw, webhookUrlPolicy(deps.options, ctx.deployment));
  if (!checked.ok) {
    throw new ServerError('bad_request', 'This webhook URL is not allowed on this server', {
      reason: checked.reason,
    });
  }
  return checked.url.toString();
}

function cipherOf(deps: AiDeps) {
  const cipher = deps.options.cipher;
  if (!cipher) {
    throw new ServerError('capability_unavailable', 'Webhook secrets cannot be stored here');
  }
  return cipher;
}

async function sealSigning(
  deps: AiDeps,
  ctx: RequestContext,
): Promise<{ secret: string; sealed: SealedSecret }> {
  const secret = generateSigningSecret();
  const ref = newSecretRef({
    organizationId: ctx.organizationId,
    owner: ctx.userId,
    kind: WEBHOOK_SIGNING_SECRET_KIND,
  });
  const value: WebhookSigningSecret = { v: 1, secret };
  return { secret, sealed: await seal(cipherOf(deps), ref, value) };
}

function sealAuth(deps: AiDeps, ctx: RequestContext, header: string): Promise<SealedSecret> {
  const ref = newSecretRef({
    organizationId: ctx.organizationId,
    owner: ctx.userId,
    kind: WEBHOOK_AUTH_SECRET_KIND,
  });
  const value: WebhookAuthSecret = { v: 1, header };
  return seal(cipherOf(deps), ref, value);
}

/** The secret is shown once: the stored record (and every replay) carries only this. */
const redactSecret = (): WebhookSecretResult => ({ signingSecretShown: true });

interface CreatePrepared {
  url: string;
  signing: { secret: string; sealed: SealedSecret };
  auth: SealedSecret | null;
}

interface UpdatePrepared {
  url?: string;
  /** null: remove the auth header. */
  auth?: SealedSecret | null;
}

/**
 * True when an automation step or a pending proposal of the organization names this endpoint
 * id. Such an endpoint can't be deleted, and a new endpoint can't take the id of one that was:
 * otherwise whoever registers the id next would receive what the step sends.
 */
async function endpointReferenced(
  tx: Transaction,
  organizationId: ScopeOrganizationId,
  id: Id<'awh'>,
): Promise<boolean> {
  const step = JSON.stringify([{ kind: 'webhook', endpointId: id }]);
  const [rule] = await tx
    .select({ id: rules.id })
    .from(rules)
    .where(organizationScope(organizationId).where(rules, sql`${rules.steps} @> ${step}::jsonb`))
    .limit(1);
  if (rule) return true;
  const [proposal] = await tx
    .select({ id: aiProposals.id })
    .from(aiProposals)
    .where(
      organizationScope(organizationId).where(
        aiProposals,
        eq(aiProposals.state, 'pending'),
        sql`${aiProposals.action} ->> 'kind' = 'webhook'`,
        sql`${aiProposals.action} ->> 'endpointId' = ${id}`,
      ),
    )
    .limit(1);
  return proposal !== undefined;
}

export function webhookCommands(deps: AiDeps) {
  const create = defineCommand({
    type: AI_COMMANDS.createWebhook,
    // An endpoint can receive mail content (through a subscription or a step).
    apiScope: ['settings', 'read'],
    payload: CreateWebhookPayload,
    secretPayloadFields: ['authHeader'],
    storedResult: redactSecret,
    async prepare(ctx, payload): Promise<CreatePrepared> {
      return {
        url: await checkedUrl(deps, ctx, payload.url),
        signing: await sealSigning(deps, ctx),
        auth: payload.authHeader ? await sealAuth(deps, ctx, payload.authHeader) : null,
      };
    },
    async handle(ctx, payload, tx, prepared): Promise<WebhookSecretResult> {
      const [taken] = await tx
        .select({ id: webhookEndpoints.id })
        .from(webhookEndpoints)
        .where(organizationScope(ctx).where(webhookEndpoints, eq(webhookEndpoints.id, payload.id)));
      if (taken) throw new ServerError('conflict', 'An endpoint with this id exists');
      if (await endpointReferenced(tx, ctx.organizationId, payload.id)) {
        throw new ServerError('conflict', 'This endpoint id was used before', {
          code: 'endpoint_id_used',
        });
      }
      const [{ n } = { n: 0 }] = await tx
        .select({ n: count() })
        .from(webhookEndpoints)
        .where(
          organizationScope(ctx.organizationId).where(
            webhookEndpoints,
            eq(webhookEndpoints.userId, ctx.userId),
          ),
        );
      if (Number(n) >= MAX_WEBHOOK_ENDPOINTS) {
        throw new ServerError('conflict', 'You have the most webhook endpoints allowed', {
          code: 'webhook_limit',
        });
      }
      const signingSecretId = await insertSecret(tx, prepared.signing.sealed);
      const authSecretId = prepared.auth ? await insertSecret(tx, prepared.auth) : null;
      const [row] = await tx
        .insert(webhookEndpoints)
        .values(
          organizationScope(ctx.organizationId).values({
            id: payload.id,
            userId: ctx.userId,
            name: payload.name,
            url: prepared.url,
            signingSecretId,
            authSecretId,
            revision: 1,
          }),
        )
        .returning();
      ctx.recordChange(endpointUpsert(row!));
      return { signingSecret: prepared.signing.secret };
    },
  });

  const update = defineCommand({
    type: AI_COMMANDS.updateWebhook,
    apiScope: ['settings', 'read'],
    payload: UpdateWebhookPayload,
    secretPayloadFields: ['authHeader'],
    supportsExpectedRevision: true,
    async prepare(ctx, payload): Promise<UpdatePrepared> {
      return {
        ...(payload.url !== undefined ? { url: await checkedUrl(deps, ctx, payload.url) } : {}),
        ...(payload.authHeader !== undefined
          ? { auth: payload.authHeader ? await sealAuth(deps, ctx, payload.authHeader) : null }
          : {}),
      };
    },
    async handle(ctx, payload, tx, prepared) {
      const current = await ownEndpoint(tx, ctx, payload.id, true);
      if (!current) throw new ServerError('not_found', 'No such endpoint');
      const expected = ctx.expectedRevision ?? payload.expectedRevision;
      if (expected !== undefined && expected !== current.revision) {
        throw new ServerError('conflict', 'The endpoint changed', {
          revision: current.revision,
        });
      }
      let authSecretId = current.authSecretId;
      if (prepared.auth !== undefined) {
        authSecretId = prepared.auth ? await insertSecret(tx, prepared.auth) : null;
      }
      const urlChanged = prepared.url !== undefined && prepared.url !== current.url;
      // Re-enabling, or a new URL, starts from a clean record.
      const fresh = payload.status === 'ok' || urlChanged;
      const [row] = await tx
        .update(webhookEndpoints)
        .set({
          ...(payload.name !== undefined ? { name: payload.name } : {}),
          ...(prepared.url !== undefined ? { url: prepared.url } : {}),
          authSecretId,
          ...(payload.status !== undefined ? { status: payload.status } : {}),
          ...(fresh ? { consecutiveFailures: 0, lastErrorCode: null } : {}),
          revision: sql`${webhookEndpoints.revision} + 1`,
          updatedAt: new Date(),
        })
        .where(
          organizationScope(ctx.organizationId).where(
            webhookEndpoints,
            eq(webhookEndpoints.id, current.id),
          ),
        )
        .returning();
      if (current.authSecretId && current.authSecretId !== authSecretId) {
        await deleteSecret(tx, ctx.organizationId, current.authSecretId);
      }
      ctx.recordChange(endpointUpsert(row!));
      return { id: row!.id, revision: row!.revision };
    },
  });

  const rotate = defineCommand({
    type: AI_COMMANDS.rotateWebhookSecret,
    apiScope: 'settings',
    payload: RotateWebhookSecretPayload,
    storedResult: redactSecret,
    prepare: (ctx) => sealSigning(deps, ctx),
    async handle(ctx, payload, tx, prepared): Promise<WebhookSecretResult> {
      const current = await ownEndpoint(tx, ctx, payload.id, true);
      if (!current) throw new ServerError('not_found', 'No such endpoint');
      const signingSecretId = await insertSecret(tx, prepared.sealed);
      const [row] = await tx
        .update(webhookEndpoints)
        .set({
          signingSecretId,
          revision: sql`${webhookEndpoints.revision} + 1`,
          updatedAt: new Date(),
        })
        .where(
          organizationScope(ctx.organizationId).where(
            webhookEndpoints,
            eq(webhookEndpoints.id, current.id),
          ),
        )
        .returning();
      // The old secret stops signing at once (attempts open the current one).
      await deleteSecret(tx, ctx.organizationId, current.signingSecretId);
      ctx.recordChange(endpointUpsert(row!));
      return { signingSecret: prepared.secret };
    },
  });

  const remove = defineCommand({
    type: AI_COMMANDS.deleteWebhook,
    apiScope: 'settings',
    payload: DeleteWebhookPayload,
    async handle(ctx, payload, tx: Transaction): Promise<{ id: Id<'awh'> }> {
      const current = await ownEndpoint(tx, ctx, payload.id, true);
      if (!current) throw new ServerError('not_found', 'No such endpoint');
      if (await endpointReferenced(tx, ctx.organizationId, current.id)) {
        throw new ServerError('conflict', 'An automation sends to this endpoint', {
          code: 'endpoint_in_use',
        });
      }
      // Its subscription goes with it (the foreign key cascades too; this keeps the feed right).
      for (const change of await deleteEndpointSubscriptions(tx, ctx, current.id)) {
        ctx.recordChange(change);
      }
      await tx
        .delete(webhookEndpoints)
        .where(
          organizationScope(ctx.organizationId).where(
            webhookEndpoints,
            eq(webhookEndpoints.id, current.id),
          ),
        );
      await deleteSecret(tx, ctx.organizationId, current.signingSecretId);
      if (current.authSecretId) await deleteSecret(tx, ctx.organizationId, current.authSecretId);
      ctx.recordChange(endpointDelete(current));
      return { id: current.id };
    },
  });

  return [create, update, rotate, remove];
}
