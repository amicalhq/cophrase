// SPDX-License-Identifier: AGPL-3.0-only AND MIT
// Day and week views: day headers, an all-day row with laned bars, and the hour grid with
// overlapping events side by side, a now line, an optional second time-zone column, and
// pointer drag to move, resize and create.
//
// Structure adapted from ReUI's Event Calendar time grid (event-calendar-time-grid.tsx,
// https://reui.io), restyled onto CoPhrase theme tokens.
//
// MIT License
//
// Copyright (c) 2025 Keenthemes Inc
//
// Permission is hereby granted, free of charge, to any person obtaining a copy of this software
// and associated documentation files (the "Software"), to deal in the Software without
// restriction, including without limitation the rights to use, copy, modify, merge, publish,
// distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the
// Software is furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all copies or
// substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING
// BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
// NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
// DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import { EventBlock } from './event-block.tsx';
import {
  useCalendarGestures,
  wasRecentDrag,
  type GestureCommit,
  type Proposal,
} from './gestures.ts';
import {
  DAY,
  DAY_MINUTES,
  MINUTE,
  addDays,
  indexByDay,
  isBar,
  isWeekend,
  rowBars,
  startOfDay,
  type Segment,
} from './layout.ts';
import {
  focusKeyOf,
  type CalendarFormatters,
  type CalendarViewEvent,
  type TimeRangeChange,
} from './types.ts';

export interface TimeGridProps {
  /** Floating midnights of the columns. */
  days: readonly number[];
  events: readonly CalendarViewEvent[];
  /** Floating "now" in the display zone. */
  now: number;
  selectedKey?: string | null;
  format: CalendarFormatters;
  /** Short label above the hour column ("GMT-5"). */
  zoneLabel?: string;
  /** A second zone: its label and hour labels for the 24 rows. */
  secondaryZone?: { label: string; hours: readonly string[] } | null;
  /** Where the grid scrolls on first show, in minutes. Default 8:00. */
  scrollToMinutes?: number;
  onSelect: (key: string) => void;
  /** A drag moved or resized an event. */
  onChange: (key: string, next: TimeRangeChange) => void;
  /** A drag or click on an empty slot asks for a new event there. */
  onCreate: (range: TimeRangeChange, how: 'drag' | 'click') => void;
  className?: string;
}

const HOURS = Array.from({ length: 24 }, (_, h) => h);

function percent(value: number): string {
  return `${Math.max(0, Math.min(100, value * 100))}%`;
}

function TimedEvents({
  segments,
  selectedKey,
  focusKey,
  hiddenKey,
  format,
  onSelect,
  onPress,
}: {
  segments: readonly Segment<CalendarViewEvent>[];
  selectedKey: string | null | undefined;
  focusKey: string | undefined;
  hiddenKey: string | null;
  format: CalendarFormatters;
  onSelect: (key: string) => void;
  onPress: (
    e: React.PointerEvent,
    event: CalendarViewEvent,
    kind: 'move' | 'resize-start' | 'resize-end',
  ) => void;
}) {
  return (
    <>
      {segments.map((seg) => {
        const event = seg.event;
        // Blocks shorter than 30 minutes have no resize handles (they would be all handle).
        const minutes = seg.endMin - seg.startMin;
        const left = seg.column / seg.columnCount;
        const width = seg.columnSpan / seg.columnCount;
        return (
          <div
            key={`${event.key}:${seg.day}`}
            className={cn('absolute px-px', hiddenKey === event.key && 'opacity-40')}
            style={{
              top: percent(seg.startMin / DAY_MINUTES),
              // Shorter events still get a readable line.
              height: percent(Math.max(minutes, 22) / DAY_MINUTES),
              left: percent(left),
              width: percent(width),
              zIndex: 10 + seg.column,
            }}
          >
            {/* Opaque under the tint, so hour lines do not show through. */}
            <div className="h-full rounded-sm bg-app">
              <EventBlock
                event={event}
                shape="block"
                compact={minutes < 45}
                selected={selectedKey === event.key}
                focusable={focusKey === event.key && seg.isStart}
                timeLabel={`${format.time(event.start)} – ${format.time(event.end)}`}
                detail={
                  minutes >= 45
                    ? `${format.time(event.start)} – ${format.time(event.end)}`
                    : format.time(event.start)
                }
                detailShort={minutes >= 45 ? format.time(event.start) : null}
                onClick={(e) => {
                  e.stopPropagation();
                  if (!wasRecentDrag()) onSelect(event.key);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelect(event.key);
                  }
                }}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  if (event.draggable) onPress(e, event, 'move');
                }}
                {...(event.draggable && seg.isStart && minutes >= 30
                  ? { onResizeStart: (e: React.PointerEvent) => onPress(e, event, 'resize-start') }
                  : {})}
                {...(event.draggable && seg.isEnd && minutes >= 30
                  ? { onResizeEnd: (e: React.PointerEvent) => onPress(e, event, 'resize-end') }
                  : {})}
              />
            </div>
          </div>
        );
      })}
    </>
  );
}

function Ghost({
  proposal,
  day,
  events,
  format,
}: {
  proposal: Proposal;
  day: number;
  events: readonly CalendarViewEvent[];
  format: CalendarFormatters;
}) {
  if (proposal.allDay) return null;
  const start = Math.max(proposal.start, day);
  const end = Math.min(proposal.end, day + DAY);
  if (end <= start) return null;
  const base = proposal.key ? events.find((e) => e.key === proposal.key) : undefined;
  const ghost: CalendarViewEvent = {
    ...(base ?? {
      title: 'New event',
      color: 'blue',
      location: null,
      pending: false,
      declined: false,
      tentative: false,
      busyOnly: false,
      draggable: false,
      recurring: false,
      hasConference: false,
    }),
    key: `ghost:${proposal.key ?? 'new'}`,
    start: proposal.start,
    end: proposal.end,
    allDay: false,
  };
  return (
    <div
      data-testid="calendar-drag-ghost"
      className="pointer-events-none absolute inset-x-0 z-40 px-px"
      style={{
        top: percent((start - day) / MINUTE / DAY_MINUTES),
        height: percent((end - start) / MINUTE / DAY_MINUTES),
      }}
    >
      <EventBlock
        ghost
        event={ghost}
        shape="block"
        detail={`${format.time(proposal.start)} – ${format.time(proposal.end)}`}
      />
    </div>
  );
}

export function TimeGrid({
  days,
  events,
  now,
  selectedKey,
  format,
  zoneLabel,
  secondaryZone,
  scrollToMinutes = 8 * 60,
  onSelect,
  onChange,
  onCreate,
  className,
}: TimeGridProps) {
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const commit = React.useCallback(
    (c: GestureCommit) => {
      if (c.kind === 'create') onCreate({ start: c.start, end: c.end, allDay: c.allDay }, 'drag');
      else if (c.key) onChange(c.key, { start: c.start, end: c.end, allDay: c.allDay });
    },
    [onChange, onCreate],
  );
  const gestures = useCalendarGestures({ onCommit: commit });
  const proposal = gestures.proposal;

  const range = React.useMemo(
    () => ({ start: days[0] ?? 0, end: addDays(days.at(-1) ?? 0, 1) }),
    [days],
  );
  const timed = React.useMemo(
    () =>
      indexByDay(
        events.filter((e) => !isBar(e)),
        range,
      ),
    [events, range],
  );
  const bars = React.useMemo(() => rowBars(events, days), [events, days]);
  const lanes = bars.reduce((max, bar) => Math.max(max, bar.lane + 1), 0);
  const today = startOfDay(now);

  const focusKey = focusKeyOf(events, selectedKey);
  /** Earliest timed start (minutes) in the shown days. */
  const firstMinute = React.useMemo(() => {
    let first: number | undefined;
    for (const bucket of timed.values()) {
      for (const seg of bucket.timed) first = Math.min(first ?? seg.startMin, seg.startMin);
    }
    return first;
  }, [timed]);

  // Where the hour grid opens: 45 minutes before the first event or `scrollToMinutes`, whichever
  // is earlier, with "now" kept in view on today. Placed when the period changes and once more
  // when its events first arrive; never again while the user scrolls around.
  const placed = React.useRef<{ period: string; withEvents: boolean } | null>(null);
  const period = `${days[0]}:${days.length}`;
  React.useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const withEvents = firstMinute !== undefined;
    const last = placed.current;
    if (last && last.period === period && (last.withEvents || !withEvents)) return;
    placed.current = { period, withEvents };
    const visible = (el.clientHeight / Math.max(1, el.scrollHeight)) * DAY_MINUTES;
    let target = Math.min(scrollToMinutes, firstMinute ?? scrollToMinutes) - 45;
    if (days.includes(today)) {
      const nowMin = (now - today) / MINUTE;
      if (nowMin < target || nowMin > target + visible - 30) target = nowMin - 60;
    }
    target = Math.max(0, Math.min(target, DAY_MINUTES - visible));
    el.scrollTop = (target / DAY_MINUTES) * el.scrollHeight;
  });

  const hiddenKey = proposal?.key ?? null;
  const ghostBar =
    proposal && proposal.allDay
      ? rowBars(
          [
            {
              key: 'ghost',
              start: proposal.start,
              end: proposal.end,
              allDay: true,
            },
          ],
          days,
        )[0]
      : undefined;
  const ghostSource = proposal?.key ? events.find((e) => e.key === proposal.key) : undefined;

  return (
    <div
      data-slot="calendar-grid"
      data-view="time-grid"
      className={cn('flex min-h-0 min-w-0 flex-1 flex-col', className)}
    >
      {/* Day headers */}
      <div className="flex border-b border-border">
        <div
          className={cn(
            'flex shrink-0 items-center justify-end gap-1 pe-2 text-2xs text-fg-tertiary',
            secondaryZone ? 'w-24' : 'w-14',
          )}
        >
          {secondaryZone ? <span className="w-10 text-end">{secondaryZone.label}</span> : null}
          {zoneLabel ? <span className="w-10 text-end">{zoneLabel}</span> : null}
        </div>
        {days.map((day) => {
          const isToday = day === today;
          return (
            <div
              key={day}
              aria-current={isToday ? 'date' : undefined}
              className={cn(
                'flex min-w-0 flex-1 items-center justify-center gap-1.5 border-s border-grid-line py-1.5 text-ui',
                isWeekend(day) && 'bg-weekend',
              )}
            >
              <span className={cn('truncate text-fg-tertiary', isToday && 'text-accent-text')}>
                {format.weekdayShort(day)}
              </span>
              <span
                className={cn(
                  'flex size-6 shrink-0 items-center justify-center rounded-full font-medium tabular-nums',
                  isToday ? 'bg-brand text-primary-foreground' : 'text-fg-secondary',
                )}
              >
                {format.dayOfMonth(day)}
              </span>
            </div>
          );
        })}
      </div>

      {/* All-day row */}
      <div className="flex border-b border-border" data-testid="calendar-all-day">
        <div
          className={cn(
            'flex shrink-0 items-start justify-end pe-2 pt-1 text-2xs whitespace-nowrap text-fg-tertiary',
            secondaryZone ? 'w-24' : 'w-14',
          )}
        >
          All day
        </div>
        <div className="relative flex min-w-0 flex-1">
          {days.map((day) => (
            <div
              key={day}
              data-cal-cell-day={day}
              className={cn(
                'min-h-lane flex-1 border-s border-grid-line py-0.5',
                isWeekend(day) && 'bg-weekend',
              )}
              onPointerDown={(e) => gestures.pressSlot(e, day, true)}
              onClick={() => {
                if (!wasRecentDrag())
                  onCreate({ start: day, end: day + DAY, allDay: true }, 'click');
              }}
            />
          ))}
          <div
            className="pointer-events-none absolute inset-0 py-0.5"
            style={{ minHeight: `calc(var(--spacing-lane) * ${Math.max(1, lanes)} + 0.25rem)` }}
          >
            {bars.map((bar) => (
              <div
                key={bar.event.key}
                className={cn(
                  'pointer-events-auto absolute h-lane px-0.5 py-px',
                  hiddenKey === bar.event.key && 'opacity-40',
                )}
                style={{
                  left: percent(bar.colStart / days.length),
                  width: percent(bar.colSpan / days.length),
                  top: `calc(var(--spacing-lane) * ${bar.lane} + 0.125rem)`,
                }}
              >
                <EventBlock
                  event={bar.event}
                  shape="bar"
                  selected={selectedKey === bar.event.key}
                  focusable={focusKey === bar.event.key}
                  timeLabel="All day"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (!wasRecentDrag()) onSelect(bar.event.key);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelect(bar.event.key);
                    }
                  }}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    if (bar.event.draggable) gestures.pressEvent(e, bar.event, 'move');
                  }}
                  {...(bar.event.draggable && bar.isEnd
                    ? {
                        onResizeEnd: (e: React.PointerEvent) =>
                          gestures.pressEvent(e, bar.event, 'resize-end'),
                      }
                    : {})}
                />
              </div>
            ))}
            {ghostBar ? (
              <div
                data-testid="calendar-drag-ghost"
                className="absolute h-lane px-0.5 py-px"
                style={{
                  left: percent(ghostBar.colStart / days.length),
                  width: percent(ghostBar.colSpan / days.length),
                  top: `calc(var(--spacing-lane) * ${lanes} + 0.125rem)`,
                }}
              >
                <EventBlock
                  ghost
                  shape="bar"
                  event={{
                    ...(ghostSource ?? {
                      title: 'New event',
                      color: 'blue',
                      location: null,
                      pending: false,
                      declined: false,
                      tentative: false,
                      busyOnly: false,
                      draggable: false,
                      recurring: false,
                      hasConference: false,
                    }),
                    key: 'ghost',
                    start: proposal!.start,
                    end: proposal!.end,
                    allDay: true,
                  }}
                />
              </div>
            ) : null}
          </div>
          <div
            aria-hidden
            className="invisible"
            style={{
              height: `calc(var(--spacing-lane) * ${Math.max(1, lanes + (ghostBar ? 1 : 0))} + 0.25rem)`,
            }}
          />
        </div>
      </div>

      {/* Hour grid */}
      <div
        ref={scrollRef}
        data-cal-scroll
        data-tray-inset
        className="min-h-0 flex-1 overflow-y-auto"
      >
        <div className="relative flex">
          {secondaryZone ? (
            <div aria-hidden className="w-10 shrink-0">
              {HOURS.map((h) => (
                <div key={h} className="relative h-hour">
                  {h > 0 ? (
                    <span className="absolute -top-2 end-1 text-2xs text-fg-faint tabular-nums">
                      {secondaryZone.hours[h]}
                    </span>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
          <div aria-hidden className="w-14 shrink-0">
            {HOURS.map((h) => (
              <div key={h} className="relative h-hour">
                {h > 0 ? (
                  <span className="absolute -top-2 end-2 text-2xs text-fg-tertiary tabular-nums">
                    {format.hour(h * 60)}
                  </span>
                ) : null}
              </div>
            ))}
          </div>
          {days.map((day) => {
            const bucket = timed.get(day);
            return (
              <div
                key={day}
                role="group"
                aria-label={format.dayLong(day)}
                data-cal-time-day={day}
                className={cn(
                  'relative min-w-0 flex-1 border-s border-grid-line',
                  isWeekend(day) && 'bg-weekend',
                )}
                onPointerDown={(e) => gestures.pressSlot(e, day, false)}
                onClick={(e) => {
                  if (wasRecentDrag()) return;
                  const rect = e.currentTarget.getBoundingClientRect();
                  const minutes = ((e.clientY - rect.top) / rect.height) * DAY_MINUTES;
                  const start = day + Math.floor(minutes / 30) * 30 * MINUTE;
                  onCreate({ start, end: start + 30 * MINUTE, allDay: false }, 'click');
                }}
              >
                {HOURS.map((h) => (
                  <div key={h} aria-hidden className="h-hour border-b border-grid-line" />
                ))}
                <div className="absolute inset-0 me-2">
                  <TimedEvents
                    segments={bucket?.timed ?? []}
                    selectedKey={selectedKey}
                    focusKey={focusKey}
                    hiddenKey={hiddenKey}
                    format={format}
                    onSelect={onSelect}
                    onPress={(e, event, kind) => gestures.pressEvent(e, event, kind)}
                  />
                  {proposal && !proposal.allDay ? (
                    <Ghost proposal={proposal} day={day} events={events} format={format} />
                  ) : null}
                </div>
                {day === today ? (
                  <div
                    aria-hidden
                    data-testid="calendar-now-line"
                    className="pointer-events-none absolute inset-x-0 z-30 border-t-2 border-brand"
                    style={{ top: percent((now - day) / MINUTE / DAY_MINUTES) }}
                  >
                    <span className="absolute -top-1.25 -start-1 size-2 rounded-full bg-brand ring-2 ring-app" />
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
