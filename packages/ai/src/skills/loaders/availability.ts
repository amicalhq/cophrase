// SPDX-License-Identifier: AGPL-3.0-only

// `availability`: the user's working hours and busy times for the next days (no titles: trusted).
import {
  DAY_MS,
  type ContextBuilder,
  type ContextLoader,
  type LoadContextInput,
} from './builder.ts';

async function loadAvailability(
  input: LoadContextInput,
  builder: ContextBuilder,
  days: number,
): Promise<void> {
  if (!input.calendar) {
    builder.notes.push('The calendar is not available.');
    return;
  }
  const result = await input.calendar.availability(input.ctx, {
    from: new Date(input.now),
    to: new Date(input.now + days * DAY_MS),
  });
  builder.availability = result;
  // The user's own busy times (no titles): trusted.
  const busy = result.busy.map((b) => `${b.start} – ${b.end} (${b.status})`).join('\n');
  builder.blocks.push(
    [
      `The user's availability for the next ${days} days (time zone ${result.timeZone}):`,
      `Working hours: ${JSON.stringify(result.workingHours)}`,
      busy ? `Busy:\n${busy}` : 'No busy times.',
      result.partial ? 'Part of this range could not be read; treat it as unknown.' : '',
    ]
      .filter(Boolean)
      .join('\n'),
  );
}

export const availabilityLoader: ContextLoader<'availability'> = (spec, input, builder) =>
  loadAvailability(input, builder, spec.days);
