// SPDX-License-Identifier: AGPL-3.0-only

// Meeting prep delivered to Briefs: runs the `meeting_prep` skill over one event instance (the
// event and recent threads with its attendees) and stores the note as an `ai_briefs` row of kind
// `meeting_prep` with its `eventRef` (period = the thread window), with one `ai_brief`
// notification that opens it. A notification holds 300 characters, too few for a prep note, so
// the note itself never goes into the notification.
//
// The event-relative automation's `runSkill { skillKey: 'meeting_prep', delivery: 'briefs' }` step
// calls this with the event instance recorded in its plan; the child run is keyed by the
// automation run and step, so a retry stores the brief and its notification once.
import type { EventInstanceRef } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { RequestContext } from '@cophrase/server';
import type { AiDeps } from '../contribution.ts';
import { DAY_MS } from '../skills/loaders/builder.ts';
import { runSkill } from '../skills/run.ts';
import { deliverSkillBrief, type BriefResult } from './brief.ts';

/** The thread window when the skill loaded no threads (its default `days`). */
const DEFAULT_WINDOW_MS = 30 * DAY_MS;

export interface RunMeetingPrepInput {
  /** The event instance to prepare. */
  event: EventInstanceRef;
  /** The meeting-prep automation (null when run by hand). */
  ruleId?: Id<'rul'> | null;
  runId?: Id<'run'>;
  signal?: AbortSignal;
  notifyChanges?: (organizationId: Id<'org'>, seq: string) => void;
}

export async function runMeetingPrep(
  deps: AiDeps,
  ctx: RequestContext,
  input: RunMeetingPrepInput,
): Promise<BriefResult> {
  const skill = await runSkill(deps, ctx, {
    skillKey: 'meeting_prep',
    surface: input.ruleId ? 'automation' : 'palette',
    invocation: { event: input.event },
    // Open until the brief is stored (a retry resumes from the stored answer, as `runBrief`).
    keepOpen: true,
    ...(input.ruleId ? { ruleId: input.ruleId } : {}),
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.notifyChanges ? { notifyChanges: input.notifyChanges } : {}),
  });
  const now = deps.now();
  const period = skill.context.period ?? {
    start: new Date(now - DEFAULT_WINDOW_MS),
    end: new Date(now),
  };
  const brief = await deliverSkillBrief(deps, ctx, skill, {
    kind: 'meeting_prep',
    eventRef: input.event,
    ruleId: input.ruleId ?? null,
    period,
    ...(input.notifyChanges ? { notifyChanges: input.notifyChanges } : {}),
  });
  return { brief, skill };
}
