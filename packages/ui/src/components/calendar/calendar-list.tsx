// SPDX-License-Identifier: AGPL-3.0-only

// The calendar list: calendars grouped by account, each with its color, a visibility toggle and
// a read-only label where the user cannot change its events.
import { IconCheck } from '@tabler/icons-react';
import { cn } from '../../lib/utils.ts';
import { eventColor } from './colors.ts';

export interface CalendarListItem {
  id: string;
  name: string;
  color: string;
  visible: boolean;
  /** "Read-only", "Free/busy only"; null when writable. */
  accessLabel: string | null;
  /** Sync trouble ("Unavailable"). */
  status?: string | null;
}

export interface CalendarListGroup {
  id: string;
  label: string;
  calendars: CalendarListItem[];
}

export interface CalendarListProps {
  groups: readonly CalendarListGroup[];
  onToggle: (id: string, visible: boolean) => void;
  className?: string;
}

export function CalendarList({ groups, onToggle, className }: CalendarListProps) {
  return (
    <div className={cn('flex flex-col gap-4', className)} data-testid="calendar-list">
      {groups.map((group) => (
        <section key={group.id} aria-label={group.label}>
          <h3 className="truncate px-2 pb-0.5 text-xs font-medium text-fg-tertiary">
            {group.label}
          </h3>
          <ul className="flex flex-col">
            {group.calendars.map((calendar) => {
              const color = eventColor(calendar.color);
              return (
                <li key={calendar.id}>
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={calendar.visible}
                    aria-label={`${calendar.name}${calendar.accessLabel ? `, ${calendar.accessLabel}` : ''}`}
                    onClick={() => onToggle(calendar.id, !calendar.visible)}
                    className={cn(
                      'flex h-sidebar-item w-full items-center gap-2.5 rounded-md px-2 text-start text-ui outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-focus',
                      calendar.visible ? 'text-fg-secondary' : 'text-fg-tertiary',
                    )}
                  >
                    <span
                      aria-hidden
                      className={cn(
                        'flex size-3.5 shrink-0 items-center justify-center rounded-sm border transition-colors',
                        color.outline,
                        calendar.visible ? color.solid : 'bg-transparent',
                      )}
                    >
                      {calendar.visible ? (
                        <IconCheck className="size-2.5 text-app" stroke={3.5} />
                      ) : null}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{calendar.name}</span>
                    {calendar.accessLabel ? (
                      <span className="shrink-0 text-2xs text-fg-faint">
                        {calendar.accessLabel}
                      </span>
                    ) : null}
                    {calendar.status ? (
                      <span className="shrink-0 text-2xs text-destructive">{calendar.status}</span>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}
