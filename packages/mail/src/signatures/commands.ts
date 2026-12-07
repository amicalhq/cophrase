// SPDX-License-Identifier: AGPL-3.0-only

// Signature commands (scope `user`, entity `signature`): `mail.signature.create`, `update`,
// `delete`. A signature is rich HTML from the editor with its images as owned blobs
// (attachments.ts); the HTML is stored as the editor produced it and cleaned by the outgoing
// profile at every send (src/quote/outgoing.ts), so nothing here trusts it. Signatures imported
// from a provider (Gmail send-as, src/identities/job.ts) are read-only: they change at the
// provider and come back with the next refresh.
//
// Deleting a signature detaches it from aliases (their default) and drafts first, and is
// refused while a queued or sending draft uses it.
import { organizationScope, idInUse } from '@cophrase/db';
import {
  COMPOSE_COMMANDS,
  CreateSignaturePayload,
  DeleteSignaturePayload,
  UpdateSignaturePayload,
} from '@cophrase/contracts';
import type { Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import {
  ServerError,
  defineCommand,
  type CommandContext,
  type CommandDefinition,
} from '@cophrase/server';
import { count, eq, sql } from 'drizzle-orm';
import type { ComposeDeps } from '../compose.ts';
import {
  clearDefaultSignature,
  detachDrafts,
  idsInSendingDrafts,
} from '../identities/references.ts';
import { ENTITY, toSignature, type SignatureRow } from '../mappers.ts';
import { signatures } from '../schema.ts';
import { storeAttachments } from './attachments.ts';

/** Signatures one user may keep (their own; imported ones do not count). */
export const MAX_SIGNATURES = 100;

async function ownSignature(
  tx: Transaction,
  ctx: CommandContext,
  id: Id<'sig'>,
): Promise<SignatureRow> {
  const [row] = await tx
    .select()
    .from(signatures)
    .where(
      organizationScope(ctx.organizationId).where(
        signatures,
        eq(signatures.id, id),
        eq(signatures.userId, ctx.userId),
      ),
    )
    .for('update');
  if (!row) throw new ServerError('not_found', 'Signature not found', { id });
  return row;
}

function readOnly(row: SignatureRow): void {
  if (row.source === 'provider') {
    throw new ServerError('bad_request', 'Imported signatures change at the provider', {
      id: row.id,
    });
  }
}

function recordSignature(ctx: CommandContext, row: SignatureRow) {
  const signature = toSignature(row);
  ctx.recordChange({
    scopeType: 'user',
    scopeId: ctx.userId,
    entity: ENTITY.signature,
    entityId: row.id,
    op: 'upsert',
    revision: row.revision,
    data: signature,
  });
  return signature;
}

export function signatureCommands(deps: ComposeDeps): CommandDefinition[] {
  const owner = (ctx: CommandContext) => ({
    organizationId: ctx.organizationId,
    userId: ctx.userId,
  });

  const create = defineCommand({
    type: COMPOSE_COMMANDS.createSignature,
    apiScope: 'settings',
    payload: CreateSignaturePayload,
    async handle(ctx, payload, tx) {
      const existing = await idInUse(tx, signatures, payload.id);
      if (existing) throw new ServerError('conflict', 'Signature id unavailable');
      const [mine] = await tx
        .select({ n: count() })
        .from(signatures)
        .where(
          organizationScope(ctx.organizationId).where(
            signatures,
            eq(signatures.userId, ctx.userId),
            eq(signatures.source, 'user'),
          ),
        );
      if ((mine?.n ?? 0) >= MAX_SIGNATURES) {
        throw new ServerError('bad_request', `At most ${MAX_SIGNATURES} signatures`);
      }
      const attachments = await storeAttachments(
        tx,
        deps.options.blobs,
        owner(ctx),
        payload.attachments ?? [],
        { inlineOnly: true },
      );
      const [row] = await tx
        .insert(signatures)
        .values(
          organizationScope(ctx.organizationId).values({
            id: payload.id,
            userId: ctx.userId,
            name: payload.name.trim() || 'Signature',
            source: 'user',
            doc: payload.body.doc,
            html: payload.body.html,
            attachments,
            revision: 1,
          }),
        )
        .returning();
      return recordSignature(ctx, row!);
    },
  });

  const update = defineCommand({
    type: COMPOSE_COMMANDS.updateSignature,
    apiScope: 'settings',
    payload: UpdateSignaturePayload,
    async handle(ctx, payload, tx) {
      const current = await ownSignature(tx, ctx, payload.id);
      readOnly(current);
      if (
        payload.name === undefined &&
        payload.body === undefined &&
        payload.attachments === undefined
      ) {
        return toSignature(current);
      }
      const attachments =
        payload.attachments !== undefined
          ? await storeAttachments(tx, deps.options.blobs, owner(ctx), payload.attachments, {
              inlineOnly: true,
            })
          : undefined;
      const [row] = await tx
        .update(signatures)
        .set({
          ...(payload.name !== undefined ? { name: payload.name.trim() || current.name } : {}),
          ...(payload.body ? { doc: payload.body.doc, html: payload.body.html } : {}),
          ...(attachments ? { attachments } : {}),
          revision: current.revision + 1,
          updatedAt: sql`now()`,
        })
        .where(organizationScope(ctx).where(signatures, eq(signatures.id, current.id)))
        .returning();
      return recordSignature(ctx, row!);
    },
  });

  const remove = defineCommand({
    type: COMPOSE_COMMANDS.deleteSignature,
    apiScope: 'settings',
    payload: DeleteSignaturePayload,
    async handle(ctx, payload, tx) {
      const current = await ownSignature(tx, ctx, payload.id);
      readOnly(current);
      const busy = await idsInSendingDrafts(tx, ctx.organizationId, 'signature', [current.id]);
      if (busy.size > 0) {
        throw new ServerError('conflict', 'A message being sent uses this signature', {
          id: current.id,
        });
      }
      const record = (change: Parameters<CommandContext['recordChange']>[0]) =>
        ctx.recordChange(change);
      await detachDrafts(tx, ctx.organizationId, 'signature', [current.id], record);
      await clearDefaultSignature(tx, ctx.organizationId, [current.id], record);
      await tx
        .delete(signatures)
        .where(organizationScope(ctx).where(signatures, eq(signatures.id, current.id)));
      ctx.recordChange({
        scopeType: 'user',
        scopeId: ctx.userId,
        entity: ENTITY.signature,
        entityId: current.id,
        op: 'delete',
        revision: current.revision + 1,
      });
      return { id: current.id };
    },
  });

  return [create, update, remove];
}
