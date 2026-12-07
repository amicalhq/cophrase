// SPDX-License-Identifier: AGPL-3.0-only

// The user's AI settings (`user_settings.ai`) and local day, and which models a tier tries.
import {
  AiSettings,
  GeneralSetting,
  SETTINGS_ENTITIES,
  type ModelRef,
  type ModelTier,
} from '@cophrase/contracts';
import {
  appendChanges,
  userSettings,
  type Database,
  type Executor,
  organizationScope,
  type ScopeOrganizationId,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { eq, inArray, sql } from 'drizzle-orm';
import { AI_SYSTEM_ACTOR } from '../providers/repository.ts';

export interface UserAiSettings {
  ai: AiSettings;
  /** IANA zone of the user's day (ceilings reset at its midnight). */
  timeZone: string;
}

function validZone(zone: string | null | undefined): zone is string {
  if (!zone) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The host's zone, UTC when unknown. */
export function systemTimeZone(): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return validZone(zone) ? zone : 'UTC';
}

export async function loadAiSettings(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
): Promise<UserAiSettings> {
  const rows = await db
    .select({ key: userSettings.key, value: userSettings.value })
    .from(userSettings)
    .where(
      organizationScope(ctx.organizationId).where(
        userSettings,
        eq(userSettings.userId, ctx.userId),
        inArray(userSettings.key, ['ai', 'general']),
      ),
    );
  const byKey = new Map(rows.map((row) => [row.key, row.value]));
  const ai = AiSettings.safeParse(byKey.get('ai') ?? {});
  const general = GeneralSetting.safeParse(byKey.get('general') ?? {});
  const zone = general.success ? general.data.timeZone : null;
  return {
    ai: ai.success ? ai.data : AiSettings.parse({}),
    timeZone: validZone(zone) ? zone : systemTimeZone(),
  };
}

/**
 * The tier's own model: `classify` falls back to `fast` when unset; `strong` to `standard`, then
 * `fast`; `standard` to `fast`. Null while `fast` is unset (AI not configured).
 */
export function tierModel(ai: AiSettings, tier: ModelTier): ModelRef | null {
  const { tiers } = ai;
  if (!tiers.fast) return null;
  switch (tier) {
    case 'classify':
      return tiers.classify ?? tiers.fast;
    case 'fast':
      return tiers.fast;
    case 'standard':
      return tiers.standard ?? tiers.fast;
    case 'strong':
      return tiers.strong ?? tiers.standard ?? tiers.fast;
  }
}

/** The models a call tries in order: the tier's model, then the fallback order, without repeats. */
export function tierCandidates(ai: AiSettings, tier: ModelTier): ModelRef[] {
  const primary = tierModel(ai, tier);
  if (!primary) return [];
  const seen = new Set<string>();
  const out: ModelRef[] = [];
  for (const ref of [primary, ...ai.fallback]) {
    const key = `${ref.providerId}\n${ref.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Local days

/** The zone's offset from UTC at `instant`, in ms (local = UTC + offset). */
function offsetMs(instant: number, zone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(instant));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const local = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return local - Math.floor(instant / 1000) * 1000;
}

/** The first instant of the local date `y-m-d` in `zone` (after a gap when midnight is skipped). */
function localMidnight(year: number, month: number, day: number, zone: string): number {
  const wall = Date.UTC(year, month, day);
  let guess = wall - offsetMs(wall, zone);
  guess = wall - offsetMs(guess, zone);
  // Midnight skipped by a DST change: the day starts at the first instant on that date.
  const dateAt = (t: number) => {
    const local = new Date(t + offsetMs(t, zone));
    return Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  };
  if (dateAt(guess) < wall) {
    for (let step = 15 * 60_000; dateAt(guess) < wall;) guess += step;
  }
  return guess;
}

/** Start of the local day containing `now`, and the next local midnight. */
export function localDay(now: number, zone: string): { start: number; end: number } {
  const local = new Date(now + offsetMs(now, zone));
  const y = local.getUTCFullYear();
  const m = local.getUTCMonth();
  const d = local.getUTCDate();
  return { start: localMidnight(y, m, d, zone), end: localMidnight(y, m, d + 1, zone) };
}

/**
 * Records `zone` (the device's zone, sent with a request) as the user's `general.timeZone` in
 * the workspace when none is set there, so every date the server writes (Ask AI's answers,
 * scheduled sends, quotes) follows the person's clock instead of UTC. A zone already set (chosen
 * in the settings or recorded earlier) is never replaced; an invalid zone is ignored. Answers the
 * change-log seq to signal, or undefined when nothing was written.
 */
export async function recordTimeZone(
  db: Database,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  zone: string | undefined,
): Promise<string | undefined> {
  if (!validZone(zone)) return undefined;
  const scope = organizationScope(ctx.organizationId);
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select({ value: userSettings.value })
      .from(userSettings)
      .where(
        scope.where(
          userSettings,
          eq(userSettings.userId, ctx.userId),
          eq(userSettings.key, 'general'),
        ),
      )
      .for('update');
    const general = GeneralSetting.safeParse(current?.value ?? {});
    const base = general.success ? general.data : GeneralSetting.parse({});
    if (validZone(base.timeZone)) return undefined;
    const value = { ...base, timeZone: zone };
    const [written] = await tx
      .insert(userSettings)
      .values(scope.values({ userId: ctx.userId, key: 'general', value, revision: 1 }))
      .onConflictDoUpdate({
        target: [userSettings.organizationId, userSettings.userId, userSettings.key],
        set: { value, revision: sql`${userSettings.revision} + 1`, updatedAt: sql`now()` },
      })
      .returning();
    if (!written) return undefined;
    const [seq] = await appendChanges(tx, ctx.organizationId, [
      {
        scopeType: 'user',
        scopeId: ctx.userId,
        entity: SETTINGS_ENTITIES.userSetting,
        entityId: 'general',
        op: 'upsert',
        revision: written.revision,
        actor: AI_SYSTEM_ACTOR,
        data: { key: 'general', userId: ctx.userId, value, revision: written.revision },
      },
    ]);
    return seq;
  });
}
