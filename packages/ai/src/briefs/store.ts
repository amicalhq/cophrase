// SPDX-License-Identifier: AGPL-3.0-only

// `ai.ai_briefs` rows (entity `ai_brief`, scope `user`), `ai.brief.mark_read`, and storing a
// brief with its one `ai_brief` notification. Content is sanitized before it is stored. Two kinds:
// `daily` (the daily brief, the default) and `meeting_prep` (a prep note for one event instance,
// with its `eventRef`); the database checks that exactly meeting prep carries an event.
import {
  AI_COMMANDS,
  AI_ENTITIES,
  AiBrief,
  MarkBriefsReadPayload,
  type BriefKind,
  type Citation,
  type EventInstanceRef,
} from '@cophrase/contracts';
import {
  appendChanges,
  type Executor,
  type NewChange,
  type Transaction,
  organizationScope,
  type ScopeOrganizationId,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import {
  createNotificationIn,
  defineCommand,
  defineEntity,
  type SnapshotPage,
} from '@cophrase/server';
import { and, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { AiDeps } from '../contribution.ts';
import { AI_SYSTEM_ACTOR } from '../providers/repository.ts';
import { aiBriefs } from '../schema.ts';
import { stableId } from '../skills/output.ts';
import { sanitizeBriefMarkdown } from './sanitize.ts';

type BriefRow = typeof aiBriefs.$inferSelect;

export function toAiBrief(row: BriefRow): AiBrief {
  return {
    id: row.id,
    kind: row.kind,
    eventRef: row.eventRef ?? null,
    ruleId: row.ruleId,
    runId: row.runId,
    periodStart: row.periodStart.toISOString(),
    periodEnd: row.periodEnd.toISOString(),
    content: row.content,
    citations: row.citations,
    readAt: row.readAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    revision: row.revision,
  };
}

function briefUpsert(row: BriefRow): Omit<NewChange, 'actor'> {
  return {
    scopeType: 'user',
    scopeId: row.userId,
    entity: AI_ENTITIES.aiBrief,
    entityId: row.id,
    op: 'upsert',
    revision: row.revision,
    data: toAiBrief(row),
  };
}

export interface NewBrief {
  /** The brief's run's workspace (the brief job's own). */
  organizationId: ScopeOrganizationId;
  userId: Id<'usr'>;
  /** Default `daily`. */
  kind?: BriefKind;
  /** `meeting_prep` only (required there): the event instance it prepares. */
  eventRef?: EventInstanceRef | null;
  runId: Id<'run'>;
  ruleId: Id<'rul'> | null;
  periodStart: Date;
  periodEnd: Date;
  /** Model output; sanitized here. */
  content: string;
  citations: Citation[];
}

/** The brief id of a run (one brief per run, so a retried delivery stores it once). */
export function briefIdFor(runId: Id<'run'>): Id<'brf'> {
  return stableId('brf', `ai.brief:${runId}`);
}

/**
 * Stores the brief (sanitized) and its one `ai_brief` notification; a second call for the same
 * run changes nothing. Returns the change-log seqs to signal clients with after commit.
 */
export async function storeBrief(
  tx: Transaction,
  input: NewBrief,
  now: Date,
): Promise<{ brief: AiBrief; seqs: string[]; created: boolean }> {
  const id = briefIdFor(input.runId);
  const [inserted] = await tx
    .insert(aiBriefs)
    .values(
      organizationScope(input.organizationId).values({
        id,
        userId: input.userId,
        kind: input.kind ?? 'daily',
        eventRef: input.eventRef ?? null,
        ruleId: input.ruleId,
        runId: input.runId,
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
        content: sanitizeBriefMarkdown(input.content, { footnotes: true }),
        citations: input.citations,
        revision: 1,
        createdAt: now,
        updatedAt: now,
      }),
    )
    .onConflictDoNothing()
    .returning();
  if (!inserted) {
    const [existing] = await tx
      .select()
      .from(aiBriefs)
      .where(organizationScope(input).whereOwn(aiBriefs, eq(aiBriefs.id, id)));
    return { brief: toAiBrief(existing!), seqs: [], created: false };
  }
  const [seq] = await appendChanges(tx, input.organizationId, [
    { ...briefUpsert(inserted), actor: AI_SYSTEM_ACTOR },
  ]);
  const notice = await createNotificationIn(tx, {
    id: stableId('ntf', `ai.brief:${id}`),
    organizationId: input.organizationId,
    userId: input.userId,
    data: { kind: 'ai_brief', briefId: id },
  });
  return {
    brief: toAiBrief(inserted),
    seqs: [seq!, ...(notice.seq ? [notice.seq] : [])],
    created: true,
  };
}

export async function readBrief(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  id: Id<'brf'>,
): Promise<AiBrief | null> {
  const [row] = await db
    .select()
    .from(aiBriefs)
    .where(
      organizationScope(ctx.organizationId).where(
        aiBriefs,
        eq(aiBriefs.id, id),
        eq(aiBriefs.userId, ctx.userId),
      ),
    );
  return row ? toAiBrief(row) : null;
}

export function markBriefsReadCommand(deps: AiDeps) {
  return defineCommand({
    type: AI_COMMANDS.markBriefsRead,
    apiScope: 'triage',
    payload: MarkBriefsReadPayload,
    async handle(
      ctx,
      payload: z.output<typeof MarkBriefsReadPayload>,
      tx,
    ): Promise<{ ids: Id<'brf'>[] }> {
      const now = new Date(deps.now());
      const rows = await tx
        .update(aiBriefs)
        .set({ readAt: now, revision: sql`${aiBriefs.revision} + 1`, updatedAt: now })
        .where(
          organizationScope(ctx.organizationId).where(
            aiBriefs,
            eq(aiBriefs.userId, ctx.userId),
            inArray(aiBriefs.id, payload.ids),
            isNull(aiBriefs.readAt),
          ),
        )
        .returning();
      for (const row of rows) ctx.recordChange(briefUpsert(row));
      return { ids: rows.map((row) => row.id) };
    },
  });
}

/** The caller's briefs, newest period first. Cursor: `<periodEnd ISO>|<id>`. */
export const aiBriefEntity = defineEntity({
  name: AI_ENTITIES.aiBrief,
  schema: AiBrief,
  async read(ctx, scope, cursor, limit, tx): Promise<SnapshotPage> {
    if (scope.type !== 'user' || scope.id !== ctx.userId) return { rows: [], hasMore: false };
    let after: { end: Date; id: Id<'brf'> } | null = null;
    if (cursor) {
      const [end, id] = cursor.split('|');
      const at = new Date(end ?? '');
      if (!id || Number.isNaN(at.getTime())) return { rows: [], hasMore: false };
      after = { end: at, id: id as Id<'brf'> };
    }
    const rows = await tx
      .select()
      .from(aiBriefs)
      .where(
        organizationScope(ctx.organizationId).where(
          aiBriefs,
          eq(aiBriefs.userId, ctx.userId),
          after
            ? or(
                lt(aiBriefs.periodEnd, after.end),
                and(eq(aiBriefs.periodEnd, after.end), lt(aiBriefs.id, after.id)),
              )
            : undefined,
        ),
      )
      .orderBy(desc(aiBriefs.periodEnd), desc(aiBriefs.id))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const kept = hasMore ? rows.slice(0, limit) : rows;
    const last = kept.at(-1);
    return {
      rows: kept.map((row) => ({ entityId: row.id, revision: row.revision, data: toAiBrief(row) })),
      ...(hasMore && last ? { cursor: `${last.periodEnd.toISOString()}|${last.id}` } : {}),
      hasMore,
    };
  },
});
