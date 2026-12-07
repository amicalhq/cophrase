// SPDX-License-Identifier: AGPL-3.0-only

// The automation editor's trigger: when mail arrives, when I send mail, when I run it, at a time
// on chosen days, every N minutes, or N minutes before each meeting (meeting prep; it says which
// meetings can be missed). A schedule kind the editor has no form for (cron) is kept as it is.
import { MEETING_PREP_NOTES } from '@cophrase/client';
import type { AutomationTrigger, SchedulePattern, Weekday } from '@cophrase/contracts';
import { Input } from '@cophrase/ui';
import { FieldSelect, PropertyRow } from '../parts.tsx';
import { useId } from 'react';
import { describePattern, WEEKDAYS } from './summary.ts';

type TriggerChoice =
  'mail.received' | 'mail.sent' | 'manual' | 'daily' | 'interval' | 'beforeEvent' | 'cron';

function choiceOf(trigger: AutomationTrigger): TriggerChoice {
  return trigger.kind === 'schedule' ? trigger.schedule.pattern.kind : trigger.kind;
}

function schedule(pattern: SchedulePattern): AutomationTrigger {
  return {
    kind: 'schedule',
    schedule: {
      pattern,
      timeZone: 'system',
      missedRun: pattern.kind === 'beforeEvent' ? 'skip' : 'run_once',
    },
  };
}

function triggerFor(choice: TriggerChoice, current: AutomationTrigger): AutomationTrigger {
  switch (choice) {
    case 'mail.received':
    case 'mail.sent':
    case 'manual':
      return { kind: choice };
    case 'daily':
      return schedule({ kind: 'daily', at: '08:00', days: ['mon', 'tue', 'wed', 'thu', 'fri'] });
    case 'interval':
      return schedule({ kind: 'interval', everyMinutes: 60 });
    case 'beforeEvent':
      return schedule({
        kind: 'beforeEvent',
        minutesBefore: 15,
        filter: { minAttendees: 2, includeDeclined: false, includeAllDay: false },
      });
    case 'cron':
      return current;
  }
}

/** Notes under a before-meeting trigger: what can be missed. */
export function MeetingPrepNotes() {
  return (
    <ul className="list-disc ps-5 text-xs text-fg-tertiary" data-testid="meeting-prep-notes">
      {MEETING_PREP_NOTES.map((note) => (
        <li key={note}>{note}</li>
      ))}
    </ul>
  );
}

export function TriggerEditor({
  trigger,
  calendar,
  onChange,
}: {
  trigger: AutomationTrigger;
  /** The server has the calendar module (before-meeting triggers need it). */
  calendar: boolean;
  onChange: (trigger: AutomationTrigger) => void;
}) {
  const ids = useId();
  const choice = choiceOf(trigger);
  const pattern = trigger.kind === 'schedule' ? trigger.schedule.pattern : null;
  const setPattern = (next: SchedulePattern) =>
    trigger.kind === 'schedule' &&
    onChange({ ...trigger, schedule: { ...trigger.schedule, pattern: next } });
  return (
    <PropertyRow
      label="When"
      htmlFor={`${ids}-kind`}
      align="start"
      data-testid="automation-trigger"
    >
      <FieldSelect
        id={`${ids}-kind`}
        data-testid="automation-trigger-kind"
        className="sm:w-72"
        value={choice}
        onChange={(event) => onChange(triggerFor(event.target.value as TriggerChoice, trigger))}
      >
        <option value="mail.received">Mail arrives</option>
        <option value="mail.sent">I send mail</option>
        <option value="manual">I run it</option>
        <option value="daily">At a time on chosen days</option>
        <option value="interval">Every few minutes or hours</option>
        {calendar || choice === 'beforeEvent' ? (
          <option value="beforeEvent">Before each meeting</option>
        ) : null}
        {choice === 'cron' ? <option value="cron">{describePattern(pattern!)}</option> : null}
      </FieldSelect>
      {pattern?.kind === 'daily' ? (
        <div className="flex flex-wrap items-center gap-2">
          <Input
            type="time"
            aria-label="Time"
            data-testid="automation-daily-at"
            className="w-28"
            value={pattern.at}
            onChange={(event) => setPattern({ ...pattern, at: event.target.value })}
          />
          {WEEKDAYS.map((day) => {
            const on = pattern.days.includes(day.key);
            return (
              <label key={day.key} className="flex items-center gap-1 text-ui text-fg">
                <input
                  type="checkbox"
                  className="size-3.5 cursor-pointer accent-brand"
                  checked={on}
                  onChange={(event) => {
                    const days: Weekday[] = event.currentTarget.checked
                      ? WEEKDAYS.map((d) => d.key).filter(
                          (key) => key === day.key || pattern.days.includes(key),
                        )
                      : pattern.days.filter((key) => key !== day.key);
                    if (days.length > 0) setPattern({ ...pattern, days });
                  }}
                />
                {day.short}
              </label>
            );
          })}
        </div>
      ) : null}
      {pattern?.kind === 'interval' ? (
        <label className="flex items-center gap-2 text-ui text-fg">
          Every
          <Input
            type="number"
            min={15}
            max={1440}
            aria-label="Minutes"
            className="w-24"
            value={pattern.everyMinutes}
            onChange={(event) =>
              setPattern({ ...pattern, everyMinutes: Number(event.target.value) })
            }
          />
          minutes
        </label>
      ) : null}
      {pattern?.kind === 'beforeEvent' ? (
        <>
          <div className="flex flex-wrap items-center gap-2 text-ui text-fg">
            <Input
              type="number"
              min={5}
              max={240}
              aria-label="Minutes before"
              data-testid="automation-minutes-before"
              className="w-20"
              value={pattern.minutesBefore}
              onChange={(event) =>
                setPattern({ ...pattern, minutesBefore: Number(event.target.value) })
              }
            />
            minutes before meetings with at least
            <Input
              type="number"
              min={1}
              max={50}
              aria-label="Other attendees"
              data-testid="automation-min-attendees"
              className="w-20"
              value={pattern.filter.minAttendees}
              onChange={(event) =>
                setPattern({
                  ...pattern,
                  filter: { ...pattern.filter, minAttendees: Number(event.target.value) },
                })
              }
            />
            other people
          </div>
          <MeetingPrepNotes />
        </>
      ) : null}
    </PropertyRow>
  );
}
