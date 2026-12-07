// SPDX-License-Identifier: AGPL-3.0-only

// Send-as identity commands (scope `mailbox`, entity `send_as_alias`):
//
// - `mail.send_as_alias.create`: a user-defined identity (address, name, reply-to) for an IMAP
//   mailbox. Gmail aliases come from Gmail's send-as settings and Outlook sends as the primary
//   address only, so their identities are refreshed from the provider (job.ts), never created
//   here. Whether the SMTP server accepts the identity shows at its first send.
// - `mail.send_as_alias.update`: user identities change every field; provider aliases only their
//   default signature (name and reply-to belong to the provider).
// - `mail.send_as_alias.delete`: user identities only, and not while a queued or sending draft
//   uses it. Drafts and mailbox defaults that point at it are detached first (references.ts).
//
// Every query is scoped by organization, and the mailbox must be one the caller owns.
import { organizationScope } from '@cophrase/db';
import {
  COMPOSE_COMMANDS,
  CreateAliasPayload,
  DeleteAliasPayload,
  UpdateAliasPayload,
} from '@cophrase/contracts';
import type { Executor, Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import {
  ServerError,
  defineCommand,
  type CommandContext,
  type CommandDefinition,
  type RequestContext,
} from '@cophrase/server';
import { eq, ne, sql } from 'drizzle-orm';
import type { ComposeDeps } from '../compose.ts';
import { ENTITY, toSendAsAlias, type SendAsAliasRow } from '../mappers.ts';
import { mailboxes, sendAsAliases, signatures } from '../schema.ts';
import { clearDefaultAlias, detachDrafts, idsInSendingDrafts } from './references.ts';
import { bindImportSanitizer } from './sanitizer.ts';

type Owner = Pick<RequestContext, 'userId' | 'organizationId'>;

/** A mailbox the caller owns (not being removed), or null. */
export async function ownMailbox(db: Executor, ctx: Owner, mailboxId: Id<'mbx'>) {
  const [row] = await db
    .select({
      id: mailboxes.id,
      provider: mailboxes.provider,
      address: mailboxes.address,
      organizationId: mailboxes.organizationId,
    })
    .from(mailboxes)
    .where(
      organizationScope(ctx.organizationId).where(
        mailboxes,
        eq(mailboxes.id, mailboxId),
        eq(mailboxes.ownerType, 'user'),
        eq(mailboxes.ownerUserId, ctx.userId),
        ne(mailboxes.status, 'removing'),
      ),
    );
  return row ?? null;
}

/** The alias, locked, when its mailbox is one the caller owns. */
async function ownAlias(tx: Transaction, ctx: Owner, id: Id<'sas'>): Promise<SendAsAliasRow> {
  const [row] = await tx
    .select()
    .from(sendAsAliases)
    .where(organizationScope(ctx.organizationId).where(sendAsAliases, eq(sendAsAliases.id, id)))
    .for('update');
  if (!row || !(await ownMailbox(tx, ctx, row.mailboxId))) {
    throw new ServerError('not_found', 'Identity not found', { id });
  }
  return row;
}

/** Throws unless the signature is the caller's. */
export async function requireOwnSignature(
  db: Executor,
  ctx: Owner,
  signatureId: Id<'sig'>,
): Promise<void> {
  const [row] = await db
    .select({ id: signatures.id })
    .from(signatures)
    .where(
      organizationScope(ctx.organizationId).where(
        signatures,
        eq(signatures.id, signatureId),
        eq(signatures.userId, ctx.userId),
      ),
    );
  if (!row) throw new ServerError('not_found', 'Signature not found', { signatureId });
}

function recordAlias(ctx: CommandContext, row: SendAsAliasRow) {
  const alias = toSendAsAlias(row);
  ctx.recordChange({
    scopeType: 'mailbox',
    scopeId: row.mailboxId,
    entity: ENTITY.sendAsAlias,
    entityId: row.id,
    op: 'upsert',
    revision: row.revision,
    data: alias,
  });
  return alias;
}

const createAlias = defineCommand({
  type: COMPOSE_COMMANDS.createAlias,
  apiScope: 'settings',
  payload: CreateAliasPayload,
  async handle(ctx, payload, tx) {
    const mailbox = await ownMailbox(tx, ctx, payload.mailboxId);
    if (!mailbox)
      throw new ServerError('not_found', 'Mailbox not found', { id: payload.mailboxId });
    if (mailbox.provider !== 'imap') {
      throw new ServerError(
        'bad_request',
        'This mailbox’s identities come from the provider; add them there',
        { provider: mailbox.provider },
      );
    }
    const address = payload.address.trim();
    const [taken] = await tx
      .select({ id: sendAsAliases.id })
      .from(sendAsAliases)
      .where(
        organizationScope(ctx.organizationId).where(
          sendAsAliases,
          sql`(${sendAsAliases.id} = ${payload.id} or (${sendAsAliases.mailboxId} = ${mailbox.id}
            and lower(${sendAsAliases.address}) = ${address.toLowerCase()}))`,
        ),
      );
    if (taken) {
      throw new ServerError(
        'conflict',
        taken.id === payload.id ? 'Identity id unavailable' : 'This address is already an identity',
      );
    }
    if (address.toLowerCase() === mailbox.address.toLowerCase()) {
      throw new ServerError('conflict', 'This is the mailbox’s own address');
    }
    const [row] = await tx
      .insert(sendAsAliases)
      .values(
        organizationScope(ctx.organizationId).values({
          id: payload.id,
          mailboxId: mailbox.id,
          address,
          displayName: payload.displayName?.trim() || null,
          replyTo: payload.replyTo?.trim() || null,
          isPrimary: false,
          isDefault: false,
          source: 'user',
          verified: false,
          revision: 1,
        }),
      )
      .returning();
    return recordAlias(ctx, row!);
  },
});

const updateAlias = defineCommand({
  type: COMPOSE_COMMANDS.updateAlias,
  apiScope: 'settings',
  payload: UpdateAliasPayload,
  async handle(ctx, payload, tx) {
    const current = await ownAlias(tx, ctx, payload.id);
    if (
      current.source === 'provider' &&
      (payload.displayName !== undefined || payload.replyTo !== undefined)
    ) {
      throw new ServerError(
        'bad_request',
        'The name and reply-to of a provider alias change at the provider',
      );
    }
    if (payload.defaultSignatureId) await requireOwnSignature(tx, ctx, payload.defaultSignatureId);
    const next = {
      displayName:
        payload.displayName !== undefined
          ? payload.displayName?.trim() || null
          : current.displayName,
      replyTo: payload.replyTo !== undefined ? payload.replyTo?.trim() || null : current.replyTo,
      defaultSignatureId:
        payload.defaultSignatureId !== undefined
          ? payload.defaultSignatureId
          : current.defaultSignatureId,
    };
    if (
      next.displayName === current.displayName &&
      next.replyTo === current.replyTo &&
      next.defaultSignatureId === current.defaultSignatureId
    ) {
      return toSendAsAlias(current);
    }
    const [row] = await tx
      .update(sendAsAliases)
      .set({ ...next, revision: current.revision + 1, updatedAt: sql`now()` })
      .where(organizationScope(ctx).where(sendAsAliases, eq(sendAsAliases.id, current.id)))
      .returning();
    return recordAlias(ctx, row!);
  },
});

const deleteAlias = defineCommand({
  type: COMPOSE_COMMANDS.deleteAlias,
  apiScope: 'settings',
  payload: DeleteAliasPayload,
  async handle(ctx, payload, tx) {
    const current = await ownAlias(tx, ctx, payload.id);
    if (current.source === 'provider') {
      throw new ServerError('bad_request', 'Provider aliases are removed at the provider');
    }
    const busy = await idsInSendingDrafts(tx, ctx.organizationId, 'alias', [current.id]);
    if (busy.size > 0) {
      throw new ServerError('conflict', 'A message being sent uses this identity', {
        id: current.id,
      });
    }
    const record = (change: Parameters<CommandContext['recordChange']>[0]) =>
      ctx.recordChange(change);
    await detachDrafts(tx, ctx.organizationId, 'alias', [current.id], record);
    await clearDefaultAlias(tx, ctx.organizationId, [current.id], record);
    await tx
      .delete(sendAsAliases)
      .where(organizationScope(ctx).where(sendAsAliases, eq(sendAsAliases.id, current.id)));
    ctx.recordChange({
      scopeType: 'mailbox',
      scopeId: current.mailboxId,
      entity: ENTITY.sendAsAlias,
      entityId: current.id,
      op: 'delete',
      revision: current.revision + 1,
    });
    return { id: current.id };
  },
});

export function identityCommands(deps: ComposeDeps): CommandDefinition[] {
  // The refresh job imports provider signatures with the module's sanitizer (sanitizer.ts).
  if (deps.options.sync && deps.options.sanitize) {
    bindImportSanitizer(deps.options.sync.engine, deps.options.sanitize);
  }
  return [createAlias, updateAlias, deleteAlias];
}
