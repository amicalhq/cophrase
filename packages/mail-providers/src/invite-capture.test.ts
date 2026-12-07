// SPDX-License-Identifier: AGPL-3.0-only

// Invitation capture: Gmail part metadata and part fetch, IMAP BODYSTRUCTURE and Graph
// `eventMessage` types become `calendarMethod`/`calendarPart`.
import type { MessageStructureObject } from 'imapflow';
import { describe, expect, it } from 'vitest';
import { createGmailAdapter } from './gmail/adapter.ts';
import { FAKE_ACCESS_TOKEN, GmailFake } from './gmail/fake.ts';
import { captureInvite } from './gmail/mapping.ts';
import { captureEventMessage, toProviderMessage as graphMessage } from './graph/adapter.ts';
import { decodeAttachmentRef, structureInvite } from './imap/message.ts';
import { contentTypeMethod, graphMeetingMethod } from './invite-capture.ts';

const ICS = [
  'BEGIN:VCALENDAR',
  'METHOD:REQUEST',
  'BEGIN:VEVENT',
  'UID:abc@example.com',
  'END:VEVENT',
  'END:VCALENDAR',
  '',
].join('\r\n');

function inviteMime(method = 'REQUEST'): string {
  return [
    'From: Olga <olga@example.com>',
    'To: user@cophrase.test',
    'Subject: Invitation: Planning',
    'Message-ID: <invite-1@example.com>',
    'Date: Wed, 04 Nov 2026 12:00:00 +0000',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="m"',
    '',
    '--m',
    'Content-Type: multipart/alternative; boundary="a"',
    '',
    '--a',
    'Content-Type: text/plain; charset=UTF-8',
    '',
    'You are invited.',
    '--a',
    `Content-Type: text/calendar; charset=UTF-8; method=${method}`,
    'Content-Transfer-Encoding: 7bit',
    '',
    ICS.replace('METHOD:REQUEST', `METHOD:${method}`),
    '--a--',
    '--m',
    'Content-Type: application/ics; name="invite.ics"',
    'Content-Disposition: attachment; filename="invite.ics"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(ICS).toString('base64'),
    '--m--',
    '',
  ].join('\r\n');
}

describe('Content-Type method', () => {
  it('reads the method parameter, quoted or not, in any case', () => {
    expect(contentTypeMethod('text/calendar; method=REQUEST')).toBe('REQUEST');
    expect(contentTypeMethod('text/calendar; charset="utf-8"; METHOD="cancel"')).toBe('CANCEL');
    expect(contentTypeMethod('text/calendar')).toBeNull();
    expect(contentTypeMethod('text/calendar; method=DESTROY')).toBeNull();
    expect(contentTypeMethod(null)).toBeNull();
  });

  it('maps Graph meeting message types', () => {
    expect(graphMeetingMethod('meetingRequest')).toBe('REQUEST');
    expect(graphMeetingMethod('meetingCancelled')).toBe('CANCEL');
    expect(graphMeetingMethod('meetingTenativelyAccepted')).toBe('REPLY');
    expect(graphMeetingMethod('meetingDeclined')).toBe('REPLY');
    expect(graphMeetingMethod('none')).toBeNull();
    expect(graphMeetingMethod(undefined)).toBeNull();
  });
});

describe('Gmail', () => {
  function setup() {
    const fake = new GmailFake({ address: 'user@cophrase.test' });
    const adapter = createGmailAdapter(
      {
        credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve(FAKE_ACCESS_TOKEN) },
        fetch: fake.fetch,
      },
      { sleep: () => Promise.resolve(), random: () => 0.5 },
    );
    return { fake, adapter };
  }

  it('captures the text/calendar alternative (no filename) and fetches it', async () => {
    const { fake, adapter } = setup();
    const id = fake.insertRawMessage(inviteMime());
    const [message] = await adapter.getMessages([id]);
    expect(message?.calendarMethod).toBe('REQUEST');
    expect(message?.calendarPart).toMatchObject({
      kind: 'part',
      attachment: { mimeType: 'text/calendar', inline: false },
    });
    const part = message!.calendarPart!;
    if (part.kind !== 'part') throw new Error('expected a part');
    const bytes = await adapter.getAttachment(id, part.attachment);
    expect(new TextDecoder().decode(bytes)).toContain('UID:abc@example.com');
  });

  it('captures CANCEL and says null for a message without an invitation', async () => {
    const { fake, adapter } = setup();
    const cancel = fake.insertRawMessage(inviteMime('CANCEL'));
    const plain = fake.insertRawMessage(
      inviteMime().replace(/--a\r\nContent-Type: text\/calendar[\s\S]*?(?=--a--)/, ''),
    );
    const [a, b] = await adapter.getMessages([cancel, plain]);
    expect(a?.calendarMethod).toBe('CANCEL');
    // The attached invite.ics names no method: it is not an iMIP part.
    expect(b?.calendarMethod).toBeNull();
    expect(b?.calendarPart).toBeNull();
  });

  it('says nothing (undefined) when the payload has no part structure', () => {
    expect(captureInvite(undefined)).toEqual({});
    expect(captureInvite({ mimeType: 'multipart/mixed', headers: [] })).toEqual({});
  });
});

describe('IMAP BODYSTRUCTURE', () => {
  const ref = { f: 'INBOX', v: '7', u: 42 };

  it('finds the first text/calendar leaf with a method and references it like an attachment', () => {
    const root = {
      type: 'multipart/mixed',
      childNodes: [
        {
          type: 'multipart/alternative',
          childNodes: [
            { part: '1.1', type: 'text/plain', size: 10 },
            { part: '1.2', type: 'text/calendar', parameters: { method: 'REQUEST' }, size: 300 },
          ],
        },
        { part: '2', type: 'application/ics', disposition: 'attachment', size: 400 },
      ],
    } as unknown as MessageStructureObject;
    const captured = structureInvite(root, ref);
    expect(captured.calendarMethod).toBe('REQUEST');
    expect(captured.calendarPart?.kind).toBe('part');
    if (captured.calendarPart?.kind !== 'part') throw new Error('expected a part');
    expect(decodeAttachmentRef(captured.calendarPart.attachment.providerRef)).toEqual({
      ...ref,
      p: '1.2',
    });
  });

  it('is null without an iMIP part and undefined without a structure', () => {
    const root = {
      type: 'multipart/mixed',
      childNodes: [{ part: '1', type: 'text/calendar', size: 3 }],
    } as unknown as MessageStructureObject;
    expect(structureInvite(root, ref)).toEqual({ calendarMethod: null, calendarPart: null });
    expect(structureInvite(undefined, ref)).toEqual({});
  });

  it('stops after a bounded number of parts', () => {
    const many = Array.from({ length: 500 }, (_, i) => ({ part: `${i + 1}`, type: 'text/plain' }));
    const root = {
      type: 'multipart/mixed',
      childNodes: [
        ...many,
        { part: '501', type: 'text/calendar', parameters: { method: 'REQUEST' } },
      ],
    } as unknown as MessageStructureObject;
    expect(structureInvite(root, ref)).toEqual({ calendarMethod: null, calendarPart: null });
  });
});

describe('Graph eventMessage', () => {
  it('maps meetingMessageType and marks plain messages as carrying none', () => {
    expect(captureEventMessage({ meetingMessageType: 'meetingRequest' })).toEqual({
      calendarMethod: 'REQUEST',
      calendarPart: { kind: 'graph_event_message', meetingMessageType: 'meetingRequest' },
    });
    expect(captureEventMessage({})).toEqual({ calendarMethod: null, calendarPart: null });
    const message = graphMessage({ id: 'm1', meetingMessageType: 'meetingCancelled' }, []);
    expect(message.calendarMethod).toBe('CANCEL');
  });
});
