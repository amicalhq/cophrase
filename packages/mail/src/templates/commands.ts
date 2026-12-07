// SPDX-License-Identifier: AGPL-3.0-only

// Template commands (entity `template`): `mail.template.create`, `update`, `delete`. A template
// is a subject and rich body with `{{variables}}` (TEMPLATE_VARIABLES) and optional attachments
// as owned blobs. Private templates live in the author's `user` scope; shared ones
// (`visibility: organization`, only where the host turns on `templateSharing`) in the
// organization's, where every member reads them and only the author changes them. A visibility
// change moves the template between the two scopes: a delete in one, an upsert in the other.
//
// Unknown variables are refused at save: they could never resolve and would block every send
// that uses the template. Values are filled in when a draft is made from it (fill.ts), escaped.
import { organizationScope, idInUse } from '@cophrase/db';
import {
  COMPOSE_COMMANDS,
  CreateTemplatePayload,
  DeleteTemplatePayload,
  UpdateTemplatePayload,
  templateVariables,
} from '@cophrase/contracts';
import type { Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import {
  ServerError,
  defineCommand,
  requirePersonCaller,
  type CommandContext,
  type CommandDefinition,
} from '@cophrase/server';
import { count, eq, sql } from 'drizzle-orm';
import type { ComposeDeps } from '../compose.ts';
import { ENTITY, toTemplate, type TemplateRow } from '../mappers.ts';
import { templates } from '../schema.ts';
import { unsafeTemplateVariables } from '../quote/imported.ts';
import { storeAttachments } from '../signatures/attachments.ts';
import { docAttributeVariables } from './fill.ts';

/** Templates one user may author. */
export const MAX_TEMPLATES = 500;

type Visibility = TemplateRow['visibility'];

function scopeOf(ctx: CommandContext, visibility: Visibility) {
  return visibility === 'organization'
    ? { scopeType: 'organization' as const, scopeId: ctx.organizationId }
    : { scopeType: 'user' as const, scopeId: ctx.userId };
}

function checkVisibility(deps: ComposeDeps, visibility: Visibility): void {
  if (visibility === 'organization' && !deps.options.templateSharing) {
    throw new ServerError('bad_request', 'Sharing templates is not available here');
  }
}

/** What every member sees is a person's to write, never a token caller's. */
function checkShared(ctx: CommandContext, ...visibilities: Visibility[]): void {
  if (visibilities.includes('organization')) requirePersonCaller(ctx);
}

function checkVariables(body: {
  subject: string;
  html: string;
  text: string;
  doc: Record<string, unknown> | null;
}): void {
  const { unknown } = templateVariables([body.subject, body.html, body.text].join('\n'));
  if (unknown.length > 0) {
    throw new ServerError('bad_request', `Unknown variable: {{${unknown[0]}}}`, {
      unknown: unknown.slice(0, 20),
    });
  }
  // Variables inside tags or editor attributes (a link's address, an image source) are never
  // filled, so they would block every send.
  const unsafe = [
    ...new Set([...unsafeTemplateVariables(body.html), ...docAttributeVariables(body.doc)]),
  ];
  if (unsafe.length > 0) {
    throw new ServerError('bad_request', `Variables work only in text: {{${unsafe[0]}}}`, {
      inAttributes: unsafe.slice(0, 20),
    });
  }
}

/** The caller's own template, locked. */
async function ownTemplate(
  tx: Transaction,
  ctx: CommandContext,
  id: Id<'tpl'>,
): Promise<TemplateRow> {
  const [row] = await tx
    .select()
    .from(templates)
    .where(organizationScope(ctx.organizationId).where(templates, eq(templates.id, id)))
    .for('update');
  if (!row || (row.userId !== ctx.userId && row.visibility !== 'organization')) {
    throw new ServerError('not_found', 'Template not found', { id });
  }
  if (row.userId !== ctx.userId) {
    throw new ServerError('forbidden', 'Only the author changes a shared template', { id });
  }
  return row;
}

function recordTemplate(ctx: CommandContext, row: TemplateRow) {
  const template = toTemplate(row);
  ctx.recordChange({
    ...scopeOf(ctx, row.visibility),
    entity: ENTITY.template,
    entityId: row.id,
    op: 'upsert',
    revision: row.revision,
    data: template,
  });
  return template;
}

export function templateCommands(deps: ComposeDeps): CommandDefinition[] {
  const owner = (ctx: CommandContext) => ({
    organizationId: ctx.organizationId,
    userId: ctx.userId,
  });

  const create = defineCommand({
    type: COMPOSE_COMMANDS.createTemplate,
    apiScope: 'settings',
    payload: CreateTemplatePayload,
    async handle(ctx, payload, tx) {
      const visibility = payload.visibility ?? 'private';
      checkVisibility(deps, visibility);
      checkShared(ctx, visibility);
      checkVariables({ subject: payload.subject ?? '', ...payload.body });
      const existing = await idInUse(tx, templates, payload.id);
      if (existing) throw new ServerError('conflict', 'Template id unavailable');
      const [mine] = await tx
        .select({ n: count() })
        .from(templates)
        .where(
          organizationScope(ctx.organizationId).where(templates, eq(templates.userId, ctx.userId)),
        );
      if ((mine?.n ?? 0) >= MAX_TEMPLATES) {
        throw new ServerError('bad_request', `At most ${MAX_TEMPLATES} templates`);
      }
      const attachments = await storeAttachments(
        tx,
        deps.options.blobs,
        owner(ctx),
        payload.attachments ?? [],
        { inlineOnly: false },
      );
      const [row] = await tx
        .insert(templates)
        .values(
          organizationScope(ctx.organizationId).values({
            id: payload.id,
            userId: ctx.userId,
            visibility,
            name: payload.name.trim() || 'Template',
            subject: payload.subject ?? '',
            doc: payload.body.doc,
            html: payload.body.html,
            attachments,
            revision: 1,
          }),
        )
        .returning();
      return recordTemplate(ctx, row!);
    },
  });

  const update = defineCommand({
    type: COMPOSE_COMMANDS.updateTemplate,
    apiScope: 'settings',
    payload: UpdateTemplatePayload,
    async handle(ctx, payload, tx) {
      const current = await ownTemplate(tx, ctx, payload.id);
      const visibility = payload.visibility ?? current.visibility;
      if (payload.visibility) checkVisibility(deps, payload.visibility);
      checkShared(ctx, visibility, current.visibility);
      if (payload.subject !== undefined || payload.body !== undefined) {
        checkVariables({
          subject: payload.subject ?? current.subject,
          html: payload.body?.html ?? current.html,
          text: payload.body?.text ?? '',
          doc: payload.body ? payload.body.doc : (current.doc as Record<string, unknown> | null),
        });
      }
      if (
        payload.name === undefined &&
        payload.subject === undefined &&
        payload.body === undefined &&
        payload.attachments === undefined &&
        visibility === current.visibility
      ) {
        return toTemplate(current);
      }
      const attachments =
        payload.attachments !== undefined
          ? await storeAttachments(tx, deps.options.blobs, owner(ctx), payload.attachments, {
              inlineOnly: false,
            })
          : undefined;
      // A move between scopes is a delete in the old one and an upsert in the new one; clients
      // following both apply an upsert only above the delete's revision.
      const moved = visibility !== current.visibility;
      const revision = current.revision + (moved ? 2 : 1);
      const [row] = await tx
        .update(templates)
        .set({
          ...(payload.name !== undefined ? { name: payload.name.trim() || current.name } : {}),
          ...(payload.subject !== undefined ? { subject: payload.subject } : {}),
          ...(payload.body ? { doc: payload.body.doc, html: payload.body.html } : {}),
          ...(attachments ? { attachments } : {}),
          visibility,
          revision,
          updatedAt: sql`now()`,
        })
        .where(organizationScope(ctx).where(templates, eq(templates.id, current.id)))
        .returning();
      if (moved) {
        ctx.recordChange({
          ...scopeOf(ctx, current.visibility),
          entity: ENTITY.template,
          entityId: current.id,
          op: 'delete',
          revision: current.revision + 1,
        });
      }
      return recordTemplate(ctx, row!);
    },
  });

  const remove = defineCommand({
    type: COMPOSE_COMMANDS.deleteTemplate,
    apiScope: 'settings',
    payload: DeleteTemplatePayload,
    async handle(ctx, payload, tx) {
      const current = await ownTemplate(tx, ctx, payload.id);
      checkShared(ctx, current.visibility);
      await tx
        .delete(templates)
        .where(organizationScope(ctx).where(templates, eq(templates.id, current.id)));
      ctx.recordChange({
        ...scopeOf(ctx, current.visibility),
        entity: ENTITY.template,
        entityId: current.id,
        op: 'delete',
        revision: current.revision + 1,
      });
      return { id: current.id };
    },
  });

  return [create, update, remove];
}
