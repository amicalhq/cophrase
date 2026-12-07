// SPDX-License-Identifier: AGPL-3.0-only AND MIT
// Month view: week rows of day cells with laned multi-day bars, timed events as chips, "+N more"
// for a full cell, and drag to move events between days or create a multi-day event.
//
// Structure adapted from ReUI's Event Calendar month view (event-calendar-month-view.tsx,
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
import { useCalendarGestures, wasRecentDrag, type GestureCommit } from './gestures.ts';
import { DAY, addDays, indexByDay, isBar, isWeekend, rowBars, startOfDay } from './layout.ts';
import {
  focusKeyOf,
  type CalendarFormatters,
  type CalendarViewEvent,
  type TimeRangeChange,
} from './types.ts';

export interface MonthViewProps {
  /** Floating midnights of every visible day (whole weeks). */
  days: readonly number[];
  /** The month shown (days outside it are muted). */
  month: { start: number; end: number };
  events: readonly CalendarViewEvent[];
  now: number;
  selectedKey?: string | null;
  format: CalendarFormatters;
  /** Most rows (bars and chips) per cell before "+N more". Default: as many as fit. */
  maxRows?: number;
  onSelect: (key: string) => void;
  onChange: (key: string, next: TimeRangeChange) => void;
  onCreate: (range: TimeRangeChange, how: 'drag' | 'click') => void;
  /** "+N more" and the date number open that day. */
  onShowDay: (day: number) => void;
  className?: string;
}

export function MonthView({
  days,
  month,
  events,
  now,
  selectedKey,
  format,
  maxRows: fixedRows,
  onSelect,
  onChange,
  onCreate,
  onShowDay,
  className,
}: MonthViewProps) {
  const commit = React.useCallback(
    (c: GestureCommit) => {
      if (c.kind === 'create') onCreate({ start: c.start, end: c.end, allDay: true }, 'drag');
      else if (c.key) {
        const source = events.find((e) => e.key === c.key);
        if (!source) return;
        // Timed events keep their time of day when moved to another day.
        const delta = startOfDay(c.start) - startOfDay(source.start);
        onChange(
          c.key,
          isBar(source)
            ? { start: c.start, end: c.end, allDay: source.allDay }
            : { start: source.start + delta, end: source.end + delta, allDay: false },
        );
      }
    },
    [events, onChange, onCreate],
  );
  const gestures = useCalendarGestures({ onCommit: commit });
  // Rows per cell follow the cell height (taller rows on a tall window show more events).
  const rowsRef = React.useRef<HTMLDivElement>(null);
  const [fitRows, setFitRows] = React.useState(3);
  React.useLayoutEffect(() => {
    const el = rowsRef.current;
    if (!el || fixedRows !== undefined || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      if (el.clientHeight === 0) return;
      const weekCount = Math.max(1, el.childElementCount);
      const rowHeight = el.clientHeight / weekCount;
      // Date number (2rem) and a "+N more" line (1.25rem) above and below 1.25rem rows.
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      setFitRows(Math.max(2, Math.floor((rowHeight - 3.5 * rem) / (1.25 * rem))));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [fixedRows]);
  const maxRows = fixedRows ?? fitRows;
  const proposal = gestures.proposal;
  const weeks = React.useMemo(() => {
    const out: number[][] = [];
    for (let i = 0; i < days.length; i += 7) out.push(days.slice(i, i + 7));
    return out;
  }, [days]);
  const range = { start: days[0] ?? 0, end: addDays(days.at(-1) ?? 0, 1) };
  const timed = React.useMemo(
    () =>
      indexByDay(
        events.filter((e) => !isBar(e)),
        range,
      ),
    // range follows days.
    [events, days],
  );
  const today = startOfDay(now);
  const focusKey = focusKeyOf(events, selectedKey);
  const weekdays = weeks[0] ?? [];
  // A timed chip dragged in month view moves as a whole-day block.
  const asDayBlock = (event: CalendarViewEvent) =>
    isBar(event)
      ? event
      : { ...event, start: startOfDay(event.start), end: startOfDay(event.start) + DAY };

  return (
    <div
      data-slot="calendar-grid"
      data-view="month"
      className={cn('flex min-h-0 min-w-0 flex-1 flex-col', className)}
    >
      <div className="grid grid-cols-7 border-b border-border">
        {weekdays.map((day) => (
          <div key={day} className="truncate px-2 py-1.5 text-2xs text-fg-tertiary" aria-hidden>
            {format.weekdayShort(day)}
          </div>
        ))}
      </div>
      <div ref={rowsRef} className="grid min-h-0 flex-1 auto-rows-fr">
        {weeks.map((week) => {
          const bars = rowBars(events, week);
          const ghost =
            proposal && week.some((d) => d >= startOfDay(proposal.start) && d < proposal.end)
              ? rowBars(
                  [
                    {
                      key: 'ghost',
                      start: startOfDay(proposal.start),
                      end: Math.max(proposal.end, startOfDay(proposal.start) + DAY),
                      allDay: true,
                    },
                  ],
                  week,
                )[0]
              : undefined;
          const lanesPerDay = week.map((_, i) =>
            bars.reduce(
              (max, b) =>
                i >= b.colStart && i < b.colStart + b.colSpan ? Math.max(max, b.lane + 1) : max,
              0,
            ),
          );
          return (
            <div
              key={week[0]}
              className="relative grid min-h-24 grid-cols-7 border-b border-grid-line last:border-b-0"
            >
              {week.map((day, i) => {
                const chips = timed.get(day)?.timed ?? [];
                const usedLanes = Math.min(lanesPerDay[i] ?? 0, maxRows);
                const room = Math.max(0, maxRows - usedLanes);
                const hiddenBars = Math.max(0, (lanesPerDay[i] ?? 0) - maxRows);
                const shown = chips.slice(0, room);
                const more = chips.length - shown.length + hiddenBars;
                const inMonth = day >= month.start && day < month.end;
                return (
                  <div
                    key={day}
                    role="group"
                    aria-label={format.dayLong(day)}
                    data-cal-cell-day={day}
                    className={cn(
                      'flex min-w-0 flex-col gap-px border-s border-grid-line px-1 pb-1 first:border-s-0',
                      isWeekend(day) && 'bg-weekend',
                    )}
                    onPointerDown={(e) => gestures.pressSlot(e, day, true)}
                    onClick={() => {
                      if (!wasRecentDrag())
                        onCreate({ start: day, end: day + DAY, allDay: true }, 'click');
                    }}
                  >
                    <button
                      type="button"
                      className={cn(
                        'mt-1 flex size-6 shrink-0 items-center justify-center self-start rounded-full text-xs tabular-nums outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-focus',
                        day === today
                          ? 'bg-brand font-medium text-primary-foreground hover:bg-brand'
                          : inMonth
                            ? 'text-fg-secondary'
                            : 'text-fg-faint',
                      )}
                      aria-label={`Open ${format.dayLong(day)}`}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        onShowDay(day);
                      }}
                    >
                      {format.dayOfMonth(day)}
                    </button>
                    <div
                      aria-hidden
                      style={{ height: `calc(var(--spacing-lane) * ${usedLanes})` }}
                    />
                    {shown.map((seg) => {
                      const event = seg.event;
                      return (
                        <EventBlock
                          key={event.key}
                          event={event}
                          shape="chip"
                          compact
                          className={cn(
                            'bg-transparent text-fg hover:bg-hover',
                            proposal?.key === event.key && 'opacity-40',
                          )}
                          selected={selectedKey === event.key}
                          focusable={focusKey === event.key}
                          timeLabel={`${format.time(event.start)} – ${format.time(event.end)}`}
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
                            if (event.draggable) gestures.pressEvent(e, asDayBlock(event), 'move');
                          }}
                          detail={null}
                        >
                          <span
                            className={cn(
                              'ms-auto hidden shrink-0 text-2xs text-fg-tertiary tabular-nums @chip/chip:inline',
                            )}
                          >
                            {format.time(event.start)}
                          </span>
                        </EventBlock>
                      );
                    })}
                    {more > 0 ? (
                      <button
                        type="button"
                        className="self-start rounded-sm ps-2 pe-1.5 text-2xs font-medium text-fg-tertiary outline-none hover:bg-hover hover:text-fg-secondary focus-visible:ring-2 focus-visible:ring-focus"
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          onShowDay(day);
                        }}
                      >
                        +{more} more
                      </button>
                    ) : null}
                  </div>
                );
              })}
              <div className="pointer-events-none absolute inset-x-0 top-8">
                {bars
                  .filter((bar) => bar.lane < maxRows)
                  .map((bar) => (
                    <div
                      key={bar.event.key}
                      className={cn(
                        'pointer-events-auto absolute h-lane px-0.5 py-px',
                        proposal?.key === bar.event.key && 'opacity-40',
                      )}
                      style={{
                        left: `${(bar.colStart / 7) * 100}%`,
                        width: `${(bar.colSpan / 7) * 100}%`,
                        top: `calc(var(--spacing-lane) * ${bar.lane})`,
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
                {ghost ? (
                  <div
                    data-testid="calendar-drag-ghost"
                    className="absolute h-lane px-0.5 py-px"
                    style={{
                      left: `${(ghost.colStart / 7) * 100}%`,
                      width: `${(ghost.colSpan / 7) * 100}%`,
                      top: `calc(var(--spacing-lane) * ${Math.min(maxRows, bars.length)})`,
                    }}
                  >
                    <div className="h-full rounded-sm bg-accent-soft ring-1 ring-focus" />
                  </div>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
