// SPDX-License-Identifier: AGPL-3.0-only

// `ai_usage`: one row per model call (each attempt in a fallback order is a call), with the
// requested tier and the call's `kind`. The daily ceilings sum it per user and local day; a
// backfill (`kind = 'backfill'`) is recorded but never counted. Embedding calls (tier
// `embedding`) have their own ceiling (`embeddingDailyTokens`, live embedding only) and never
// count toward `dailyTokens`.
//
// The ceiling check and the count are atomic per user: the check runs under a per-user advisory
// lock in a short transaction and, when it passes, inserts a reservation row (the call's
// estimate) that the call's first vendor attempt then fills in, so two concurrent calls cannot
// both pass on the same remaining budget. One short transaction, nothing else on the connection
// while it runs, so PGlite's single connection cannot deadlock on it.
import { organizationScope } from '@cophrase/db';
import { AI_LIMITS } from '@cophrase/contracts';
import type { Database, Executor, ScopeOrganizationId } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { and, eq, gte, inArray, ne, sql } from 'drizzle-orm';
import { aiUsage, type UsageKind, type UsageOutcome, type UsageTier } from '../schema.ts';

export interface UsageEntry {
  organizationId: Id<'org'>;
  userId: Id<'usr'>;
  runId: Id<'run'> | null;
  /**
   * The tier the caller asked for (`classify` even when it ran on the `fast` model), or
   * `embedding`.
   */
  tier: UsageTier;
  kind: UsageKind;
  providerId: Id<'aip'>;
  model: string;
  inputTokens: number;
  outputTokens: number;
  requestId: string | null;
  outcome: UsageOutcome;
  /** When the call was made (the module clock, so ceilings and tests agree). */
  at: Date;
}

export async function recordUsage(db: Executor, entry: UsageEntry): Promise<Id<'aiu'>> {
  const id = newId('aiu');
  const { at, ...fields } = entry;
  await db.insert(aiUsage).values({
    id,
    ...fields,
    createdAt: at,
    updatedAt: at,
    inputTokens: Math.max(0, Math.round(entry.inputTokens)),
    outputTokens: Math.max(0, Math.round(entry.outputTokens)),
  });
  return id;
}

/** Kinds that count against the daily ceilings. */
export const CEILING_KINDS: readonly UsageKind[] = ['live', 'preview'];

export interface DailyUsage {
  tokens: number;
  /**
   * Classify calls (live labeling and preview), whatever their outcome: failed and rate-limited
   * attempts count toward the runaway guard too.
   */
  labelingCalls: number;
}

export async function dailyUsage(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  since: Date,
): Promise<DailyUsage> {
  const [row] = await db
    .select({
      tokens: sql<string>`coalesce(sum(${aiUsage.inputTokens} + ${aiUsage.outputTokens}), 0)`,
      labelingCalls: sql<string>`count(*) filter (where ${aiUsage.tier} = 'classify')`,
    })
    .from(aiUsage)
    .where(
      organizationScope(ctx.organizationId).where(
        aiUsage,
        eq(aiUsage.userId, ctx.userId),
        gte(aiUsage.createdAt, since),
        inArray(aiUsage.kind, [...CEILING_KINDS]),
        ne(aiUsage.tier, 'embedding'),
      ),
    );
  return { tokens: Number(row?.tokens ?? 0), labelingCalls: Number(row?.labelingCalls ?? 0) };
}

/** Live embedding tokens since `since` (the local day), against `embeddingDailyTokens`. */
export async function dailyEmbeddingTokens(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  since: Date,
): Promise<number> {
  const [row] = await db
    .select({
      tokens: sql<string>`coalesce(sum(${aiUsage.inputTokens} + ${aiUsage.outputTokens}), 0)`,
    })
    .from(aiUsage)
    .where(
      organizationScope(ctx.organizationId).where(
        aiUsage,
        eq(aiUsage.userId, ctx.userId),
        gte(aiUsage.createdAt, since),
        eq(aiUsage.tier, 'embedding'),
        eq(aiUsage.kind, 'live'),
      ),
    );
  return Number(row?.tokens ?? 0);
}

/**
 * `reserveUsage` for a live embedding call: the day's live embedding tokens plus `estimate`
 * against `embeddingDailyTokens`, under the same per-user lock.
 */
export async function reserveEmbeddingUsage(
  db: Database,
  entry: {
    organizationId: Id<'org'>;
    userId: Id<'usr'>;
    runId: Id<'run'> | null;
    estimate: number;
    at: Date;
  },
  since: Date,
): Promise<{ ok: true; reservation: Id<'aiu'> } | { ok: false; used: number }> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`ai.usage:${entry.userId}`}, 0))`,
    );
    const used = await dailyEmbeddingTokens(tx, entry, since);
    if (used + entry.estimate > AI_LIMITS.embeddingDailyTokens) return { ok: false, used };
    const id = newId('aiu');
    await tx.insert(aiUsage).values(
      organizationScope(entry.organizationId).values({
        id,
        userId: entry.userId,
        runId: entry.runId,
        tier: 'embedding',
        kind: 'live',
        providerId: null,
        model: RESERVED_MODEL,
        inputTokens: Math.max(0, Math.round(entry.estimate)),
        outputTokens: 0,
        outcome: 'ok',
        createdAt: entry.at,
        updatedAt: entry.at,
      }),
    );
    return { ok: true, reservation: id };
  });
}

/** Model id of a reservation row until its call fills it in. */
export const RESERVED_MODEL = 'reserved';

export type ReserveOutcome = { ok: true; reservation: Id<'aiu'> } | { ok: false; used: DailyUsage };

/**
 * Checks the day's usage plus `estimate` against the ceilings and, when within them, reserves
 * the call (see the header), all under the user's advisory lock.
 */
export async function reserveUsage(
  db: Database,
  entry: {
    organizationId: Id<'org'>;
    userId: Id<'usr'>;
    runId: Id<'run'> | null;
    tier: UsageTier;
    kind: UsageKind;
    estimate: number;
    at: Date;
  },
  since: Date,
  within: (used: DailyUsage) => boolean,
): Promise<ReserveOutcome> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`ai.usage:${entry.userId}`}, 0))`,
    );
    const used = await dailyUsage(tx, entry, since);
    if (!within(used)) return { ok: false, used };
    const id = newId('aiu');
    await tx.insert(aiUsage).values(
      organizationScope(entry.organizationId).values({
        id,
        userId: entry.userId,
        runId: entry.runId,
        tier: entry.tier,
        kind: entry.kind,
        providerId: null,
        model: RESERVED_MODEL,
        inputTokens: Math.max(0, Math.round(entry.estimate)),
        outputTokens: 0,
        outcome: 'ok',
        createdAt: entry.at,
        updatedAt: entry.at,
      }),
    );
    return { ok: true, reservation: id };
  });
}

/** Fills a reservation in with the call's actual usage. */
export async function fillReservation(
  db: Executor,
  id: Id<'aiu'>,
  entry: Omit<UsageEntry, 'organizationId' | 'userId' | 'runId' | 'tier' | 'kind'>,
): Promise<void> {
  await db
    .update(aiUsage)
    .set({
      providerId: entry.providerId,
      model: entry.model,
      inputTokens: Math.max(0, Math.round(entry.inputTokens)),
      outputTokens: Math.max(0, Math.round(entry.outputTokens)),
      requestId: entry.requestId,
      outcome: entry.outcome,
      updatedAt: entry.at,
    })
    .where(eq(aiUsage.id, id));
}

/** Drops a reservation no vendor call used (the call was refused before reaching a model). */
export async function releaseReservation(db: Executor, id: Id<'aiu'>): Promise<void> {
  await db.delete(aiUsage).where(and(eq(aiUsage.id, id), eq(aiUsage.model, RESERVED_MODEL)));
}
