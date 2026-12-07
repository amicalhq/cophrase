// SPDX-License-Identifier: AGPL-3.0-only

// The small month in the calendar sidebar: pick a day, step months, see today and the period
// the main view shows.
import { IconChevronLeft, IconChevronRight } from '@tabler/icons-react';
import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import { Button } from '../ui/button.tsx';
import { DAY, addMonths, startOfDay, startOfMonth, startOfWeek } from './layout.ts';

export interface MiniMonthProps {
  /** Floating midnight of the selected day (the main view's anchor). */
  selected: number;
  /** The main view's visible range, tinted. */
  range?: { start: number; end: number } | null;
  now: number;
  weekStartsOn: number;
  /** "November 2026" */
  formatMonth: (floating: number) => string;
  /** "M", "T", … */
  formatWeekdayNarrow: (floating: number) => string;
  formatDayLong: (floating: number) => string;
  onSelect: (day: number) => void;
  className?: string;
}

export function MiniMonth({
  selected,
  range,
  now,
  weekStartsOn,
  formatMonth,
  formatWeekdayNarrow,
  formatDayLong,
  onSelect,
  className,
}: MiniMonthProps) {
  const [shown, setShown] = React.useState(() => startOfMonth(selected));
  React.useEffect(() => setShown(startOfMonth(selected)), [selected]);
  const first = startOfWeek(shown, weekStartsOn);
  const days = Array.from({ length: 42 }, (_, i) => first + i * DAY);
  const nextMonth = addMonths(shown, 1);
  const today = startOfDay(now);

  return (
    <div className={cn('select-none', className)} data-testid="calendar-mini-month">
      <div className="flex items-center justify-between ps-2 pb-1">
        <span className="text-ui font-medium text-fg">{formatMonth(shown)}</span>
        <div className="flex text-fg-tertiary">
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Previous month"
            onClick={() => setShown(addMonths(shown, -1))}
          >
            <IconChevronLeft />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Next month"
            onClick={() => setShown(nextMonth)}
          >
            <IconChevronRight />
          </Button>
        </div>
      </div>
      <div className="grid grid-cols-7 text-center text-2xs text-fg-faint" aria-hidden>
        {days.slice(0, 7).map((day) => (
          <span key={day} className="py-0.5">
            {formatWeekdayNarrow(day)}
          </span>
        ))}
      </div>
      <div className="grid grid-cols-7" role="group" aria-label={formatMonth(shown)}>
        {days.map((day, index) => {
          const inMonth = day >= shown && day < nextMonth;
          const inRange = range ? day >= range.start && day < range.end : false;
          const isSelected = day === startOfDay(selected);
          return (
            <button
              key={day}
              type="button"
              aria-pressed={isSelected}
              aria-current={day === today ? 'date' : undefined}
              aria-label={formatDayLong(day)}
              onClick={() => onSelect(day)}
              className={cn(
                'flex h-7 items-center justify-center text-xs tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-focus',
                inRange && 'bg-hover',
                inRange && (index % 7 === 0 || day === range?.start) && 'rounded-s-md',
                inRange && (index % 7 === 6 || day + DAY === range?.end) && 'rounded-e-md',
                inMonth ? 'text-fg-secondary' : 'text-fg-faint',
              )}
            >
              <span
                className={cn(
                  'flex size-6 items-center justify-center rounded-full hover:bg-hover',
                  day === today && 'bg-brand font-medium text-primary-foreground hover:bg-brand',
                  isSelected && day !== today && 'bg-selected font-medium text-fg',
                )}
              >
                {new Date(day).getUTCDate()}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
