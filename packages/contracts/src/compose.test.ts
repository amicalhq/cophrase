// SPDX-License-Identifier: Apache-2.0

import { newId } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import {
  ComposeAddress,
  CreateDraftPayload,
  CreateUploadRequest,
  DraftAttachment,
  LinkImapPayload,
  NotificationData,
  SendDraftPayload,
  SEND_OPTIONS_MAX_BYTES,
  SEND_OPTIONS_MAX_KEYS,
  SetSmtpPayload,
  ScheduledSendCapability,
  SHORTCUT_ACTIONS,
  UpdateUserSettingPayload,
  defaultUserSetting,
  templateVariables,
  Draft,
  SaveDraftPayload,
  replyFromIdentity,
  unsendableRecipients,
} from './index.ts';

describe('replyFromIdentity (default From of a reply)', () => {
  const work = newId('mbx');
  const home = newId('mbx');
  const identities = [
    { mailboxId: work, aliasId: 'sas_w', address: 'me@work.test', isPrimary: true },
    { mailboxId: work, aliasId: 'sas_s', address: 'Sales@Work.test', isPrimary: false },
    { mailboxId: home, aliasId: null, address: 'me@home.test', isPrimary: true },
  ];
  const sent = (to: string[], cc: string[] = []) => ({
    to: to.map((email) => ({ email })),
    cc: cc.map((email) => ({ email })),
  });

  it('answers from the address the mail was sent to, also in another account', () => {
    expect(replyFromIdentity(sent(['me@home.test']), work, identities)?.mailboxId).toBe(home);
    expect(replyFromIdentity(sent(['ann@x.test'], ['ME@home.test']), work, identities)).toEqual(
      identities[2],
    );
  });

  it('prefers the thread’s own mailbox, and an alias over the primary address', () => {
    const both = sent(['me@home.test', 'me@work.test', 'sales@work.test']);
    expect(replyFromIdentity(both, work, identities)?.aliasId).toBe('sas_s');
    expect(replyFromIdentity(both, home, identities)?.mailboxId).toBe(home);
  });

  it('uses Bcc only when no own address is in To or Cc', () => {
    const blind = { ...sent(['me@home.test']), bcc: [{ email: 'sales@work.test' }] };
    expect(replyFromIdentity(blind, work, identities)?.mailboxId).toBe(home);
    const onlyBcc = { ...sent(['ann@x.test']), bcc: [{ email: 'me@home.test' }] };
    expect(replyFromIdentity(onlyBcc, work, identities)?.mailboxId).toBe(home);
  });

  it('falls back to null (the thread’s mailbox default) when no own address matches', () => {
    expect(replyFromIdentity(sent(['ann@x.test']), work, identities)).toBeNull();
    expect(replyFromIdentity({ to: [], cc: [], bcc: [] }, work, [])).toBeNull();
  });
});

describe('compose feed rows are lenient, inputs strict', () => {
  const now = '2026-11-04T10:00:00.000Z';
  const row = {
    id: newId('drf'),
    userId: newId('usr'),
    mailboxId: newId('mbx'),
    kind: 'forward',
    createdBy: 'provider',
    aliasId: null,
    from: { email: 'me@example.test' },
    // Adopted from a provider: an address that does not parse and a very long name.
    to: [{ email: 'bob@' }, { name: 'x'.repeat(500), email: 'ann@example.test' }],
    cc: [],
    bcc: [],
    subject: 'Fwd: report',
    snippet: '',
    parent: null,
    quote: null,
    threadId: null,
    signatureId: null,
    // A forwarded original: unnamed, oddly typed, larger than an upload may be.
    attachments: [
      {
        blobId: newId('blb'),
        filename: '',
        mimeType: 'application/x weird',
        size: 40 * 1024 * 1024,
        inline: false,
        contentId: '<odd id>',
      },
    ],
    state: 'editing',
    sendAt: null,
    scheduled: false,
    remindAt: null,
    failure: null,
    sentAt: null,
    providerSync: 'synced',
    notice: null,
    noticeCode: null,
    createdAt: now,
    updatedAt: now,
    revision: 1,
    editedRevision: 1,
  };

  it('parses an adopted draft with odd addresses and attachments', () => {
    expect(Draft.safeParse(row).success).toBe(true);
  });

  it('finds the recipients a send must refuse', () => {
    expect(unsendableRecipients(Draft.parse(row).to)).toEqual([{ email: 'bob@' }]);
  });

  it('still validates what a save sends, and takes push: now', () => {
    const id = newId('drf');
    expect(SaveDraftPayload.safeParse({ id, patch: { to: [{ email: 'bob@' }] } }).success).toBe(
      false,
    );
    expect(SaveDraftPayload.safeParse({ id, patch: {}, push: 'now' }).success).toBe(true);
    expect(SaveDraftPayload.safeParse({ id, patch: {}, push: 'later' }).success).toBe(false);
  });
});

describe('compose contracts', () => {
  it('refuses header injection in names, subjects and filenames', () => {
    expect(ComposeAddress.safeParse({ name: 'Ann', email: 'ann@example.test' }).success).toBe(true);
    expect(
      ComposeAddress.safeParse({ name: 'Ann\r\nBcc: x@evil.test', email: 'ann@example.test' })
        .success,
    ).toBe(false);
    expect(ComposeAddress.safeParse({ email: 'not an address' }).success).toBe(false);
    const attachment = {
      blobId: newId('blb'),
      filename: 'notes.txt',
      mimeType: 'text/plain',
      size: 12,
      inline: false,
      contentId: null,
    };
    expect(DraftAttachment.safeParse(attachment).success).toBe(true);
    expect(DraftAttachment.safeParse({ ...attachment, filename: 'a\nb.txt' }).success).toBe(false);
    expect(DraftAttachment.safeParse({ ...attachment, contentId: '<x>' }).success).toBe(false);
  });

  it('needs a parent for replies and forwards only', () => {
    const id = newId('drf');
    expect(CreateDraftPayload.safeParse({ id, kind: 'new' }).success).toBe(true);
    expect(CreateDraftPayload.safeParse({ id, kind: 'reply' }).success).toBe(false);
    expect(
      CreateDraftPayload.safeParse({ id, kind: 'forward', parentMessageId: newId('msg') }).success,
    ).toBe(true);
    expect(
      CreateDraftPayload.safeParse({ id, kind: 'new', parentMessageId: newId('msg') }).success,
    ).toBe(false);
  });

  it('takes a scheduled time and a reminder on send', () => {
    expect(
      SendDraftPayload.safeParse({
        id: newId('drf'),
        sendAt: '2026-11-05T09:00:00Z',
        remind: { at: '2026-11-08T09:00:00+01:00' },
      }).success,
    ).toBe(true);
    expect(SendDraftPayload.safeParse({ id: newId('drf'), sendAt: 'tomorrow' }).success).toBe(
      false,
    );
  });

  it('takes extra options on send, as an open record', () => {
    const id = newId('drf');
    const parsed = SendDraftPayload.parse({ id, options: { review: { confirm: true }, n: 1 } });
    expect(parsed.options).toEqual({ review: { confirm: true }, n: 1 });
    expect(SendDraftPayload.parse({ id }).options).toBeUndefined();
    expect(SendDraftPayload.safeParse({ id, options: ['review'] }).success).toBe(false);
    expect(SendDraftPayload.safeParse({ id, options: 'review' }).success).toBe(false);
  });

  it('refuses send options that are not small, plain JSON', () => {
    const id = newId('drf');
    const refused = (options: unknown) =>
      expect(SendDraftPayload.safeParse({ id, options }).success).toBe(false);
    refused({ big: 'x'.repeat(SEND_OPTIONS_MAX_BYTES) });
    refused(
      Object.fromEntries(Array.from({ length: SEND_OPTIONS_MAX_KEYS + 1 }, (_, i) => [`k${i}`, i])),
    );
    refused({ text: 'a\u0000b' });
    refused({ nested: { ['k\u0000']: true } });
    refused({ list: ['ok', 'no\u0000'] });
    refused({ when: new Date() });
    refused({ value: undefined });
    refused({ value: Number.NaN });
    refused({ fn: () => 1 });
    refused({ '': 1 });
    expect(
      SendDraftPayload.safeParse({ id, options: { fits: 'x'.repeat(SEND_OPTIONS_MAX_BYTES - 20) } })
        .success,
    ).toBe(true);
  });

  it('refuses unknown top-level send fields', () => {
    const id = newId('drf');
    expect(SendDraftPayload.safeParse({ id, extra: true }).success).toBe(false);
  });

  it('lists template variables, known and unknown', () => {
    expect(
      templateVariables('Hi {{recipient.first_name}}, {{ sender.first_name }} {{oops}} {{oops}}'),
    ).toEqual({ known: ['recipient.first_name', 'sender.first_name'], unknown: ['oops'] });
  });

  it('bounds uploads by size and sha256 shape', () => {
    const upload = {
      id: newId('upl'),
      filename: 'photo.png',
      mimeType: 'image/png',
      size: 1024,
      sha256: 'a'.repeat(64),
    };
    expect(CreateUploadRequest.safeParse(upload).success).toBe(true);
    expect(CreateUploadRequest.safeParse({ ...upload, size: 26 * 1024 * 1024 }).success).toBe(
      false,
    );
    expect(CreateUploadRequest.safeParse({ ...upload, sha256: 'A'.repeat(64) }).success).toBe(
      false,
    );
  });

  it('allows SMTP on 465 with TLS or 587 with STARTTLS only', () => {
    const base = { mailboxId: newId('mbx'), host: 'smtp.example.test' };
    expect(SetSmtpPayload.safeParse({ ...base, port: 465, security: 'tls' }).success).toBe(true);
    expect(SetSmtpPayload.safeParse({ ...base, port: 587, security: 'starttls' }).success).toBe(
      true,
    );
    expect(SetSmtpPayload.safeParse({ ...base, port: 587, security: 'tls' }).success).toBe(false);
    expect(SetSmtpPayload.safeParse({ ...base, port: 25, security: 'starttls' }).success).toBe(
      false,
    );
    expect(
      LinkImapPayload.safeParse({
        mailboxId: newId('mbx'),
        address: 'me@example.test',
        imap: { host: 'imap.example.test', port: 993, security: 'tls' },
        smtp: { host: 'smtp.example.test', port: 587, security: 'starttls' },
        username: 'me',
        password: 'secret',
        smtpPassword: 'other',
      }).success,
    ).toBe(true);
  });

  it('defaults compose and privacy settings (avatar sources on)', () => {
    expect(defaultUserSetting('compose')).toEqual({ undoSendSeconds: 10, defaultReply: 'reply' });
    expect(defaultUserSetting('privacy')).toEqual({
      avatars: {
        accountPhotos: true,
        gravatar: true,
        companyLogos: true,
        upstream: 'service',
        initials: { senders: [], domains: [] },
      },
    });
    expect(
      UpdateUserSettingPayload.safeParse({
        key: 'compose',
        value: { undoSendSeconds: 7, defaultReply: 'reply' },
      }).success,
    ).toBe(false);
  });

  it('describes send failures and follow-ups as notifications', () => {
    expect(
      NotificationData.safeParse({
        kind: 'send_failed',
        draftId: newId('drf'),
        subject: 'Hello',
        code: 'outcome_unknown',
      }).success,
    ).toBe(true);
    expect(
      NotificationData.safeParse({ kind: 'follow_up', threadId: newId('thr'), subject: 'Hi' })
        .success,
    ).toBe(true);
  });

  it('has a compose shortcut scope and a scheduled-send capability', () => {
    expect(SHORTCUT_ACTIONS['compose.send']).toEqual(['compose']);
    expect(ScheduledSendCapability.safeParse({ version: 1, whileAppClosed: false }).success).toBe(
      true,
    );
  });
});
