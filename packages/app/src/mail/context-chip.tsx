// SPDX-License-Identifier: AGPL-3.0-only

// The reader header chip: an event related to the open thread (its invitation's event first,
// then one with the same people within −7/+14 days), linking to it in the calendar.
import { calendarLink, floatingOf } from '@cophrase/client';
import { isAllDay } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { cn, eventColor } from '@cophrase/ui';
import { IconCalendarEvent } from '@tabler/icons-react';
import { Link } from '@tanstack/react-router';
import { useCalendarAvailable, useThreadContext } from '../calendar/beside-mail.ts';
import { calendarFormat } from '../calendar/format.ts';
import { displayZone, useCalendarEntries, useCalendarSettings } from '../calendar/hooks.ts';

const dayShort = new Intl.DateTimeFormat(undefined, {
  timeZone: 'UTC',
  weekday: 'short',
  month: 'short',
  day: 'numeric',
});

export function ThreadContextChip({ threadId }: { threadId: Id<'thr'> }) {
  // The calendar store loads only where the server offers calendar.
  return useCalendarAvailable() ? <ContextChip threadId={threadId} /> : null;
}

function ContextChip({ threadId }: { threadId: Id<'thr'> }) {
  const context = useThreadContext(threadId, true);
  const settings = useCalendarSettings();
  const zone = displayZone(settings);
  const { entries } = useCalendarEntries();
  const items = context.data?.items ?? [];
  const first = items[0];
  if (!first) return null;
  const { instance } = first;
  const color = eventColor(
    entries.find((e) => e.calendar.id === instance.calendarId)?.color ?? 'blue',
  );
  const start = floatingOf(instance.start, zone);
  const when = isAllDay(instance.start)
    ? dayShort.format(start)
    : `${dayShort.format(start)}, ${calendarFormat.time(start)}`;
  const title = instance.busyOnly ? 'Busy' : instance.summary || '(No title)';
  const more = items.length - 1;
  return (
    <Link
      to="/calendar"
      search={calendarLink(instance, zone)}
      data-testid="thread-context-chip"
      data-match={first.match}
      title={
        first.match === 'invite' ? 'The event of this invitation' : 'A meeting with these people'
      }
      className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-full border border-border px-2 py-0.5 text-xs text-fg-secondary outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-focus"
    >
      <span aria-hidden className={cn('size-2 shrink-0 rounded-full', color.solid)} />
      <IconCalendarEvent aria-hidden className="size-3.5 shrink-0" stroke={1.75} />
      <span className="min-w-0 truncate">{title}</span>
      <span className="shrink-0 text-fg-tertiary">· {when}</span>
      {more > 0 ? <span className="shrink-0 text-fg-tertiary">+{more}</span> : null}
    </Link>
  );
}
