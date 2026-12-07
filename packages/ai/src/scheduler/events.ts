// SPDX-License-Identifier: AGPL-3.0-only

// A wake of an event-relative (`beforeEvent`) automation, called by the scheduler when its
// `next_run_at` is due.
//
// The wake reads the next 48 hours of instances once (`resolveEventSlots`) and
//
// - runs each qualifying instance whose slot (start − N minutes) passed at most
//   `MISSED_RUN_GRACE_MS` ago and whose event has not started: one automation run keyed by the
//   instance and its start (`event:<ruleId>:<eventId>:<instanceKey>:<startInstant>`), so two
//   events at one time are two runs, a moved event is prepared again at its new start, and a
//   repeated wake finds the key and runs nothing twice (a finished, failed or cancelled run is
//   left as it is);
// - resumes the automation's open event runs (deferred while AI was paused or unavailable, or
//   interrupted) while their event has not started and still qualifies; others end `succeeded`
//   with an `event_skipped` step (`event_changed`, `event_started`), as a changed instance does
//   at plan time;
// - skips everything else: slots passed while the app was closed or the server down, and new
//   runs past `AI_LIMITS.meetingPrepRunsPerDay` in the schedule zone's day (`daily_cap`).
//
// A wake with nothing due is a rescan: it creates no run and executes nothing. Either way it
// returns what `next_run_at` becomes (the next near slot, or a rescan in 10 minutes), resolved
// from the wake's own time so slots passing while runs execute are still due at the next wake.
import { organizationScope } from '@cophrase/db';
import { AI_LIMITS, type CalendarEventDetail, type EventInstanceRef } from '@cophrase/contracts';
import type { Database } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { and, count, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import type { AiDeps } from '../contribution.ts';
import {
  automationRunKey,
  executeAutomation,
  openAutomationRun,
  type AutomationOutcome,
} from '../automations/execute.ts';
import type { RuleRow } from '../automations/repository.ts';
import { effectiveAiState } from '../runtime/paused.ts';
import { RunInactiveError, setRunState, updateRun, type RunCommandHost } from '../runs/index.ts';
import { aiRuns, rules } from '../schema.ts';
import { skillServices } from '../skills/services.ts';
import {
  eventChange,
  prepDay,
  resolutionAt,
  resolveEventSlots,
  RESCAN_MS,
  type BeforeEventPattern,
} from './patterns.ts';

/** Open runs of one automation resumed at most per wake. */
const OPEN_RUNS_PER_WAKE = 20;

export interface EventWakeResult {
  ran: { event: EventInstanceRef; outcome: AutomationOutcome }[];
  skipped: { event: EventInstanceRef; reason: 'daily_cap' | 'done' }[];
  deferred: EventInstanceRef[];
  /** Open runs ended `succeeded` without preparing (their event changed or started). */
  closed: { runId: Id<'run'>; reason: 'event_changed' | 'event_started' }[];
  /** What `next_run_at` becomes. */
  next: Date;
}

export interface EventWakeInput {
  db: Database;
  rule: RuleRow;
  pattern: BeforeEventPattern;
  zone: string;
  /** The wake's time: due instances and the next slot are resolved from it. */
  now: Date;
  host: RunCommandHost;
  signal?: AbortSignal;
  notifyChanges?: (organizationId: Id<'org'>, seq: string) => void;
}

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** The event instance named by an event run's key (null for any other key). */
export function eventOfRunKey(ruleId: Id<'rul'>, key: string): EventInstanceRef | null {
  const prefix = `event:${ruleId}:`;
  if (!key.startsWith(prefix)) return null;
  const rest = key.slice(prefix.length);
  // `<eventId>:<instanceKey>:<startInstant>`: ids have no colon; the instant has a fixed length.
  const colon = rest.indexOf(':');
  const start = rest.slice(-24);
  if (colon < 0 || rest.length < colon + 26 || !ISO_INSTANT.test(start)) return null;
  if (rest.charAt(rest.length - 25) !== ':') return null;
  return {
    eventId: rest.slice(0, colon) as Id<'cev'>,
    instanceKey: rest.slice(colon + 1, rest.length - 25),
    start,
  };
}

/** `like` pattern of a rule's event run keys (`_` escaped). */
function keyPrefixPattern(ruleId: Id<'rul'>): string {
  return `event:${ruleId}:`.replace(/[\\%_]/g, (c) => `\\${c}`) + '%';
}

/** Whether the automation still exists, enabled and not paused. */
async function stillActive(db: Database, rule: RuleRow): Promise<boolean> {
  const [row] = await db
    .select({ id: rules.id })
    .from(rules)
    .where(
      organizationScope(rule.organizationId).where(
        rules,
        eq(rules.id, rule.id),
        eq(rules.enabled, true),
        isNull(rules.pausedReason),
      ),
    );
  return row !== undefined;
}

export async function wakeEventRule(deps: AiDeps, input: EventWakeInput): Promise<EventWakeResult> {
  const { db, rule, pattern, zone } = input;
  const owner = { organizationId: rule.organizationId, userId: rule.ownerId as Id<'usr'> };
  const result: EventWakeResult = {
    ran: [],
    skipped: [],
    deferred: [],
    closed: [],
    next: new Date(input.now.getTime() + RESCAN_MS),
  };
  const calendar = skillServices(deps).calendar;
  // Without the calendar module nothing can be prepared; the automation keeps rescanning.
  if (!calendar) return result;
  let slots: Awaited<ReturnType<typeof resolveEventSlots>>;
  try {
    slots = await resolveEventSlots({ calendar, owner, pattern, zone, now: input.now });
  } catch {
    // The calendar read failed (not a reason to stop the other automations): look again later.
    return result;
  }
  result.next = resolutionAt(slots.next) ?? result.next;

  const mine = and(
    eq(aiRuns.organizationId, owner.organizationId),
    eq(aiRuns.userId, owner.userId),
  );
  const dueKeys = slots.due.map((item) =>
    automationRunKey(rule, { kind: 'event', event: item.ref }),
  );
  const existing = new Map<string, string>(
    dueKeys.length === 0
      ? []
      : (
          await db
            .select({ key: aiRuns.idempotencyKey, state: aiRuns.state })
            .from(aiRuns)
            .where(and(mine, inArray(aiRuns.idempotencyKey, dueKeys)))
        ).map((row) => [row.key!, row.state]),
  );
  // The automation's open event runs (deferred or interrupted), oldest first.
  const open = await db
    .select({ id: aiRuns.id, key: aiRuns.idempotencyKey })
    .from(aiRuns)
    .where(
      and(
        mine,
        eq(aiRuns.ruleId, rule.id),
        eq(aiRuns.state, 'running'),
        sql`${aiRuns.idempotencyKey} like ${keyPrefixPattern(rule.id)}`,
      ),
    )
    .orderBy(aiRuns.startedAt)
    .limit(OPEN_RUNS_PER_WAKE);
  const day = prepDay(input.now, zone);
  const [counted] = await db
    .select({ n: count() })
    .from(aiRuns)
    .where(
      and(
        mine,
        eq(aiRuns.ruleId, rule.id),
        gte(aiRuns.startedAt, day.start),
        sql`${aiRuns.idempotencyKey} like ${keyPrefixPattern(rule.id)}`,
      ),
    );
  let today = Number(counted?.n ?? 0);

  // What runs at this wake: open runs to resume first, then new due instances.
  const work: { event: EventInstanceRef; detail?: CalendarEventDetail }[] = [];
  const dueSet = new Set(dueKeys);
  for (const run of open) {
    const event = run.key ? eventOfRunKey(rule.id, run.key) : null;
    if (!event) continue;
    if (dueSet.has(run.key!)) continue; // resumed below with the due instances
    const started = Date.parse(event.start) <= input.now.getTime();
    // A failed read leaves the run to the plan's check (which defers it again).
    const change = started
      ? null
      : await eventChange(calendar, owner, event, pattern.filter, zone).catch(() => null);
    if (started || change) {
      const reason = started ? 'event_started' : 'event_changed';
      const at = new Date(deps.now());
      const skipped = {
        kind: 'event_skipped',
        key: 'event_skipped',
        reason,
        ...(change ? { change } : {}),
        at: at.toISOString(),
      };
      if (await updateRun(db, owner, run.id, { steps: [skipped] }, at, { states: ['running'] })) {
        await setRunState(db, owner, run.id, 'succeeded', at);
        result.closed.push({ runId: run.id, reason });
      }
      continue;
    }
    work.push({ event });
  }
  for (const [index, item] of slots.due.entries()) {
    const state = existing.get(dueKeys[index]!);
    if (state && state !== 'running') {
      // Already prepared (or failed, or cancelled by the user): never twice.
      result.skipped.push({ event: item.ref, reason: 'done' });
      continue;
    }
    if (!state) {
      if (today >= AI_LIMITS.meetingPrepRunsPerDay) {
        result.skipped.push({ event: item.ref, reason: 'daily_cap' });
        continue;
      }
      today += 1;
    }
    work.push({ event: item.ref, ...(item.detail ? { detail: item.detail } : {}) });
  }
  if (work.length === 0) return result;

  // AI paused, for any reason (a provider source's too, even where the owner's own provider
  // would answer): the runs wait open (resumed at a later wake while their event has not started).
  const state = await effectiveAiState(deps, owner, {
    db,
    ...(input.notifyChanges ? { notifyChanges: input.notifyChanges } : {}),
  });
  for (const item of work) {
    input.signal?.throwIfAborted();
    const target = {
      kind: 'event' as const,
      event: item.event,
      ...(item.detail ? { detail: item.detail } : {}),
    };
    if (state?.pausedReason) {
      await openAutomationRun(deps, rule, target).catch((error: unknown) => {
        if (!(error instanceof RunInactiveError)) throw error;
      });
      result.deferred.push(item.event);
      continue;
    }
    const outcome = await executeAutomation(deps, rule, target, {
      host: input.host,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.notifyChanges ? { notifyChanges: input.notifyChanges } : {}),
    });
    if (outcome.status === 'deferred') result.deferred.push(item.event);
    else result.ran.push({ event: item.event, outcome });
    // Paused by the hourly cap: stop this wake. Inactive: the user may have cancelled this one
    // run (go on), or the automation is gone or disabled (stop).
    if (outcome.status === 'capped') break;
    if (outcome.status === 'inactive' && !(await stillActive(db, rule))) break;
  }
  return result;
}
