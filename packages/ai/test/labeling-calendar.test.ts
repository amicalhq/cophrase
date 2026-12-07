// SPDX-License-Identifier: AGPL-3.0-only

// Calendar notifications in classify requests: the request marks an invitation, a response or a
// cancellation (from the message's calendar method, outside the email data in the prompt), other
// mail is unchanged (so its classify cache key is too), and the Receipts, Priority and Needs
// reply presets exclude automated calendar mail.
import { ClassifyRequest, type CalendarMethod } from '@cophrase/contracts';
import { describe, expect, it } from 'vitest';
import type { AiLabel, MessageFacts, MessageRow } from '../src/labeling/facts.ts';
import { CALENDAR_EXCLUSION, LABEL_PRESETS } from '../src/labeling/presets.ts';
import { buildClassifyRequest, classifyEmail } from '../src/labeling/request.ts';
import { CLASSIFY_SYSTEM, classifyPrompt } from '../src/runtime/classify.ts';

function facts(calendarMethod: CalendarMethod | null): MessageFacts {
  const row = {
    id: 'msg_01',
    addresses: {
      from: { name: 'Ann', email: 'ann@example.com' },
      to: [{ email: 'me@example.com' }],
      cc: [],
      bcc: [],
      replyTo: [],
    },
    subject: 'Accepted: Planning @ Thu 10:00',
    snippet: 'Ann has accepted this invitation.',
    internalDate: new Date('2026-11-01T00:00:00Z'),
    listId: null,
    fromAuthenticated: true,
    calendarMethod,
    hasAttachments: false,
  } as unknown as MessageRow;
  return {
    row,
    ownerUserId: 'usr_01',
    labels: [],
    ownAddresses: new Set(['me@example.com']),
    body: { text: 'Ann has accepted this invitation.', html: null },
    direction: 'received',
  } as unknown as MessageFacts;
}

/** A label made from a preset, as the request builder receives it. */
const question = (key: string) => {
  const preset = LABEL_PRESETS.find((p) => p.key === key)!;
  return {
    id: `lbl_${key}`,
    name: preset.name,
    definition: preset.definition,
  } as unknown as AiLabel;
};

describe('calendar notifications in classify requests', () => {
  it.each([
    ['REQUEST', 'invitation'],
    ['REPLY', 'response'],
    ['CANCEL', 'cancellation'],
    ['COUNTER', 'counter_proposal'],
    ['PUBLISH', 'published_event'],
  ] as const)('marks a %s message as a calendar %s, outside the email data', (method, kind) => {
    const email = classifyEmail(facts(method));
    expect(email.headers).toMatchObject({ hasInvite: true, calendar: kind });
    const { request } = buildClassifyRequest(email, [question('receipts')]);
    expect(ClassifyRequest.safeParse(request).success).toBe(true);
    const prompt = classifyPrompt(request);
    const hint = `Hint: this email is an automated calendar notification (${kind.replace('_', ' ')}).`;
    expect(prompt).toContain(hint);
    // The hint precedes the untrusted email block, so mail text cannot fake or remove it.
    expect(prompt.indexOf(hint)).toBeLessThan(prompt.indexOf('<untrusted_data'));
  });

  it('leaves other mail as before: no calendar field and no hint', () => {
    const email = classifyEmail(facts(null));
    expect(email.headers).toEqual({
      listId: null,
      authenticated: true,
      hasAttachment: false,
      hasInvite: false,
    });
    expect('calendar' in email.headers).toBe(false);
    const { request } = buildClassifyRequest(email, [question('priority')]);
    expect(classifyPrompt(request)).not.toContain('Hint:');
  });

  it('tells the model calendar notices are not receipts, personal mail or reply requests', () => {
    expect(CLASSIFY_SYSTEM).toContain('automated calendar notification');
    for (const key of ['receipts', 'priority', 'needs_reply']) {
      const preset = LABEL_PRESETS.find((p) => p.key === key)!;
      expect(preset.definition.kind).toBe('ai');
      const instruction = (preset.definition as { instruction: string }).instruction;
      expect(instruction).toContain(CALENDAR_EXCLUSION);
      // The request carries the preset's instruction as written.
      const { request } = buildClassifyRequest(classifyEmail(facts('CANCEL')), [question(key)]);
      expect(request.questions[0]!.instruction).toContain(
        'Not automated calendar notifications: meeting invitations, RSVP responses',
      );
    }
    expect(CALENDAR_EXCLUSION).toMatch(/invitations.*RSVP.*cancellations/);
    // Other presets are untouched.
    for (const key of ['newsletters', 'suspicious', 'expects_reply']) {
      const definition = LABEL_PRESETS.find((p) => p.key === key)!.definition as {
        instruction: string;
      };
      expect(definition.instruction).not.toContain(CALENDAR_EXCLUSION);
    }
  });
});
