// SPDX-License-Identifier: AGPL-3.0-only

// One event as a tinted block with a colored leading stripe, in three shapes:
// a block in the hour grid, a bar (all-day row, month lanes) and a compact chip (month cells).
import { IconRepeat, IconVideo } from '@tabler/icons-react';
import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import { eventColor } from './colors.ts';
import type { CalendarViewEvent } from './types.ts';

export interface EventBlockProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'title'> {
  event: CalendarViewEvent;
  shape: 'block' | 'bar' | 'chip';
  selected?: boolean;
  /** A drag preview (ghost) rather than the event itself. */
  ghost?: boolean;
  /** Second line for blocks tall enough ("9:00 – 10:00", location). */
  detail?: string | null;
  /** Shorter form of `detail` ("9:00 AM") for blocks too narrow for the full range. */
  detailShort?: string | null;
  /** Draws resize handles (blocks: top and bottom; bars: left and right). */
  onResizeStart?: (e: React.PointerEvent) => void;
  onResizeEnd?: (e: React.PointerEvent) => void;
  compact?: boolean;
  /** Spoken time ("9:00 AM – 9:15 AM") when the block is too short to show it. */
  timeLabel?: string;
  /**
   * In the Tab order. Views pass true for one event only (the selected one, else the first)
   * and move between events with ] and [ (roving tabindex).
   */
  focusable?: boolean;
}

export const EventBlock = React.forwardRef<HTMLDivElement, EventBlockProps>(function EventBlock(
  {
    event,
    shape,
    selected = false,
    ghost = false,
    detail,
    detailShort,
    onResizeStart,
    onResizeEnd,
    compact = false,
    timeLabel,
    focusable = true,
    className,
    children,
    ...rest
  },
  ref,
) {
  const color = eventColor(event.color);
  const unanswered = event.tentative && !event.declined;
  const label = [
    event.title,
    timeLabel ?? detail,
    event.calendarName ?? null,
    event.recurring ? 'Repeats' : null,
    event.pending ? 'Saving' : null,
    event.declined ? 'Declined' : unanswered ? 'Not answered' : null,
  ]
    .filter(Boolean)
    .join(', ');
  const timeClass = cn(
    'truncate font-normal tabular-nums',
    unanswered ? 'opacity-80' : 'opacity-70',
  );
  const time = detail ? (
    compact ? (
      // Short blocks: the start time beside the title, when the block is wide enough.
      <span className={cn(timeClass, 'hidden shrink-0 @chip/event:inline')}>{detail}</span>
    ) : detailShort ? (
      <>
        <span className={cn(timeClass, '@event/event:hidden')}>{detailShort}</span>
        <span className={cn(timeClass, 'hidden @event/event:inline')}>{detail}</span>
      </>
    ) : (
      <span className={timeClass}>{detail}</span>
    )
  ) : null;
  return (
    <div
      ref={ref}
      role={ghost ? undefined : 'button'}
      tabIndex={ghost || !focusable ? -1 : 0}
      aria-label={ghost ? undefined : label}
      aria-pressed={ghost ? undefined : selected}
      data-slot="calendar-event"
      data-event-key={event.key}
      data-pending={event.pending ? 'true' : undefined}
      data-selected={selected ? 'true' : undefined}
      className={cn(
        'group/event relative flex min-w-0 overflow-hidden rounded-sm text-xs leading-4 outline-none select-none',
        'transition-[box-shadow,filter] focus-visible:ring-2 focus-visible:ring-focus',
        unanswered
          ? cn('border border-dashed bg-app', color.outline, color.text)
          : cn(color.block, 'hover:brightness-97 dark:hover:brightness-115'),
        shape === 'block' && '@container/event h-full flex-col py-0.5 ps-2 pe-1',
        shape === 'block' && compact && 'flex-row items-start gap-1.5',
        shape === 'bar' && 'h-full items-center ps-2 pe-1.5',
        shape === 'chip' && '@container/chip items-center gap-1.5 ps-2 pe-1.5 py-px',
        event.draggable && !ghost && 'cursor-grab active:cursor-grabbing',
        event.pending && !ghost && 'opacity-75',
        event.declined && 'opacity-faded',
        selected && 'shadow-popover ring-1 ring-focus',
        ghost && 'pointer-events-none opacity-80 shadow-popover ring-1 ring-focus',
        className,
      )}
      {...rest}
    >
      <span aria-hidden className={cn('absolute inset-y-0 start-0 w-0.75', color.solid)} />
      <span
        className={cn(
          'flex min-w-0 items-center gap-1 font-medium',
          (shape !== 'block' || compact) && 'truncate',
          event.declined && 'line-through',
        )}
      >
        <span className="truncate">{event.title}</span>
        {event.recurring && !compact ? (
          <IconRepeat aria-hidden className="size-3 shrink-0 opacity-60" stroke={1.75} />
        ) : null}
        {event.hasConference && !compact ? (
          <IconVideo aria-hidden className="size-3 shrink-0 opacity-60" stroke={1.75} />
        ) : null}
      </span>
      {shape === 'block' ? time : null}
      {children}
      {onResizeStart ? (
        <span
          aria-hidden
          data-resize="start"
          onPointerDown={onResizeStart}
          className={cn(
            'absolute opacity-0 group-hover/event:opacity-100',
            shape === 'block'
              ? 'inset-x-0 top-0 h-1.5 cursor-ns-resize'
              : 'inset-y-0 start-0 w-1.5 cursor-ew-resize',
          )}
        />
      ) : null}
      {onResizeEnd ? (
        <span
          aria-hidden
          data-resize="end"
          onPointerDown={onResizeEnd}
          className={cn(
            'absolute opacity-0 group-hover/event:opacity-100',
            shape === 'block'
              ? 'inset-x-0 bottom-0 h-1.5 cursor-ns-resize'
              : 'inset-y-0 end-0 w-1.5 cursor-ew-resize',
          )}
        />
      ) : null}
    </div>
  );
});
