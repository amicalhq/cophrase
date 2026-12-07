// SPDX-License-Identifier: AGPL-3.0-only

// Agenda: the coming days as a list grouped by day, with times, color marks and locations.
import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import { eventColor } from './colors.ts';
import { DAY, segment, startOfDay } from './layout.ts';
import { focusKeyOf, type CalendarFormatters, type CalendarViewEvent } from './types.ts';

export interface AgendaViewProps {
  days: readonly number[];
  events: readonly CalendarViewEvent[];
  now: number;
  selectedKey?: string | null;
  format: CalendarFormatters;
  onSelect: (key: string) => void;
  className?: string;
}

export function AgendaView({
  days,
  events,
  now,
  selectedKey,
  format,
  onSelect,
  className,
}: AgendaViewProps) {
  const today = startOfDay(now);
  const focusKey = focusKeyOf(events, selectedKey);
  const groups = React.useMemo(() => {
    const out: { day: number; items: { event: CalendarViewEvent; allDay: boolean }[] }[] = [];
    for (const day of days) {
      const items = events
        .filter((event) => segment(event, { start: day, end: day + DAY }).length > 0)
        .map((event) => ({
          event,
          allDay: event.allDay || (event.start <= day && event.end >= day + DAY),
        }))
        .sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.event.start - b.event.start);
      if (items.length > 0) out.push({ day, items });
    }
    return out;
  }, [days, events]);

  return (
    <div
      data-slot="calendar-grid"
      data-view="agenda"
      // Its own bottom space, or the room the tray's pills need when that is more.
      className={cn(
        'min-h-0 flex-1 overflow-y-auto px-gutter pb-[max(1.5rem,var(--app-tray-inset,0px))]',
        className,
      )}
    >
      {groups.length === 0 ? (
        <p className="py-12 text-center text-sm text-fg-tertiary">No events in this period</p>
      ) : null}
      <ol className="mx-auto flex w-full max-w-3xl flex-col gap-2">
        {groups.map(({ day, items }) => (
          <li key={day} aria-label={format.dayLong(day)}>
            <h3
              className={cn(
                'sticky top-0 z-10 flex items-baseline gap-2 bg-app px-2 pt-4 pb-1.5 text-xs font-medium text-fg-secondary',
              )}
            >
              {day === today ? <span className="text-accent-text">Today</span> : null}
              <span>{format.dayLong(day)}</span>
            </h3>
            <ul className="flex flex-col">
              {items.map(({ event, allDay }) => {
                const color = eventColor(event.color);
                return (
                  <li key={event.key}>
                    <div
                      role="button"
                      tabIndex={focusKey === event.key ? 0 : -1}
                      data-slot="calendar-event"
                      data-event-key={event.key}
                      aria-pressed={selectedKey === event.key}
                      aria-label={[
                        event.title,
                        allDay
                          ? 'All day'
                          : `${format.time(event.start)} – ${format.time(event.end)}`,
                        event.location,
                        event.calendarName,
                        event.declined ? 'Declined' : null,
                      ]
                        .filter(Boolean)
                        .join(', ')}
                      onClick={() => onSelect(event.key)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onSelect(event.key);
                        }
                      }}
                      className={cn(
                        'flex h-row cursor-default items-center gap-3 rounded-md px-2 text-ui outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-focus',
                        selectedKey === event.key && 'bg-selected',
                        event.pending && 'opacity-75',
                        (event.declined || (!allDay && event.end <= now)) && 'opacity-faded',
                      )}
                    >
                      <span className="w-36 shrink-0 truncate text-xs whitespace-nowrap text-fg-tertiary tabular-nums">
                        {allDay
                          ? 'All day'
                          : `${format.time(event.start)} – ${format.time(event.end)}`}
                      </span>
                      <span
                        aria-hidden
                        className={cn(
                          'h-4 w-0.75 shrink-0 rounded-full',
                          event.tentative && !event.declined
                            ? cn('border border-dashed', color.outline)
                            : color.solid,
                        )}
                      />
                      <span
                        className={cn(
                          'min-w-0 truncate font-medium text-fg',
                          event.declined && 'line-through',
                        )}
                      >
                        {event.title}
                      </span>
                      {event.location ? (
                        <span className="hidden min-w-0 truncate text-xs text-fg-tertiary sm:inline">
                          {event.location}
                        </span>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          </li>
        ))}
      </ol>
    </div>
  );
}
