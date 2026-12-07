// SPDX-License-Identifier: AGPL-3.0-only

import { MAIL_COMMANDS } from '@cophrase/contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  approvalReasonText,
  canAlwaysAllow,
  citationSegments,
  parseSlashCommand,
  proposalSource,
  proposalTitle,
  slashSuggestions,
} from './describe.ts';
import { createAiDockStore, decisionKey } from './dock-state.ts';

describe('dock state', () => {
  it('keeps the prompt and tab across minimize and reopen', () => {
    const store = createAiDockStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.open({ threadId: 'thr_01h455vb4pex5vsknk084sn02q' });
    store.setPrompt('What did Ana ask?');
    store.setTab('approvals');
    store.minimize();
    expect(store.get()).toMatchObject({ open: false, prompt: 'What did Ana ask?' });
    store.toggle();
    expect(store.get()).toMatchObject({
      open: true,
      prompt: 'What did Ana ask?',
      tab: 'approvals',
      threadId: 'thr_01h455vb4pex5vsknk084sn02q',
    });
    expect(listener).toHaveBeenCalled();
  });

  it('records approval decisions by run and call', () => {
    const store = createAiDockStore();
    store.setDecision('run_a', 'call-1', 'approved');
    expect(store.get().decisions[decisionKey('run_a', 'call-1')]).toBe('approved');
  });

  it('bumps the focus tick on each open', () => {
    const store = createAiDockStore();
    store.open();
    store.open();
    expect(store.get().focusTick).toBe(2);
  });
});

describe('describe', () => {
  it('parses slash commands', () => {
    expect(parseSlashCommand('/summarize')).toMatchObject({
      command: { skillKey: 'summarize' },
      text: '',
    });
    expect(parseSlashCommand('/rewrite please fix this')).toMatchObject({
      command: { skillKey: 'rewrite' },
      text: 'please fix this',
    });
    expect(parseSlashCommand('/unknown')).toBeNull();
    expect(parseSlashCommand('hello /summarize')).toBeNull();
    expect(slashSuggestions('/d').map((c) => c.command)).toEqual(['/draft']);
    expect(slashSuggestions('hi')).toEqual([]);
  });

  it('maps citation tags onto citations by first use', () => {
    const citations = [
      { kind: 'thread' as const, threadId: 'thr_a' as never },
      { kind: 'message' as const, messageId: 'msg_b' as never, threadId: 'thr_b' as never },
    ];
    expect(citationSegments('A [t1] and B [m2], again [t1].', citations)).toEqual([
      { kind: 'text', text: 'A ' },
      { kind: 'cite', index: 0 },
      { kind: 'text', text: ' and B ' },
      { kind: 'cite', index: 1 },
      { kind: 'text', text: ', again ' },
      { kind: 'cite', index: 0 },
      { kind: 'text', text: '.' },
    ]);
    // An unknown tag the server left out: the counts disagree, so the text stays as it is.
    expect(citationSegments('A [t1] [t9]', citations.slice(0, 1))).toEqual([
      { kind: 'text', text: 'A [t1] [t9]' },
    ]);
  });

  it('names proposals and approval reasons', () => {
    expect(
      proposalTitle(
        {
          action: {
            kind: 'command',
            commandType: MAIL_COMMANDS.setLabels,
            payload: { add: ['lbl_x'] },
          },
        },
        () => 'Receipts',
      ),
    ).toBe('Add label Receipts');
    expect(
      proposalTitle({
        action: { kind: 'command', commandType: MAIL_COMMANDS.archive, payload: {} },
      }),
    ).toBe('Archive');
    expect(proposalTitle({ action: { kind: 'draft', threadId: 'thr_x', text: 'Hi' } })).toBe(
      'Draft a reply',
    );
    // A proposal without a rule comes from a skill run outside automations.
    expect(proposalSource({ ruleId: null })).toEqual({
      kind: 'skill_run',
      label: 'From a skill run',
    });
    expect(proposalSource({ ruleId: 'rul_01h455vb4pex5vsknk084sn02q' })).toMatchObject({
      kind: 'automation',
    });
    expect(approvalReasonText('new_recipient_after_untrusted')).toMatch(/haven’t written/);
    expect(canAlwaysAllow({ effect: 'send', toolKey: 'send_draft' })).toBe(false);
    expect(canAlwaysAllow({ effect: 'write', toolKey: 'archive_thread' })).toBe(true);
  });
});
