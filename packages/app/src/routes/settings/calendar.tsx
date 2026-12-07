// SPDX-License-Identifier: AGPL-3.0-only

// Calendar settings (synced: `user_settings.calendar`): time zone and week, working hours (read
// by availability), the default calendar for new events, what the views show, and reminders.
import { localeWeekStart } from '@cophrase/client';
import type { UserSettingValue, Weekday } from '@cophrase/contracts';
import {
  Button,
  Card,
  CardRow,
  Input,
  NativeSelect,
  Notice,
  SettingsSection,
  Switch,
  toast,
} from '@cophrase/ui';
import { Link } from '@tanstack/react-router';
import { useId, useMemo, useRef, useState } from 'react';
import { useCalendarAvailable } from '../../calendar/beside-mail.ts';
import { CALENDAR_DEFAULTS, useCalendarEntries } from '../../calendar/hooks.ts';
import {
  orderedWeekdays,
  setDayEnabled,
  setDayRange,
  WEEKDAY_LABELS,
  workingHoursSummary,
} from '../../calendar/working-hours.ts';
import { useUserSetting } from '../../settings.ts';
import { userMessage } from '../../errors.ts';
import { asLink, useSettingsTarget } from '../../workspace/settings-links.ts';

type CalendarSettings = UserSettingValue<'calendar'>;

const WEEK_STARTS = { sunday: 0, monday: 1, saturday: 6 } as const;
const AUTOMATIC = 'automatic';

function timeZones(current: string): string[] {
  const zones = new Set<string>(
    typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [],
  );
  zones.add('UTC');
  if (current !== 'system') zones.add(current);
  return [...zones].sort();
}

const failed = (error: unknown) =>
  toast.error('Couldn’t save', {
    description: userMessage(error),
  });

export function CalendarSettingsPage() {
  const available = useCalendarAvailable();
  if (!available) {
    return (
      <Notice data-testid="calendar-unavailable" title="Calendar isn’t available here">
        This server doesn’t offer calendar.
      </Notice>
    );
  }
  return <CalendarSettingsCards />;
}

function CalendarSettingsCards() {
  const calendarsSettings = useSettingsTarget('calendars');
  const ids = useId();
  const { value: settings, patch } = useUserSetting('calendar', CALENDAR_DEFAULTS);
  const save = (next: Partial<CalendarSettings>) => void patch(next).catch(failed);
  const zones = useMemo(() => timeZones(settings.timeZone), [settings.timeZone]);
  const device = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const { entries, ready } = useCalendarEntries();
  const writable = entries.filter((e) => e.writable);
  const weekStart =
    settings.weekStart === 'locale' ? localeWeekStart() : WEEK_STARTS[settings.weekStart];
  // Only once the calendars are loaded (before that every choice would look missing).
  const defaultMissing =
    ready &&
    settings.defaultCalendarId !== null &&
    !writable.some((e) => e.calendar.id === settings.defaultCalendarId);

  return (
    <>
      <SettingsSection
        title="General"
        description={
          <>
            Colors and visibility per calendar are in{' '}
            <Link
              {...asLink(calendarsSettings)}
              className="text-fg-secondary underline underline-offset-2 hover:text-fg"
            >
              Calendars
            </Link>
            .
          </>
        }
      >
        <Card>
          <CardRow label="Time zone" htmlFor={`${ids}-zone`}>
            <NativeSelect
              id={`${ids}-zone`}
              className="w-56"
              data-testid="calendar-time-zone"
              value={settings.timeZone}
              onChange={(e) => save({ timeZone: e.target.value })}
            >
              <option value="system">This device’s ({device})</option>
              {zones.map((zone) => (
                <option key={zone} value={zone}>
                  {zone}
                </option>
              ))}
            </NativeSelect>
          </CardRow>
          <CardRow label="Week starts on" htmlFor={`${ids}-week`}>
            <NativeSelect
              id={`${ids}-week`}
              className="w-44"
              value={settings.weekStart}
              onChange={(e) => save({ weekStart: e.target.value as CalendarSettings['weekStart'] })}
            >
              <option value="locale">Language default</option>
              <option value="monday">Monday</option>
              <option value="sunday">Sunday</option>
              <option value="saturday">Saturday</option>
            </NativeSelect>
          </CardRow>
          <CardRow label="Default view" htmlFor={`${ids}-view`}>
            <NativeSelect
              id={`${ids}-view`}
              className="w-44"
              value={settings.defaultView}
              onChange={(e) =>
                save({ defaultView: e.target.value as CalendarSettings['defaultView'] })
              }
            >
              <option value="day">Day</option>
              <option value="week">Week</option>
              <option value="work_week">Work week</option>
              <option value="month">Month</option>
              <option value="agenda">Agenda</option>
            </NativeSelect>
          </CardRow>
          <CardRow label="Show weekends" htmlFor={`${ids}-weekends`}>
            <Switch
              id={`${ids}-weekends`}
              checked={settings.showWeekends}
              onCheckedChange={(showWeekends) => save({ showWeekends })}
            />
          </CardRow>
          <CardRow
            label="Show declined events"
            description="Struck through in the grid and in Today."
            htmlFor={`${ids}-declined`}
          >
            <Switch
              id={`${ids}-declined`}
              checked={settings.showDeclined}
              onCheckedChange={(showDeclined) => save({ showDeclined })}
            />
          </CardRow>
          <CardRow
            label="Show working locations"
            description="Google Calendar’s “Working from” entries."
            htmlFor={`${ids}-location`}
          >
            <Switch
              id={`${ids}-location`}
              checked={settings.showWorkingLocation}
              onCheckedChange={(showWorkingLocation) => save({ showWorkingLocation })}
            />
          </CardRow>
        </Card>
      </SettingsSection>

      <SettingsSection
        title="Working hours"
        description={`${workingHoursSummary(settings.workingHours)}, in your calendar time zone. Scheduling suggests times inside them.`}
      >
        <Card data-testid="working-hours">
          {orderedWeekdays(weekStart).map((day) => (
            <WorkingDay
              key={day}
              day={day}
              hours={settings.workingHours}
              onChange={(workingHours) => save({ workingHours })}
            />
          ))}
        </Card>
      </SettingsSection>

      <SettingsSection title="New events">
        <Card>
          <CardRow
            label="Default calendar"
            description={
              defaultMissing
                ? 'The chosen calendar is gone or read-only, so the first primary one you can edit is used.'
                : 'Automatic uses the first primary calendar you can edit.'
            }
            htmlFor={`${ids}-default`}
          >
            <NativeSelect
              id={`${ids}-default`}
              className="w-56"
              data-testid="calendar-default"
              value={defaultMissing ? AUTOMATIC : (settings.defaultCalendarId ?? AUTOMATIC)}
              onChange={(e) =>
                save({
                  defaultCalendarId:
                    e.target.value === AUTOMATIC
                      ? null
                      : (e.target.value as CalendarSettings['defaultCalendarId']),
                })
              }
            >
              <option value={AUTOMATIC}>Automatic</option>
              {writable.map((entry) => (
                <option key={entry.calendar.id} value={entry.calendar.id}>
                  {entry.calendar.name} ({entry.group})
                </option>
              ))}
            </NativeSelect>
          </CardRow>
          <CardRow label="Default length" htmlFor={`${ids}-duration`}>
            <NativeSelect
              id={`${ids}-duration`}
              className="w-44"
              value={String(settings.defaultDurationMinutes)}
              onChange={(e) => save({ defaultDurationMinutes: Number(e.target.value) })}
            >
              {[15, 20, 25, 30, 45, 50, 60, 90, 120].map((minutes) => (
                <option key={minutes} value={minutes}>
                  {minutes < 60
                    ? `${minutes} minutes`
                    : `${minutes / 60} hour${minutes > 60 ? 's' : ''}`}
                </option>
              ))}
            </NativeSelect>
          </CardRow>
        </Card>
      </SettingsSection>

      <SettingsSection
        title="Reminders"
        description="Times come from each event, else its calendar’s defaults in Google or Outlook."
      >
        <Card>
          <CardRow
            label="Remind me during quiet hours"
            description="Quiet hours otherwise silence only new-mail notifications."
            htmlFor={`${ids}-quiet`}
          >
            <Switch
              id={`${ids}-quiet`}
              data-testid="calendar-remind-quiet"
              checked={settings.remindDuringQuietHours}
              onCheckedChange={(remindDuringQuietHours) => save({ remindDuringQuietHours })}
            />
          </CardRow>
          {entries.some((e) => e.calendar.defaultReminders.length > 0) ? (
            <CardRow
              label="Calendar defaults"
              data-testid="calendar-default-reminders"
              description={
                <span className="flex flex-col gap-0.5">
                  {entries
                    .filter((e) => e.calendar.defaultReminders.length > 0)
                    .map((e) => (
                      <span key={e.calendar.id}>
                        {e.calendar.name}:{' '}
                        {e.calendar.defaultReminders
                          .map(
                            (r) =>
                              `${r.minutes} min before (${r.method === 'popup' ? 'notification' : r.method})`,
                          )
                          .join(', ')}
                      </span>
                    ))}
                </span>
              }
            />
          ) : null}
          <CardRow
            label="Per-calendar notifications"
            description="Turn a calendar’s reminders off from its menu in Calendars."
          >
            <Button
              size="sm"
              variant="outline"
              nativeButton={false}
              render={<Link {...asLink(calendarsSettings)} />}
            >
              Calendars
            </Button>
          </CardRow>
        </Card>
      </SettingsSection>
    </>
  );
}

/** One weekday: on/off and its first range (`HH:MM`); invalid input is kept but not saved. */
function WorkingDay({
  day,
  hours,
  onChange,
}: {
  day: Weekday;
  hours: CalendarSettings['workingHours'];
  onChange: (next: CalendarSettings['workingHours']) => void;
}) {
  const ids = useId();
  const ranges = hours[day] ?? [];
  const enabled = ranges.length > 0;
  const first = ranges[0];
  const [draft, setDraft] = useState<{ start?: string; end?: string }>({});
  const remembered = useRef(first);
  if (first) remembered.current = first;
  const [problem, setProblem] = useState(false);
  const edit = (edge: 'start' | 'end', value: string) => {
    // Both edges as shown: an edge kept unsaved (invalid) counts with the one now edited.
    const shown = { ...draft, [edge]: value };
    setDraft(shown);
    const next = setDayRange(hours, day, shown);
    setProblem(next === null);
    if (next) {
      setDraft({});
      onChange(next);
    }
  };
  return (
    <div
      data-slot="card-row"
      className="flex min-h-12 flex-wrap items-center justify-between gap-x-4 gap-y-2 px-(--card-spacing) py-2 not-last:border-b not-last:border-border"
      data-testid="working-day"
      data-day={day}
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <label htmlFor={`${ids}-on`} className="text-ui font-medium text-fg">
          {WEEKDAY_LABELS[day]}
        </label>
        {problem ? (
          <span role="alert" className="text-xs text-destructive">
            Enter a start and an end after it.
          </span>
        ) : !enabled ? (
          <span className="text-xs text-fg-tertiary">Not working</span>
        ) : ranges.length > 1 ? (
          <span className="text-xs text-fg-tertiary">
            +{ranges.length - 1} more {ranges.length > 2 ? 'ranges' : 'range'}
          </span>
        ) : null}
      </div>
      <div className="flex items-center gap-2">
        {enabled && first ? (
          <>
            <Input
              type="time"
              className="h-7 w-32"
              aria-label={`${WEEKDAY_LABELS[day]} start`}
              value={draft.start ?? first.start}
              onChange={(e) => edit('start', e.target.value)}
            />
            <span className="text-ui text-fg-tertiary">to</span>
            <Input
              type="time"
              className="h-7 w-32"
              aria-label={`${WEEKDAY_LABELS[day]} end`}
              value={draft.end ?? first.end}
              onChange={(e) => edit('end', e.target.value)}
            />
          </>
        ) : null}
        <Switch
          id={`${ids}-on`}
          aria-label={`Work on ${WEEKDAY_LABELS[day]}`}
          checked={enabled}
          onCheckedChange={(on) => {
            setDraft({});
            setProblem(false);
            onChange(setDayEnabled(hours, day, on, remembered.current));
          }}
        />
      </div>
    </div>
  );
}
