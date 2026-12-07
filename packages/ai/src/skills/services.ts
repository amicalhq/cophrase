// SPDX-License-Identifier: AGPL-3.0-only

// What skills need from the host and from other modules: the server's in-process command runner
// and keyed command ids (`ModuleApi.runCommand`, `ModuleApi.deriveCommandId`, from `deps.api()`),
// and the calendar reads (`AiModuleOptions.calendar`, the calendar module's `reader`; absent when
// it is not composed). `configureSkills` overrides any of them (tests wrap the runner).
import type {
  CalendarAvailability,
  CalendarEventDetail,
  CalendarInstance,
  CommandResponse,
} from '@cophrase/contracts';
import type { ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { CommandIdDeriver, RequestContext } from '@cophrase/server';
import type { AiDeps } from '../contribution.ts';

/** Provenance of an in-process command (the server's `InternalProvenance`). */
export interface SkillProvenance {
  /** `run:<runId>` or `automation:<ruleId>`; stored in `commands.origin`. */
  origin: string;
  /** Actor of the command's changes; omitted: the user's own actor. */
  changeActor?: string;
  meta?: Readonly<Record<string, unknown>>;
}

/** Runs a command in process as the user with provenance (the server's `CommandRunner`). */
export type SkillCommandRunner = (
  request: { id: Id<'cmd'>; type: string; payload: unknown; expectedRevision?: number },
  ctx: RequestContext,
  internal: SkillProvenance,
) => Promise<{ response: CommandResponse; replayed: boolean }>;

/**
 * Deterministic command ids from a purpose (`draft`) and stable parts, so a retried step replays
 * (the server's `CommandIdDeriver`).
 */
export type SkillCommandIdDeriver = CommandIdDeriver;

/** The calendar reads skills use (`calendarToday`, `availability`, an event instance). */
export interface SkillCalendar {
  /** The user's instances overlapping the range (the calendar module's instance read). */
  instances(
    ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
    range: { from: Date; to: Date },
  ): Promise<readonly CalendarInstance[]>;
  /** The calendar module's `availability`. */
  availability(
    ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
    range: { from: Date; to: Date },
  ): Promise<CalendarAvailability>;
  /**
   * One instance's detail (attendees, description) keyed by `(eventId, instanceKey)` from a
   * `CalendarInstance`; a locally expanded series instance carries its own start, end and status.
   * Null when the event or instance is gone or not readable (the calendar module's `event`).
   */
  event(
    ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
    eventId: Id<'cev'>,
    instanceKey: string,
  ): Promise<CalendarEventDetail | null>;
}

export interface SkillServices {
  runCommand?: SkillCommandRunner;
  deriveCommandId?: SkillCommandIdDeriver;
  /** Absent when the calendar module is not composed: calendar loaders then add nothing. */
  calendar?: SkillCalendar;
}

const services = new WeakMap<AiDeps, SkillServices>();

/** Sets (merges) the module's skill services. */
export function configureSkills(deps: AiDeps, value: SkillServices): void {
  services.set(deps, { ...services.get(deps), ...value });
}

/** The module's skill services: the server API and composed calendar, then any overrides. */
export function skillServices(
  deps: AiDeps,
): Required<Omit<SkillServices, 'calendar'>> & Pick<SkillServices, 'calendar'> {
  const overrides = services.get(deps) ?? {};
  const api = deps.api();
  const calendar = 'calendar' in overrides ? overrides.calendar : deps.options.calendar;
  return {
    runCommand: overrides.runCommand ?? api.runCommand,
    deriveCommandId: overrides.deriveCommandId ?? api.deriveCommandId,
    ...(calendar ? { calendar } : {}),
  };
}
