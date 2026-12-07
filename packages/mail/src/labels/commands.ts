// SPDX-License-Identifier: AGPL-3.0-only

// `mail.label.create`, `.update` and `.delete`: app labels (plain, filter or AI), owned by the
// caller (scope `user`). Provider labels are refused `forbidden`: their names and memberships
// belong to the provider. At most `MAX_AI_LABELS` AI labels are active for one owner (their own
// plus the organization's), and their questions stay within `CLASSIFY_QUESTION_TOKENS`, so one
// classify call per email always fits; a label past either is refused (`conflict`, with a code).
// Deleting a label removes its memberships in chunks and recomputes the threads that carried
// it; a view naming it then matches nothing. The recompute runs in the delete's transaction, in
// batches of 100 threads: the work is bounded by the threads carrying the label, and the mail
// module registers jobs only when sync is composed, so a follow-up job would not run everywhere.
// `syncToProvider` mirrors the label to the owner's Gmail mailboxes as `AI/<name>`
// (src/mirrors/toggle.ts); a label's entity carries its mirrors' state.
import { organizationScope, idInUse } from '@cophrase/db';
import {
  CLASSIFY_QUESTION_TOKENS,
  classifyQuestionTokens,
  CreateLabelPayload,
  DeleteLabelPayload,
  MAIL_COMMANDS,
  MAX_AI_LABELS,
  MAX_LABEL_EXAMPLES,
  UpdateLabelPayload,
  type Label,
  type LabelDefinition,
  type LabelExample,
} from '@cophrase/contracts';
import type { Executor, Transaction, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { ServerError, defineCommand, type CommandContext } from '@cophrase/server';
import { and, eq, inArray, ne, or, sql } from 'drizzle-orm';
import { accessibleMailboxes } from '../access.ts';
import { ChangeBuffer } from '../change-buffer.ts';
import { ENTITY, toLabel } from '../mappers.ts';
import { loadMirrorSummaries } from '../mirrors/state.ts';
import { applyMirrorChange } from '../mirrors/toggle.ts';
import { labels, messageLabels, threadLabels } from '../schema.ts';
import { recomputeThreads, rowsOf } from '../threads.ts';

type LabelRow = typeof labels.$inferSelect;

/** Memberships deleted per statement when a label goes. */
const DELETE_CHUNK = 1_000;
/** Threads recomputed per batch after a delete. */
const RECOMPUTE_CHUNK = 100;

function scopeOf(row: LabelRow): { scopeType: 'user' | 'organization'; scopeId: string } {
  return { scopeType: row.ownerType === 'user' ? 'user' : 'organization', scopeId: row.ownerId };
}

/** The label entity with its mirrors. */
export async function labelWithMirrors(db: Executor, row: LabelRow): Promise<Label> {
  if (row.source !== 'app' || !row.syncToProvider) return toLabel(row);
  return toLabel(row, (await loadMirrorSummaries(db, [row.id])).get(row.id));
}

function record(
  ctx: Pick<CommandContext, 'recordChange'>,
  row: LabelRow,
  op: 'upsert' | 'delete' = 'upsert',
  data?: Label,
): void {
  ctx.recordChange({
    ...scopeOf(row),
    entity: ENTITY.label,
    entityId: row.id,
    op,
    revision: row.revision,
    ...(op === 'upsert' ? { data: data ?? toLabel(row) } : {}),
  });
}

/** Active AI labels the user's mail is asked about: their own and the organization's. */
export async function countAiLabels(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  except?: Id<'lbl'>,
): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(labels)
    .where(
      organizationScope(ctx.organizationId).where(
        labels,
        eq(labels.source, 'app'),
        sql`${labels.definition} ->> 'kind' = 'ai'`,
        or(
          and(eq(labels.ownerType, 'user'), eq(labels.ownerId, ctx.userId)),
          and(eq(labels.ownerType, 'organization'), eq(labels.ownerId, ctx.organizationId)),
        ),
        except ? ne(labels.id, except) : undefined,
      ),
    );
  return Number(row?.count ?? 0);
}

/**
 * Refuses an AI label that would make the owner's question set unanswerable in one classify
 * call: the 31st AI label (`code: 'ai_label_limit'`), or questions over
 * `CLASSIFY_QUESTION_TOKENS` with every example dropped (`code: 'classify_request_too_large'`).
 */
async function refuseOverLimit(
  tx: Transaction,
  ctx: CommandContext,
  label: { name: string; definition: LabelDefinition | null | undefined },
  options: { except?: Id<'lbl'>; countCheck: boolean },
): Promise<void> {
  const { definition } = label;
  if (definition?.kind !== 'ai') return;
  // Serializes AI label changes per user, so two creates cannot both take the 30th place.
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`ai-labels:${ctx.userId}`}, 0))`,
  );
  if (options.countCheck && (await countAiLabels(tx, ctx, options.except)) >= MAX_AI_LABELS) {
    throw new ServerError('conflict', `At most ${MAX_AI_LABELS} AI labels can be active`, {
      limit: MAX_AI_LABELS,
      code: 'ai_label_limit',
    });
  }
  const others = await tx
    .select({ name: labels.name, definition: labels.definition })
    .from(labels)
    .where(
      organizationScope(ctx.organizationId).where(
        labels,
        eq(labels.source, 'app'),
        sql`${labels.definition} ->> 'kind' = 'ai'`,
        or(
          and(eq(labels.ownerType, 'user'), eq(labels.ownerId, ctx.userId)),
          and(eq(labels.ownerType, 'organization'), eq(labels.ownerId, ctx.organizationId)),
        ),
        options.except ? ne(labels.id, options.except) : undefined,
      ),
    );
  const questions = [
    ...others.flatMap((other) =>
      other.definition?.kind === 'ai'
        ? [{ name: other.name, instruction: other.definition.instruction }]
        : [],
    ),
    { name: label.name, instruction: definition.instruction },
  ];
  if (classifyQuestionTokens(questions) > CLASSIFY_QUESTION_TOKENS) {
    throw new ServerError('conflict', 'The AI labels would not fit one classify request', {
      code: 'classify_request_too_large',
      limit: CLASSIFY_QUESTION_TOKENS,
    });
  }
}

/**
 * The caller's own app label, locked. Provider labels are `forbidden`; another user's private
 * label and unknown ids are `not_found` (the same answer, so ids reveal nothing). Organization
 * labels are shared: no member edits them through these commands.
 */
async function lockOwnLabel(tx: Transaction, ctx: CommandContext, id: Id<'lbl'>) {
  const [row] = await tx
    .select()
    .from(labels)
    .where(organizationScope(ctx.organizationId).where(labels, eq(labels.id, id)))
    .for('update');
  if (!row) throw new ServerError('not_found', 'Label not found', { id });
  if (row.source === 'provider') {
    throw new ServerError('forbidden', 'Provider labels are managed by the provider', { id });
  }
  if (row.ownerType === 'organization') {
    throw new ServerError('forbidden', 'Organization labels cannot be changed here', { id });
  }
  if (row.ownerId !== ctx.userId) throw new ServerError('not_found', 'Label not found', { id });
  return row;
}

/**
 * Refuses a filter definition naming a label the caller cannot use: every `label` condition must
 * name one of their own or the organization's app labels, or a provider label of a mailbox they
 * can read, and never the label being saved. Unknown and unusable ids get the same `not_found`
 * (no existence oracle). The same rule as an automation's label step.
 */
async function refuseUnusableLabelRefs(
  tx: Transaction,
  ctx: CommandContext,
  definition: LabelDefinition | null,
  self: Id<'lbl'>,
): Promise<void> {
  if (definition?.kind !== 'filter') return;
  const ids = [
    ...new Set(
      definition.match.flatMap((condition) =>
        condition.kind === 'label' ? [condition.labelId] : [],
      ),
    ),
  ];
  if (ids.length === 0) return;
  const rows = await tx
    .select({
      id: labels.id,
      source: labels.source,
      ownerType: labels.ownerType,
      ownerId: labels.ownerId,
      mailboxId: labels.mailboxId,
    })
    .from(labels)
    .where(organizationScope(ctx.organizationId).where(labels, inArray(labels.id, ids)));
  const byId = new Map(rows.map((row) => [row.id, row]));
  const readable = rows.some((row) => row.source === 'provider')
    ? new Set((await accessibleMailboxes(ctx, tx, { right: 'draft' })).map((mailbox) => mailbox.id))
    : new Set<Id<'mbx'>>();
  for (const id of ids) {
    const row = byId.get(id);
    const usable =
      id !== self &&
      row !== undefined &&
      (row.source === 'provider'
        ? row.mailboxId !== null && readable.has(row.mailboxId)
        : (row.ownerType === 'user' && row.ownerId === ctx.userId) ||
          (row.ownerType === 'organization' && row.ownerId === ctx.organizationId));
    if (!usable) throw new ServerError('not_found', 'Label not found', { labelId: id });
  }
}

/** Keeps the newest `MAX_LABEL_EXAMPLES` examples (oldest dropped first). */
function boundExamples(definition: LabelDefinition | null): LabelDefinition | null {
  if (definition?.kind !== 'ai' || definition.examples.length <= MAX_LABEL_EXAMPLES) {
    return definition;
  }
  const examples = [...definition.examples]
    .sort((a, b) => a.addedAt.localeCompare(b.addedAt))
    .slice(-MAX_LABEL_EXAMPLES);
  return { ...definition, examples };
}

export const createLabel = defineCommand({
  type: MAIL_COMMANDS.createLabel,
  apiScope: ['settings', 'read', 'triage'],
  payload: CreateLabelPayload,
  async handle(ctx, payload, tx): Promise<Label> {
    const existing = await idInUse(tx, labels, payload.id);
    // The same answer whoever owns the id.
    if (existing) throw new ServerError('conflict', 'Label id unavailable');
    const definition = boundExamples(payload.definition ?? null);
    await refuseUnusableLabelRefs(tx, ctx, definition, payload.id);
    await refuseOverLimit(tx, ctx, { name: payload.name, definition }, { countCheck: true });
    const [row] = await tx
      .insert(labels)
      .values(
        organizationScope(ctx.organizationId).values({
          id: payload.id,
          ownerType: 'user',
          ownerId: ctx.userId,
          mailboxId: null,
          source: 'app',
          type: 'user',
          name: payload.name,
          color: payload.color?.toLowerCase() ?? null,
          definition,
          revision: 1,
        }),
      )
      .returning();
    record(ctx, row!);
    return toLabel(row!);
  },
});

export const updateLabel = defineCommand({
  type: MAIL_COMMANDS.updateLabel,
  apiScope: ['settings', 'read', 'triage'],
  payload: UpdateLabelPayload,
  async handle(ctx, payload, tx): Promise<Label> {
    const current = await lockOwnLabel(tx, ctx, payload.id);
    const definition =
      payload.definition !== undefined
        ? boundExamples(payload.definition)
        : (current.definition ?? null);
    if (payload.definition !== undefined) {
      await refuseUnusableLabelRefs(tx, ctx, definition, current.id);
    }
    await refuseOverLimit(
      tx,
      ctx,
      { name: payload.name ?? current.name, definition },
      { except: current.id, countCheck: current.definition?.kind !== 'ai' },
    );
    const [row] = await tx
      .update(labels)
      .set({
        name: payload.name ?? current.name,
        color: payload.color !== undefined ? (payload.color?.toLowerCase() ?? null) : current.color,
        definition,
        syncToProvider: payload.syncToProvider ?? current.syncToProvider,
        revision: current.revision + 1,
        updatedAt: sql`now()`,
      })
      .where(organizationScope(ctx).where(labels, eq(labels.id, current.id)))
      .returning();
    await applyMirrorChange(tx, current, row!);
    const data = await labelWithMirrors(tx, row!);
    record(ctx, row!, 'upsert', data);
    return data;
  },
});

export const deleteLabel = defineCommand({
  type: MAIL_COMMANDS.deleteLabel,
  apiScope: 'settings',
  payload: DeleteLabelPayload,
  async handle(ctx, payload, tx): Promise<{ id: Id<'lbl'> }> {
    const current = await lockOwnLabel(tx, ctx, payload.id);
    const threadIds = (
      await tx
        .selectDistinct({ id: threadLabels.threadId })
        .from(threadLabels)
        .where(organizationScope(ctx).where(threadLabels, eq(threadLabels.labelId, current.id)))
    ).map((row) => row.id);
    // Memberships in chunks (the label row's cascade would do it in one long statement).
    for (;;) {
      const removed = rowsOf<{ message_id: string }>(
        await tx.execute(sql`
          delete from ${messageLabels}
           where ${messageLabels.labelId} = ${current.id}
             and ${messageLabels.messageId} in (
               select ${messageLabels.messageId} from ${messageLabels}
                where ${messageLabels.labelId} = ${current.id} limit ${DELETE_CHUNK})
          returning ${messageLabels.messageId}`),
      );
      if (removed.length < DELETE_CHUNK) break;
    }
    // Assignments, thread labels and cached answers go with the row (foreign-key cascade).
    await tx.delete(labels).where(organizationScope(ctx).where(labels, eq(labels.id, current.id)));
    const changes = new ChangeBuffer(ctx.organizationId, ctx.actor);
    for (let index = 0; index < threadIds.length; index += RECOMPUTE_CHUNK) {
      await recomputeThreads(tx, changes, threadIds.slice(index, index + RECOMPUTE_CHUNK));
    }
    changes.drainTo(ctx.recordChange);
    record(ctx, { ...current, revision: current.revision + 1 }, 'delete');
    return { id: current.id };
  },
});

export const labelCommands = [createLabel, updateLabel, deleteLabel];

/** Why `addLabelExample` added nothing. */
export type AddExampleRefusal =
  /** Unknown, another user's private label, or not an AI label. */
  | 'not_found'
  /**
   * An organization label: an example copied from one user's mail would be shared with every
   * member (and sent to the model with their mail), so Teach never writes one; examples on an
   * organization label are set explicitly through `mail.label.update` by whoever may edit it.
   */
  | 'organization_label';

/**
 * Adds a corrected message to one of the user's own AI labels (`ai.label.teach`): an example for
 * the same message replaces the earlier one, and the newest `MAX_LABEL_EXAMPLES` are kept.
 * Records the label change through `recordChange`. Organization labels are refused.
 */
export async function addLabelExample(
  tx: Transaction,
  ctx: Pick<CommandContext, 'organizationId' | 'userId' | 'recordChange'>,
  labelId: Id<'lbl'>,
  example: LabelExample,
): Promise<{ ok: true; label: Label } | { ok: false; reason: AddExampleRefusal }> {
  const [current] = await tx
    .select()
    .from(labels)
    .where(
      organizationScope(ctx.organizationId).where(
        labels,
        eq(labels.id, labelId),
        eq(labels.source, 'app'),
      ),
    )
    .for('update');
  if (
    current?.ownerType === 'organization' &&
    current.ownerId === ctx.organizationId &&
    current.definition?.kind === 'ai'
  ) {
    return { ok: false, reason: 'organization_label' };
  }
  if (
    !current ||
    current.ownerType !== 'user' ||
    current.ownerId !== ctx.userId ||
    current.definition?.kind !== 'ai'
  ) {
    return { ok: false, reason: 'not_found' };
  }
  const sameMessage = (other: LabelExample) =>
    other.ref.mailboxId === example.ref.mailboxId &&
    other.ref.providerMessageId === example.ref.providerMessageId;
  const definition = boundExamples({
    ...current.definition,
    examples: [...current.definition.examples.filter((other) => !sameMessage(other)), example],
  });
  const [row] = await tx
    .update(labels)
    .set({ definition, revision: current.revision + 1, updatedAt: sql`now()` })
    .where(organizationScope(ctx).where(labels, eq(labels.id, current.id)))
    .returning();
  const data = await labelWithMirrors(tx, row!);
  record(ctx, row!, 'upsert', data);
  return { ok: true, label: data };
}
