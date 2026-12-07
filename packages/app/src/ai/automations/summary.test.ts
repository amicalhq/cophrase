// SPDX-License-Identifier: AGPL-3.0-only

import { CreateAutomationPayload, type Automation } from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import {
  briefAutomationFields,
  briefFormOf,
  DEFAULT_BRIEF_FORM,
  describeMode,
  describePattern,
  describeSteps,
  describeTrigger,
} from './summary.ts';

describe('automation summaries', () => {
  it('describes schedules', () => {
    const every = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
    expect(describePattern({ kind: 'daily', at: '08:00', days: [...every] })).toBe(
      'At 08:00 every day',
    );
    expect(
      describePattern({ kind: 'daily', at: '07:30', days: ['mon', 'tue', 'wed', 'thu', 'fri'] }),
    ).toBe('At 07:30 on weekdays');
    expect(describePattern({ kind: 'daily', at: '09:00', days: ['sat', 'mon'] })).toBe(
      'At 09:00 on Mon, Sat',
    );
    expect(describePattern({ kind: 'interval', everyMinutes: 120 })).toBe('Every 2 hours');
    expect(describePattern({ kind: 'interval', everyMinutes: 45 })).toBe('Every 45 minutes');
    expect(describeTrigger({ kind: 'mail.sent' })).toBe('When I send mail');
  });

  it('describes steps and mode', () => {
    expect(
      describeSteps([{ kind: 'archive' }, { kind: 'setReminder', afterDays: 1, ifNoReply: true }]),
    ).toBe('Archive, then Remind me in 1 day if there is no reply');
    expect(describeMode({ mode: 'suggest', steps: [{ kind: 'archive' }] })).toBe(
      'Suggests, you decide',
    );
    expect(describeMode({ mode: 'auto', steps: [{ kind: 'archive' }] })).toBe('Acts by itself');
    expect(
      describeMode({
        mode: 'suggest',
        steps: [{ kind: 'runSkill', skillKey: 'brief', settings: {}, delivery: 'briefs' }],
      }),
    ).toBe('Runs by itself');
  });

  it('writes the Daily brief as a schedule and one brief step the server accepts', () => {
    const fields = briefAutomationFields({
      at: '07:15',
      days: ['fri', 'mon'],
      include: { mail: true, calendar: false },
    });
    const payload = CreateAutomationPayload.safeParse({
      id: newId('rul'),
      name: 'Daily brief',
      presetKey: 'daily_brief',
      ...fields,
    });
    expect(payload.success).toBe(true);
    expect(fields.trigger).toMatchObject({
      kind: 'schedule',
      schedule: { pattern: { kind: 'daily', at: '07:15', days: ['mon', 'fri'] } },
    });
    expect(fields.steps).toEqual([
      {
        kind: 'runSkill',
        skillKey: 'brief',
        settings: { includeMail: true, includeCalendar: false },
        delivery: 'briefs',
      },
    ]);
  });

  it('reads the form back from the automation', () => {
    const fields = briefAutomationFields({
      at: '06:45',
      days: ['sat'],
      include: { mail: false, calendar: true },
    });
    const automation = { ...fields, presetKey: 'daily_brief' } as unknown as Automation;
    expect(briefFormOf(automation)).toEqual({
      at: '06:45',
      days: ['sat'],
      include: { mail: false, calendar: true },
    });
    expect(briefFormOf({ ...automation, steps: [], trigger: { kind: 'manual' } } as never)).toEqual(
      DEFAULT_BRIEF_FORM,
    );
  });
});
