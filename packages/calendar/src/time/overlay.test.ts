// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { expandSeries, type ExpandWindow, type SeriesInput } from './expand.ts';
import {
  MAX_ORIGINAL_CHECKS,
  overlayExceptions,
  type ExceptionInput,
  type OverlaidInstance,
} from './overlay.ts';

/** CI sets TIMING_SCALE: a shared CI runner is several times slower than a developer machine. */
const TIMING_SCALE = Number(process.env.TIMING_SCALE) || 1;

// Daily 09:00–09:30 in New York from Mon 2025-01-06 (14:00Z).
const SERIES: SeriesInput = {
  start: { instant: '2025-01-06T14:00:00Z', timeZone: 'America/New_York' },
  end: { instant: '2025-01-06T14:30:00Z', timeZone: 'America/New_York' },
  recurrence: ['RRULE:FREQ=DAILY;COUNT=20'],
};
// Wed 2025-01-08 00:00 NY to Sat 2025-01-11 00:00 NY.
const WINDOW: ExpandWindow = {
  from: new Date('2025-01-08T05:00:00Z'),
  to: new Date('2025-01-11T05:00:00Z'),
};

const at = (iso: string) => ({ instant: iso, timeZone: 'America/New_York' });

function labels(instances: OverlaidInstance<string>[]): string[] {
  return instances.map((i) =>
    i.kind === 'occurrence' ? `occ ${i.occurrence.key}` : `exc ${i.value} (${i.key})`,
  );
}

function run(exceptions: ExceptionInput<string>[], cancelled: { instant: string }[] = []) {
  const expanded = expandSeries(SERIES, WINDOW);
  if (!expanded.ok) throw new Error(expanded.reason);
  return labels(
    overlayExceptions(expanded.occurrences, exceptions, cancelled, WINDOW, { series: SERIES })
      .instances,
  );
}

describe('orphaned exceptions', () => {
  const overlay = (exceptions: ExceptionInput<string>[], withSeries = true) => {
    const expanded = expandSeries(SERIES, WINDOW);
    if (!expanded.ok) throw new Error(expanded.reason);
    const result = overlayExceptions(
      expanded.occurrences,
      exceptions,
      [],
      WINDOW,
      withSeries ? { series: SERIES } : {},
    );
    return { instances: labels(result.instances), orphans: result.orphans };
  };

  it('flags an exception whose original start is no occurrence instead of showing it', () => {
    // 10:00 is not an occurrence of the 09:00 series; showing it would double Jan 9.
    const result = overlay([
      {
        originalStart: at('2025-01-09T15:00:00Z'),
        start: at('2025-01-09T16:00:00Z'),
        end: at('2025-01-09T16:30:00Z'),
        value: 'stray',
      },
    ]);
    expect(result.orphans).toEqual([{ key: '2025-01-09T15:00:00.000Z', value: 'stray' }]);
    expect(result.instances).toEqual([
      'occ 2025-01-08T14:00:00.000Z',
      'occ 2025-01-09T14:00:00.000Z',
      'occ 2025-01-10T14:00:00.000Z',
    ]);
  });

  it('checks originals outside the window against the series when given', () => {
    const stray = {
      originalStart: at('2025-01-20T15:00:00Z'),
      start: at('2025-01-09T18:00:00Z'),
      end: at('2025-01-09T18:30:00Z'),
      value: 'stray-outside',
    };
    expect(overlay([stray]).orphans).toEqual([
      { key: '2025-01-20T15:00:00.000Z', value: 'stray-outside' },
    ]);
    // Without the series it cannot tell, and shows it.
    expect(overlay([stray], false).orphans).toEqual([]);
    // Past COUNT=20 (the series ends Jan 25) is no occurrence either.
    expect(
      overlay([{ ...stray, originalStart: at('2025-01-30T14:00:00Z'), value: 'past-end' }]).orphans,
    ).toHaveLength(1);
  });
});

describe('orphan check budget', () => {
  it('checks at most MAX_ORIGINAL_CHECKS originals outside the window, under one deadline', () => {
    const expanded = expandSeries(SERIES, WINDOW);
    if (!expanded.ok) throw new Error(expanded.reason);
    // 300 exceptions shown in the window whose originals (10:00, never an occurrence) lie
    // outside it: each would need its own expansion.
    const strays: ExceptionInput<string>[] = Array.from({ length: 300 }, (_, i) => ({
      originalStart: at(
        new Date(Date.parse('2025-02-01T15:00:00Z') + i * 86_400_000).toISOString(),
      ),
      start: at('2025-01-09T18:00:00Z'),
      end: at('2025-01-09T18:30:00Z'),
      value: `stray-${i}`,
    }));
    const started = performance.now();
    const result = overlayExceptions(expanded.occurrences, strays, [], WINDOW, { series: SERIES });
    expect(performance.now() - started).toBeLessThan(1000 * TIMING_SCALE);
    expect(result.orphans.length).toBeLessThanOrEqual(MAX_ORIGINAL_CHECKS);
    // Unchecked ones count as verified and are shown.
    expect(
      result.orphans.length + result.instances.filter((i) => i.kind === 'exception').length,
    ).toBe(300);
  });

  it('skips the check for exceptions that neither show nor replace anything in the window', () => {
    const expanded = expandSeries(SERIES, WINDOW);
    if (!expanded.ok) throw new Error(expanded.reason);
    const far = {
      originalStart: at('2025-03-01T15:00:00Z'),
      start: at('2025-03-01T16:00:00Z'),
      end: at('2025-03-01T16:30:00Z'),
      value: 'far',
    };
    expect(
      overlayExceptions(expanded.occurrences, [far], [], WINDOW, { series: SERIES }).orphans,
    ).toEqual([]);
  });
});

describe('overlayExceptions', () => {
  it('sorts by instant, not by string (dates and offsets mixed)', () => {
    const expanded = expandSeries(SERIES, WINDOW);
    if (!expanded.ok) throw new Error(expanded.reason);
    const result = overlayExceptions(
      expanded.occurrences,
      [
        {
          // Moved to Jan 8 07:00 written with an offset: string order would put it last.
          originalStart: at('2025-01-10T14:00:00Z'),
          start: { instant: '2025-01-08T07:00:00-05:00', timeZone: 'America/New_York' },
          end: { instant: '2025-01-08T07:30:00-05:00', timeZone: 'America/New_York' },
          value: 'early',
        },
      ],
      [],
      WINDOW,
    );
    expect(labels(result.instances)).toEqual([
      'exc early (2025-01-10T14:00:00.000Z)',
      'occ 2025-01-08T14:00:00.000Z',
      'occ 2025-01-09T14:00:00.000Z',
    ]);
  });

  it('shows plain occurrences when nothing changed', () => {
    expect(run([])).toEqual([
      'occ 2025-01-08T14:00:00.000Z',
      'occ 2025-01-09T14:00:00.000Z',
      'occ 2025-01-10T14:00:00.000Z',
    ]);
  });

  it('replaces an occurrence moved within the window', () => {
    expect(
      run([
        {
          originalStart: at('2025-01-09T14:00:00Z'),
          start: at('2025-01-09T19:00:00Z'),
          end: at('2025-01-09T19:30:00Z'),
          value: 'later',
        },
      ]),
    ).toEqual([
      'occ 2025-01-08T14:00:00.000Z',
      'exc later (2025-01-09T14:00:00.000Z)',
      'occ 2025-01-10T14:00:00.000Z',
    ]);
  });

  it('hides an occurrence moved out of the window', () => {
    expect(
      run([
        {
          originalStart: at('2025-01-10T14:00:00Z'),
          start: at('2025-01-20T14:00:00Z'),
          end: at('2025-01-20T14:30:00Z'),
          value: 'moved-out',
        },
      ]),
    ).toEqual(['occ 2025-01-08T14:00:00.000Z', 'occ 2025-01-09T14:00:00.000Z']);
  });

  it('shows an exception moved into the window from outside it', () => {
    expect(
      run([
        {
          originalStart: at('2025-01-15T14:00:00Z'),
          start: at('2025-01-08T20:00:00Z'),
          end: at('2025-01-08T21:00:00Z'),
          value: 'moved-in',
        },
      ]),
    ).toEqual([
      'occ 2025-01-08T14:00:00.000Z',
      'exc moved-in (2025-01-15T14:00:00.000Z)',
      'occ 2025-01-09T14:00:00.000Z',
      'occ 2025-01-10T14:00:00.000Z',
    ]);
  });

  it('hides cancelled occurrences and cancelled exceptions', () => {
    expect(
      run(
        [
          {
            originalStart: at('2025-01-10T14:00:00Z'),
            start: at('2025-01-10T14:00:00Z'),
            end: at('2025-01-10T14:30:00Z'),
            cancelled: true,
            value: 'gone',
          },
        ],
        [{ instant: '2025-01-08T14:00:00.000Z' }],
      ),
    ).toEqual(['occ 2025-01-09T14:00:00.000Z']);
  });

  it('matches original starts by instant whatever their string form', () => {
    expect(
      run([
        {
          originalStart: { instant: new Date('2025-01-09T09:00:00-05:00') },
          start: at('2025-01-09T15:00:00Z'),
          end: at('2025-01-09T15:30:00Z'),
          value: 'offset-form',
        },
      ]),
    ).toContain('exc offset-form (2025-01-09T14:00:00.000Z)');
  });

  it('works for all-day series', () => {
    const series: SeriesInput = {
      start: { date: '2025-01-06' },
      end: { date: '2025-01-07' },
      recurrence: ['RRULE:FREQ=DAILY;COUNT=10'],
    };
    const window = {
      from: new Date('2025-01-08T00:00:00Z'),
      to: new Date('2025-01-10T00:00:00Z'),
      allDayZone: 'UTC',
    };
    const expanded = expandSeries(series, window);
    if (!expanded.ok) throw new Error(expanded.reason);
    const out = overlayExceptions(
      expanded.occurrences,
      [
        {
          originalStart: { date: '2025-01-08' },
          start: { date: '2025-01-12' },
          end: { date: '2025-01-13' },
          value: 'x',
        },
      ],
      [{ date: '2025-01-09' }],
      window,
    );
    expect(out).toEqual({ instances: [], orphans: [] });
  });
});
