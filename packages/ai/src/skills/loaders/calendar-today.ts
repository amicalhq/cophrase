// SPDX-License-Identifier: AGPL-3.0-only

// `calendarToday`: the user's instances of their local day (cancelled ones left out). Adds a
// note when the calendar module is not composed.
import { localDay } from '../../runtime/settings.ts';
import type { ContextBuilder, ContextLoader, LoadContextInput } from './builder.ts';

async function loadCalendarToday(input: LoadContextInput, builder: ContextBuilder): Promise<void> {
  if (!input.calendar) {
    builder.notes.push('The calendar is not available.');
    return;
  }
  const day = localDay(input.now, input.timeZone);
  const instances = await input.calendar.instances(input.ctx, {
    from: new Date(day.start),
    to: new Date(day.end),
  });
  const live = instances.filter((instance) => instance.status !== 'cancelled');
  builder.addEvents(live, `Today's calendar (${input.timeZone}):`);
}

export const calendarTodayLoader: ContextLoader<'calendarToday'> = async (
  _spec,
  input,
  builder,
) => {
  if (input.invocation.includeCalendar === false) {
    builder.notes.push('The user left the calendar out of this brief.');
    return;
  }
  await loadCalendarToday(input, builder);
};
