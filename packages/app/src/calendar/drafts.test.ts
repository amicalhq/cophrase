// SPDX-License-Identifier: AGPL-3.0-only

import type { CalendarInstance } from '@cophrase/contracts';
import { describe, expect, it } from 'vitest';
import { fieldsOf, movePatch, newDraft, patchOf, seriesPatch } from './drafts.ts';

const ZONE = 'America/New_York';

function instance(extra: Partial<CalendarInstance> = {}): CalendarInstance {
  return {
    instanceKey: 'cev_0000000000000000000000000m:2026-11-05T14:00:00.000Z',
    eventId: 'cev_0000000000000000000000000m',
    calendarId: 'cal_00000000000000000000000000',
    mailboxId: 'mbx_00000000000000000000000000',
    eventType: 'default',
    status: 'confirmed',
    summary: 'Standup',
    location: null,
    start: { instant: '2026-11-05T14:00:00.000Z', timeZone: ZONE },
    end: { instant: '2026-11-05T14:15:00.000Z', timeZone: ZONE },
    originalStart: { instant: '2026-11-05T14:00:00.000Z', timeZone: ZONE },
    recurring: true,
    seriesEditable: true,
    organizer: null,
    selfResponse: null,
    attendeeCount: 0,
    conference: null,
    transparency: 'opaque',
    visibility: 'default',
    busyOnly: false,
    readThrough: false,
    canEdit: true,
    pendingFields: [],
    revision: 1,
    ...extra,
  };
}

describe('calendar drafts', () => {
  it('turns a new draft into create fields in the display zone', () => {
    // 09:00–09:30 New York wall clock on Nov 5 (floating), EST = UTC−5.
    const draft = {
      ...newDraft(
        Date.parse('2026-11-05T09:00:00Z'),
        Date.parse('2026-11-05T09:30:00Z'),
        false,
        'cal_x',
      ),
      title: ' Planning ',
      attendees: [{ email: 'lee@example.test' }],
    };
    expect(fieldsOf(draft, ZONE)).toEqual({
      summary: 'Planning',
      start: { instant: '2026-11-05T14:00:00.000Z', timeZone: ZONE },
      end: { instant: '2026-11-05T14:30:00.000Z', timeZone: ZONE },
      attendees: [{ email: 'lee@example.test' }],
    });
  });

  it('keeps an all-day draft’s inclusive end date as an exclusive date', () => {
    const day = Date.parse('2026-11-07T00:00:00Z');
    const draft = { ...newDraft(day, day + 2 * 86_400_000, true, 'cal_x'), title: 'Trip' };
    expect(draft.endDate).toBe('2026-11-08');
    expect(fieldsOf(draft, ZONE)).toMatchObject({
      start: { date: '2026-11-07' },
      end: { date: '2026-11-09' },
    });
  });

  it('patches only what changed', () => {
    const before = newDraft(
      Date.parse('2026-11-05T09:00:00Z'),
      Date.parse('2026-11-05T09:15:00Z'),
      false,
      'cal_x',
    );
    expect(patchOf(before, { ...before }, instance(), ZONE)).toBeNull();
    expect(patchOf(before, { ...before, location: 'Room 2' }, instance(), ZONE)).toEqual({
      location: 'Room 2',
    });
    expect(
      patchOf(before, { ...before, startTime: '09:30', endTime: '09:45' }, instance(), ZONE),
    ).toEqual({
      start: { instant: '2026-11-05T14:30:00.000Z', timeZone: ZONE },
      end: { instant: '2026-11-05T14:45:00.000Z', timeZone: ZONE },
    });
  });

  it('moves the whole series by the drag’s amount', () => {
    const occurrence = instance();
    const drag = movePatch(
      occurrence,
      {
        start: Date.parse('2026-11-05T10:00:00Z'),
        end: Date.parse('2026-11-05T10:30:00Z'),
        allDay: false,
      },
      ZONE,
    );
    expect(drag).toEqual({
      start: { instant: '2026-11-05T15:00:00.000Z', timeZone: ZONE },
      end: { instant: '2026-11-05T15:30:00.000Z', timeZone: ZONE },
    });
    const master = {
      start: { instant: '2026-11-02T14:00:00.000Z', timeZone: ZONE },
      end: { instant: '2026-11-02T14:15:00.000Z', timeZone: ZONE },
    };
    // One hour later and 30 minutes long, from the series' first occurrence.
    expect(seriesPatch(drag, occurrence, master)).toEqual({
      start: { instant: '2026-11-02T15:00:00.000Z', timeZone: ZONE },
      end: { instant: '2026-11-02T15:30:00.000Z', timeZone: ZONE },
    });
    // Making one occurrence all-day cannot say where the series would start.
    expect(
      seriesPatch(
        { start: { date: '2026-11-05' }, end: { date: '2026-11-06' } },
        occurrence,
        master,
      ),
    ).toBeNull();
    expect(seriesPatch({ summary: 'Daily' }, occurrence, master)).toEqual({
      summary: 'Daily',
    });
  });
});
