// SPDX-License-Identifier: AGPL-3.0-only

import { MAX_ATTACHMENT_BYTES, UPLOAD_PART_BYTES, type Draft } from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import { createApiClient } from '../api.ts';
import { FakeServer } from '../testing/fake-server.ts';
import { describeDraft, draftListOf, sendLaterPresets } from './status.ts';
import { fillTemplateDoc, fillTemplateText, templateValuesFor } from './template.ts';
import { attachmentFor, attachmentLimitError, uploadBlob, UploadError } from './uploads.ts';

const NOW = Date.parse('2026-11-04T10:00:00Z');

function draft(patch: Partial<Draft>): Draft {
  return {
    id: newId('drf'),
    userId: newId('usr'),
    mailboxId: newId('mbx'),
    kind: 'new',
    createdBy: 'user',
    aliasId: null,
    from: null,
    to: [],
    cc: [],
    bcc: [],
    subject: '',
    snippet: '',
    parent: null,
    quote: null,
    threadId: null,
    signatureId: null,
    attachments: [],
    state: 'editing',
    sendAt: null,
    scheduled: false,
    remindAt: null,
    failure: null,
    sentAt: null,
    providerSync: 'pending',
    notice: null,
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    revision: 1,
    noticeCode: null,
    editedRevision: 1,
    ...patch,
  };
}

const describe_ = (d: Draft, mailbox?: Parameters<typeof describeDraft>[1]['mailbox']) =>
  describeDraft(d, { now: NOW, mailbox, formatTime: (iso) => `at ${iso}` });

describe('draft lists and statuses', () => {
  it('puts drafts in Drafts, Outbox or Scheduled by state', () => {
    expect(draftListOf(draft({}))).toBe('drafts');
    expect(draftListOf(draft({ state: 'queued' }))).toBe('outbox');
    expect(draftListOf(draft({ state: 'queued', scheduled: true }))).toBe('scheduled');
    expect(draftListOf(draft({ state: 'sending' }))).toBe('outbox');
    expect(draftListOf(draft({ state: 'failed' }))).toBe('outbox');
    expect(draftListOf(draft({ state: 'sent' }))).toBeNull();
  });

  it('counts down the undo window and says "Not sent yet" a minute after the time', () => {
    const sendAt = (offset: number) => new Date(NOW + offset).toISOString();
    expect(describe_(draft({ state: 'queued', sendAt: sendAt(8_000) }))).toEqual({
      label: 'Sending in 8 s',
      tone: 'muted',
      actions: ['undo'],
    });
    expect(describe_(draft({ state: 'queued', sendAt: sendAt(-30_000) })).label).toBe('Sending…');
    expect(describe_(draft({ state: 'queued', sendAt: sendAt(-61_000) })).label).toBe(
      'Not sent yet',
    );
    expect(describe_(draft({ state: 'sending', sendAt: sendAt(-61_000) })).label).toBe(
      'Not sent yet',
    );
    expect(describe_(draft({ state: 'sending', sendAt: sendAt(-1_000) })).label).toBe('Sending…');
  });

  it('describes scheduled sends and each failure with its actions', () => {
    const at = new Date(NOW + 86_400_000).toISOString();
    expect(describe_(draft({ state: 'queued', scheduled: true, sendAt: at }))).toEqual({
      label: `Scheduled for at ${at}`,
      tone: 'muted',
      actions: ['send_now', 'reschedule', 'edit'],
    });
    const failed = (code: NonNullable<Draft['failure']>['code']) =>
      describe_(draft({ state: 'failed', failure: { code, at: new Date(NOW).toISOString() } }));
    expect(failed('outcome_unknown')).toMatchObject({
      label: 'May have been sent',
      actions: ['send_again', 'discard'],
    });
    expect(failed('overdue').actions).toEqual(['send_now', 'reschedule', 'edit']);
    expect(failed('invalid_recipient').label).toBe('A recipient’s address isn’t valid');
    expect(failed('sending_limit').actions).toContain('send_again');
    expect(failed('send_not_allowed').actions).toContain('reconnect');
  });

  it('says "Reconnect to send" while the grant is lost', () => {
    const mailbox = {
      status: 'reconnect_required' as const,
      capabilities: {
        multiLabel: true,
        categories: false,
        folders: false,
        serverSearch: true,
        write: true,
      },
    };
    const queued = draft({ state: 'queued', sendAt: new Date(NOW + 5000).toISOString() });
    expect(describe_(queued, mailbox)).toEqual({
      label: 'Reconnect to send',
      tone: 'warning',
      actions: ['reconnect', 'edit'],
    });
    expect(describe_(draft({}), mailbox).label).toBe('Draft');
  });

  it('says what to fix while the SMTP login is rejected', () => {
    const mailbox = {
      status: 'ready' as const,
      capabilities: {
        multiLabel: false,
        categories: false,
        folders: true,
        serverSearch: true,
        write: true,
        send: false,
        smtpLoginRejected: true,
      },
    };
    const queued = draft({ state: 'queued', sendAt: new Date(NOW + 5000).toISOString() });
    expect(describe_(queued, mailbox)).toEqual({
      label: 'Fix the SMTP login to send',
      tone: 'warning',
      actions: ['edit'],
    });
    expect(describe_(draft({}), mailbox).label).toBe('Draft');
  });

  it('offers send-later presets in the user’s time zone', () => {
    // 10:00 UTC is 11:00 in Paris: this afternoon and this evening are still ahead.
    const presets = sendLaterPresets(new Date(NOW), 'Europe/Paris');
    expect(presets.map((p) => p.key)).toEqual([
      'this_afternoon',
      'this_evening',
      'tomorrow_morning',
      'tomorrow_afternoon',
      'monday_morning',
    ]);
    expect(presets[0]!.at.toISOString()).toBe('2026-11-04T12:00:00.000Z');
    expect(presets[2]!.at.toISOString()).toBe('2026-11-05T07:00:00.000Z');
    expect(presets[4]!.at.toISOString()).toBe('2026-11-09T07:00:00.000Z');
  });
});

describe('template fill', () => {
  const values = templateValuesFor(
    { email: 'ada@example.com', name: 'Ada Lovelace' },
    { name: 'Sam Rivera' },
  );

  it('fills text nodes only and leaves attributes and unknown variables as written', () => {
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: 'Hi {{recipient.first_name}}, from {{sender.first_name}} {{x.y}}',
            },
            {
              type: 'text',
              text: 'link',
              marks: [{ type: 'link', attrs: { href: 'https://e.example/{{recipient.name}}' } }],
            },
          ],
        },
      ],
    };
    expect(fillTemplateDoc(doc, values)).toEqual({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Hi Ada, from Sam {{x.y}}' },
            {
              type: 'text',
              text: 'link',
              marks: [{ type: 'link', attrs: { href: 'https://e.example/{{recipient.name}}' } }],
            },
          ],
        },
      ],
    });
    expect(fillTemplateText('For {{recipient.name}}', values)).toBe('For Ada Lovelace');
  });

  it('leaves a variable without a value unresolved and keeps values on one line', () => {
    const none = templateValuesFor({ email: 'x@example.com' }, undefined);
    expect(fillTemplateText('Dear {{recipient.first_name}}', none)).toBe(
      'Dear {{recipient.first_name}}',
    );
    const odd = templateValuesFor(
      { email: 'x@example.com', name: 'Evil\nBcc: Mallory' },
      undefined,
    );
    expect(fillTemplateText('{{recipient.name}}', odd)).toBe('Evil Bcc: Mallory');
    expect(
      templateValuesFor({ email: 'x@y.z', name: 'x@y.z' }, undefined)['recipient.name'],
    ).toBeNull();
  });
});

describe('uploads', () => {
  it('checks the per-file and per-message limits', () => {
    expect(attachmentLimitError(MAX_ATTACHMENT_BYTES + 1, [])?.code).toBe('file_too_large');
    expect(attachmentLimitError(10, [{ size: 10 }], 15)?.code).toBe('message_too_large');
    expect(attachmentLimitError(10, [{ size: 4 }], 15)).toBeNull();
  });

  it('uploads in exact parts and returns the owned blob', async () => {
    const server = new FakeServer({ mail: { threads: 1, fixtures: false } });
    const api = createApiClient(server.transport());
    const bytes = new Uint8Array(UPLOAD_PART_BYTES + 10).map((_, i) => i % 251);
    const progress: number[] = [];
    const blob = await uploadBlob(
      api,
      { bytes, filename: 'big\u0000.bin', mimeType: 'application/x-thing' },
      { onProgress: (p) => progress.push(p) },
    );
    expect(blob.filename).toBe('big.bin');
    expect(server.compose!.blobs.get(blob.blobId)!.bytes).toEqual(bytes);
    const parts = server.requests.filter((r) => r.method === 'PUT');
    expect(parts.map((r) => (r.body as Uint8Array).byteLength)).toEqual([UPLOAD_PART_BYTES, 10]);
    expect(progress.at(-1)).toBe(1);
    expect(attachmentFor(blob, true)).toMatchObject({ inline: false, contentId: null });
  });

  it('maps the pending-upload limit to its own error', async () => {
    const server = new FakeServer({ mail: { threads: 1, fixtures: false } });
    const api = createApiClient({
      ...server.transport(),
      request: async (request) =>
        request.path === '/v1/uploads'
          ? {
              status: 429,
              headers: {},
              body: {
                code: 'rate_limited',
                message: 'Too many unfinished uploads',
                details: { reason: 'pending_upload_limit' },
              },
            }
          : server.handle(request),
    });
    await expect(
      uploadBlob(api, { bytes: new Uint8Array([1]), filename: 'a', mimeType: 'text/plain' }),
    ).rejects.toMatchObject({ code: 'pending_limit' });
    expect(UploadError).toBeDefined();
  });
});
