// SPDX-License-Identifier: AGPL-3.0-only

import type { ActivityEntry, LabelResult } from '@cophrase/contracts';
import { describe, expect, it } from 'vitest';
import {
  describeCommand,
  describeLabelResult,
  describeRun,
  describeTrigger,
  summarizeCommands,
} from './describe.ts';

const cmd = (type: string, status: 'applied' | 'rejected' = 'applied') => ({
  id: 'cmd_01jbx0000000000000000000a0' as never,
  type,
  status,
  threadIds: [],
  createdAt: '2026-11-05T10:00:00.000Z',
});

describe('Activity text', () => {
  it('says what ran and why', () => {
    const base = { initiator: 'labeling', skillKey: null } as const;
    expect(describeRun({ ...base, trigger: { kind: 'labeling', ruleName: null } })).toBe(
      'Labeled mail',
    );
    expect(
      describeRun({
        initiator: 'automation:rul_01jbx0000000000000000000a0',
        skillKey: 'brief',
        trigger: { kind: 'schedule', ruleName: 'Daily brief' },
      }),
    ).toBe('Wrote a brief');
    const asked = { initiator: 'user', skillKey: null, trigger: { kind: 'user', ruleName: null } };
    expect(describeRun(asked as Parameters<typeof describeRun>[0])).toBe('Answered in chat');
    expect(
      describeRun({ ...asked, task: 'compile_rule' } as Parameters<typeof describeRun>[0]),
    ).toBe('Drafted an automation');
    expect(describeTrigger({ kind: 'schedule', ruleName: 'Daily brief' })).toBe(
      'On schedule: “Daily brief”',
    );
    expect(describeTrigger({ kind: 'mail.received', ruleName: 'Auto-archive' })).toBe(
      'Mail arrived: “Auto-archive”',
    );
    expect(describeTrigger({ kind: 'user', ruleName: null })).toBe('You asked');
  });

  it('groups what changed', () => {
    const commands: ActivityEntry['commands'] = [
      cmd('mail.thread.archive'),
      cmd('mail.thread.archive'),
      cmd('mail.thread.snooze', 'rejected'),
    ];
    expect(summarizeCommands(commands)).toEqual(['Archived ×2', 'Snoozed: refused']);
    expect(describeCommand('some.new_thing.happened')).toBe('New thing happened');
  });

  it('explains a label result with its probability and threshold', () => {
    const result = (patch: Partial<LabelResult>): LabelResult => ({
      messageId: 'msg_01jbx0000000000000000000a0',
      labelId: 'lbl_01jbx0000000000000000000a0',
      p: 0.86,
      threshold: 0.7,
      applied: true,
      status: 'ok',
      ...patch,
    });
    expect(describeLabelResult(result({}), 'Receipts')).toBe('Receipts · 86% confidence · applied');
    expect(
      describeLabelResult(result({ p: 0.4, applied: false, status: 'below' }), 'Receipts'),
    ).toBe('Receipts · 40% confidence · not applied: below your 70% threshold');
    // A preview never applies; a result over the threshold says it would qualify.
    expect(describeLabelResult(result({ p: 0.9, applied: false }), 'Receipts')).toBe(
      'Receipts · 90% confidence · meets your 70% threshold',
    );
    expect(
      describeLabelResult(result({ p: null, applied: false, status: 'failed' }), 'Receipts'),
    ).toBe('Receipts · no answer · not applied');
  });
});
