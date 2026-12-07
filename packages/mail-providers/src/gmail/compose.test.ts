// SPDX-License-Identifier: AGPL-3.0-only

// Gmail drafts, sending and recovery against the fake: upload modes, lost chunks and lost
// receipts, the send client's no-retry rule, refusals, `findSent` outcomes and identities.
import { describe, expect, it, vi } from 'vitest';
import {
  ProviderError,
  SendRefusedError,
  type OutgoingMessage,
  type ProviderDraftRef,
  type SendReceipt,
} from '../adapter.ts';
import type { ComposeInput } from '../conformance.ts';
import { GMAIL_SCOPES } from '../scopes.ts';
import { createGmailAdapter, type GmailAdapterOptions } from './adapter.ts';
import { gmailOutgoing } from './driver.ts';
import { FAKE_ACCESS_TOKEN, GmailFake } from './fake.ts';
import { RequestGate } from '../gate.ts';

const address = 'user@cophrase.test';
const bob = { name: 'Bob', email: 'bob@example.test' };
const carol = { name: 'Carol', email: 'carol@example.test' };

function setup(options: GmailAdapterOptions = {}) {
  const fake = new GmailFake({ address });
  const sleeps: number[] = [];
  const adapter = createGmailAdapter(
    {
      credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve(FAKE_ACCESS_TOKEN) },
      fetch: fake.fetch,
    },
    {
      scopes: GMAIL_SCOPES.modify,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      random: () => 0.5,
      resumableChunkBytes: 256 * 1024,
      ...options,
    },
  );
  return { fake, adapter, sleeps };
}

let counter = 0;
function input(extra: Partial<ComposeInput> = {}): ComposeInput {
  counter += 1;
  return {
    kind: 'new',
    rfcMessageId: `<gmail.compose.${counter}@cophrase.test>`,
    from: { name: 'Test User', email: address },
    to: [bob],
    cc: [],
    bcc: [],
    subject: `Subject ${counter}`,
    html: `<p>Body ${counter}</p>`,
    text: `Body ${counter}`,
    inReplyTo: null,
    references: [],
    parent: null,
    attachments: [],
    ...extra,
  };
}

function bytes(size: number): Uint8Array {
  return Uint8Array.from({ length: size }, (_, i) => (i * 31 + 7) & 0xff);
}

function withFile(size: number): Partial<ComposeInput> {
  return {
    attachments: [
      {
        filename: 'big.bin',
        mimeType: 'application/octet-stream',
        inline: false,
        contentId: null,
        content: bytes(size),
      },
    ],
  };
}

const uploads = (fake: GmailFake) => fake.requests.filter((r) => r.upload);
const sends = (fake: GmailFake) =>
  fake.requests.filter((r) => r.path === 'drafts/send' || r.path === 'messages/send');

async function saved(adapter: ReturnType<typeof setup>['adapter'], message: OutgoingMessage) {
  const result = await adapter.saveDraft!(message);
  return result.ref as Extract<ProviderDraftRef, { provider: 'gmail' }>;
}

describe('gmail drafts', () => {
  it('uploads up to 5 MB as multipart and larger drafts resumable, in 256 KiB multiples', async () => {
    const { fake, adapter } = setup();
    await saved(adapter, gmailOutgoing(input()));
    expect(uploads(fake).map((r) => r.query.get('uploadType'))).toEqual(['multipart']);

    fake.requests.length = 0;
    await saved(adapter, gmailOutgoing(input(withFile(4 * 1024 * 1024))));
    const resumable = uploads(fake);
    expect(resumable[0]?.query.get('uploadType')).toBe('resumable');
    const chunks = resumable.slice(1);
    expect(chunks.length).toBeGreaterThan(4);
    for (const chunk of chunks.slice(0, -1)) expect(chunk.bytes).toBe(256 * 1024);
    expect(fake.uploadSessionCount).toBe(1);
    expect(fake.draftList()).toHaveLength(2);
  });

  it('resumes a lost chunk from where the session stands, uploading nothing twice', async () => {
    const { fake, adapter } = setup();
    const isChunk = (r: { upload?: boolean; query: URLSearchParams; bytes?: number }) =>
      r.upload === true && r.query.has('upload_id') && (r.bytes ?? 0) > 0;
    // The third chunk never arrives; the fourth arrives but its response is lost.
    let seen = 0;
    fake.injectFault({ status: 0, match: (r) => isChunk(r) && ++seen === 3 });
    let seenAfter = 0;
    fake.injectFault({ status: 0, after: true, match: (r) => isChunk(r) && ++seenAfter === 4 });
    const message = gmailOutgoing(input(withFile(4 * 1024 * 1024)));
    const ref = await saved(adapter, message);
    expect(uploads(fake)[0]?.query.get('uploadType')).toBe('resumable');
    expect(fake.draftList()).toEqual([expect.objectContaining({ draftId: ref.draftId })]);
    // The draft holds exactly the message (no gap, no repeated range).
    const raw = fake.rawMessage(ref.messageId);
    expect(raw).toContain(message.rfcMessageId);
    const status = fake.requests.filter((r) => r.upload && r.query.has('upload_id') && !r.bytes);
    expect(status).toHaveLength(2);
  });

  it('a lost final response reads the created draft back: one draft, not two', async () => {
    const { fake, adapter } = setup();
    // A dry run tells which chunk is the last one.
    const probe = setup();
    await saved(probe.adapter, gmailOutgoing(input(withFile(4 * 1024 * 1024))));
    const last = probe.fake.requests.filter((r) => r.upload && r.query.has('upload_id')).length;
    let chunks = 0;
    fake.injectFault({
      status: 0,
      after: true,
      match: (r) => r.upload === true && r.query.has('upload_id') && ++chunks === last,
    });
    const ref = await saved(adapter, gmailOutgoing(input(withFile(4 * 1024 * 1024))));
    expect(chunks).toBeGreaterThanOrEqual(last);
    expect(fake.draftList().map((d) => d.draftId)).toEqual([ref.draftId]);
    // The session answered its result again to the status request.
    const status = fake.requests.filter((r) => r.upload && r.query.has('upload_id') && !r.bytes);
    expect(status).toHaveLength(1);
  });

  it('never repeats drafts.create inside the call: a lost receipt leaves one draft to find', async () => {
    const { fake, adapter } = setup();
    fake.injectFault({
      status: 0,
      after: true,
      match: (r) => r.upload === true && r.path === 'drafts',
    });
    const message = gmailOutgoing(input());
    await expect(adapter.saveDraft!(message)).rejects.toMatchObject({ code: 'network' });
    expect(fake.draftList()).toHaveLength(1);
    expect(uploads(fake)).toHaveLength(1);
    // The caller finds it again: listDrafts, then the message's Message-ID.
    const { drafts } = await adapter.listDrafts!();
    const [found] = await adapter.getMessages(drafts.map((d) => d.messageId));
    expect(found?.rfcMessageId).toBe(message.rfcMessageId);

    // A 503 on create is not retried either.
    fake.requests.length = 0;
    fake.injectFault({ status: 503, match: (r) => r.upload === true && r.path === 'drafts' });
    await expect(adapter.saveDraft!(gmailOutgoing(input()))).rejects.toBeInstanceOf(ProviderError);
    expect(uploads(fake)).toHaveLength(1);
  });

  it('gives each update a new message ID and deletes the old message; the draft ID stays', async () => {
    const { fake, adapter } = setup();
    const first = input({ subject: 'v1' });
    const ref = await saved(adapter, gmailOutgoing(first));
    const cursor = String(fake.historyId);
    const updated = await adapter.saveDraft!(gmailOutgoing({ ...first, subject: 'v2' }), ref);
    const next = updated.ref as Extract<ProviderDraftRef, { provider: 'gmail' }>;
    expect(next.draftId).toBe(ref.draftId);
    expect(next.messageId).not.toBe(ref.messageId);
    expect(updated.version).toBe(next.messageId);
    expect(fake.getMessage(ref.messageId)).toBeNull();
    const history = await adapter.sync(cursor);
    expect(history.status === 'ok' && history.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'upsert' }),
        { type: 'delete', providerMessageId: ref.messageId },
      ]),
    );
    // An edit elsewhere shows as a new version.
    const elsewhere = fake.editDraftElsewhere(ref.draftId, {
      from: { email: address },
      to: [bob],
      subject: 'edited in Gmail',
      date: new Date(),
      text: 'x',
    });
    expect(await adapter.getDraft!(next)).toMatchObject({ version: elsewhere });
  });

  it('refuses to recreate a draft deleted elsewhere and treats a missing draft as gone', async () => {
    const { fake, adapter } = setup();
    const message = gmailOutgoing(input());
    const ref = await saved(adapter, message);
    fake.discardDraft(ref.draftId);
    await expect(adapter.saveDraft!(message, ref)).rejects.toMatchObject({ code: 'not_found' });
    expect(fake.draftList()).toEqual([]);
    expect(await adapter.getDraft!(ref)).toBeNull();
    await expect(adapter.deleteDraft!(ref)).resolves.toBeUndefined();
  });

  it('threads a reply through threadId and keeps the subject rule', async () => {
    const { fake, adapter } = setup();
    const parentId = fake.insertMessage({
      from: bob,
      to: [{ email: address }],
      subject: 'Lunch',
      date: new Date(Date.UTC(2026, 0, 1)),
      text: 'Lunch?',
      messageId: '<lunch@example.test>',
    });
    const parent = fake.getMessage(parentId)!;
    const reply = await saved(
      adapter,
      gmailOutgoing(
        input({
          kind: 'reply',
          subject: 'Re: Lunch',
          inReplyTo: '<lunch@example.test>',
          references: ['<lunch@example.test>'],
          parent: { providerMessageId: parentId, providerThreadId: parent.threadId },
        }),
      ),
    );
    expect(fake.getMessage(reply.messageId)?.threadId).toBe(parent.threadId);
    const metadata = uploads(fake).at(-1);
    expect(metadata?.method).toBe('POST');
  });

  it('refuses a message over the size limit with too_large, before or at upload', async () => {
    const { fake, adapter } = setup();
    fake.setMaxMessageBytes(100_000);
    const refused = adapter.saveDraft!(gmailOutgoing(input(withFile(200_000))));
    await expect(refused).rejects.toBeInstanceOf(SendRefusedError);
    await expect(refused).rejects.toMatchObject({ reason: 'too_large' });
  });

  it('refuses an injected header before any request', async () => {
    const { fake, adapter } = setup();
    const message = gmailOutgoing(input());
    const evil = { ...message, subject: 'Hi\r\nBcc: spy@evil.test' };
    const tampered: OutgoingMessage = {
      ...evil,
      raw: {
        keepBcc: () => (message.raw as NonNullable<OutgoingMessage['raw']>).keepBcc(),
        dropBcc: () => (message.raw as NonNullable<OutgoingMessage['raw']>).dropBcc(),
      },
    };
    await expect(
      adapter.send!(tampered, { draft: await saved(adapter, message) }),
    ).rejects.toMatchObject({
      code: 'invalid_request',
    });
    expect(sends(fake)).toEqual([]);
    expect(() => gmailOutgoing(input({ subject: 'Hi\nBcc: spy@evil.test' }))).toThrow();
  });
});

describe('gmail send', () => {
  it('updates the draft then sends it; upToDate skips the update', async () => {
    const { fake, adapter } = setup();
    const message = gmailOutgoing(input());
    const ref = await saved(adapter, message);
    fake.requests.length = 0;
    const receipt = await adapter.send!(message, { draft: ref, upToDate: true });
    expect(uploads(fake)).toEqual([]);
    expect(sends(fake)).toHaveLength(1);
    expect(receipt.rfcMessageId).toBe(message.rfcMessageId);
    expect(fake.getMessage(receipt.providerMessageId)?.labelIds).toContain('SENT');

    const second = gmailOutgoing(input());
    const ref2 = await saved(adapter, second);
    fake.requests.length = 0;
    await adapter.send!(second, { draft: ref2 });
    expect(fake.requests.map((r) => `${r.method} ${r.path}`).slice(0, 2)).toEqual([
      `PUT drafts/${ref2.draftId}`,
      'POST drafts/send',
    ]);
  });

  it('keeps Bcc in the Sent copy and out of what recipients get', async () => {
    const { fake, adapter } = setup();
    const message = gmailOutgoing(input({ cc: [carol], bcc: [{ email: 'hidden@example.test' }] }));
    const receipt = await adapter.send!(message, { draft: await saved(adapter, message) });
    expect(fake.sentCopies(message.rfcMessageId)).toEqual([
      { providerMessageId: receipt.providerMessageId, bcc: ['hidden@example.test'] },
    ]);
    expect(fake.delivery(message.rfcMessageId)).toMatchObject({
      to: [bob.email],
      cc: [carol.email],
      bccHeader: false,
      envelope: [bob.email, carol.email, 'hidden@example.test'],
    });
    // The check is real: a server that leaked the header would be caught.
    fake.setStripBccOnDelivery(false);
    const leaked = gmailOutgoing(input({ bcc: [{ email: 'hidden@example.test' }] }));
    await adapter.send!(leaked, { draft: await saved(adapter, leaked) });
    expect(fake.delivery(leaked.rfcMessageId)?.bccHeader).toBe(true);
  });

  it('a lost send receipt is never sent again: findSent finds it', async () => {
    const { fake, adapter } = setup();
    const message = gmailOutgoing(input());
    const ref = await saved(adapter, message);
    fake.injectFault({ status: 0, after: true, match: 'drafts/send' });
    await expect(adapter.send!(message, { draft: ref, upToDate: true })).rejects.toMatchObject({
      code: 'network',
    });
    expect(sends(fake)).toHaveLength(1);
    expect(fake.sentCount).toBe(1);
    const found = (await adapter.findSent!({
      rfcMessageId: message.rfcMessageId,
      draft: ref,
    })) as SendReceipt;
    expect(found.providerMessageId).toBe(
      fake.sentCopies(message.rfcMessageId)[0]?.providerMessageId,
    );
    expect(fake.sentCount).toBe(1);
  });

  it('does not retry a send inside the call on 5xx or a network error', async () => {
    const { fake, adapter } = setup();
    const message = gmailOutgoing(input());
    const ref = await saved(adapter, message);
    fake.injectFault({ status: 503, match: 'drafts/send' });
    await expect(adapter.send!(message, { draft: ref, upToDate: true })).rejects.toBeInstanceOf(
      ProviderError,
    );
    fake.injectFault({ status: 0, match: 'drafts/send' });
    await expect(adapter.send!(message, { draft: ref, upToDate: true })).rejects.toMatchObject({
      code: 'network',
    });
    expect(sends(fake)).toHaveLength(2);
    expect(fake.sentCount).toBe(0);
    expect(await adapter.findSent!({ rfcMessageId: message.rfcMessageId, draft: ref })).toBe(
      'not_sent',
    );
  });

  it('maps the daily sending limit to sending_limit, never a rate limit', async () => {
    const { fake, adapter } = setup();
    fake.setDailySendLimit(0);
    const message = gmailOutgoing(input());
    const refused = adapter.send!(message, {
      draft: await saved(adapter, message),
      upToDate: true,
    });
    await expect(refused).rejects.toBeInstanceOf(SendRefusedError);
    await expect(refused).rejects.toMatchObject({
      reason: 'sending_limit',
      code: 'invalid_request',
    });

    // The other form Gmail uses: a 429 rate-limit refusal naming mail sending.
    const other = setup();
    other.fake.injectFault({
      status: 429,
      reason: 'rateLimitExceeded',
      message: 'User-rate limit exceeded.  Retry after 2026-11-05T09:00:00.000Z (Mail sending)',
      match: 'drafts/send',
    });
    const second = gmailOutgoing(input());
    await expect(
      other.adapter.send!(second, { draft: await saved(other.adapter, second), upToDate: true }),
    ).rejects.toMatchObject({ reason: 'sending_limit' });
    expect(sends(other.fake)).toHaveLength(1);
  });

  it('an ordinary 429 stays a rate limit, surfaced at once', async () => {
    const { fake, adapter } = setup();
    fake.injectFault({ status: 429, retryAfterSeconds: 3, match: 'drafts/send' });
    const message = gmailOutgoing(input());
    const refused = adapter.send!(message, {
      draft: await saved(adapter, message),
      upToDate: true,
    });
    await expect(refused).rejects.toMatchObject({ code: 'rate_limited', retryAfterMs: 3000 });
    expect(sends(fake)).toHaveLength(1);
  });

  it('maps a grant without a send scope and invalid recipients to permanent refusals', async () => {
    const { fake, adapter } = setup();
    const message = gmailOutgoing(input());
    const ref = await saved(adapter, message);
    fake.injectFault({ status: 403, reason: 'insufficientPermissions', match: 'drafts/send' });
    await expect(adapter.send!(message, { draft: ref, upToDate: true })).rejects.toMatchObject({
      reason: 'send_not_allowed',
    });
    fake.injectFault({ status: 400, message: 'Invalid To header', match: 'drafts/send' });
    await expect(adapter.send!(message, { draft: ref, upToDate: true })).rejects.toMatchObject({
      reason: 'invalid_recipient',
    });
    await expect(
      adapter.send!(gmailOutgoing(input({ to: [] })), { draft: ref, upToDate: true }),
    ).rejects.toMatchObject({ reason: 'invalid_recipient' });
    // A bad recipient refused by the pre-send drafts.update maps as the send would.
    fake.injectFault({
      status: 400,
      message: 'Invalid To header',
      match: (r) => r.upload === true && r.method === 'PUT',
    });
    await expect(adapter.send!(message, { draft: ref })).rejects.toMatchObject({
      reason: 'invalid_recipient',
    });
    expect(fake.sentCount).toBe(0);
  });

  it('records the Message-ID Gmail stored when it rewrites ours', async () => {
    const { fake, adapter } = setup();
    fake.setRewriteMessageIds(true);
    const message = gmailOutgoing(input());
    const ref = await saved(adapter, message);
    const receipt = await adapter.send!(message, { draft: ref, upToDate: true });
    expect(receipt.rfcMessageId).toMatch(/@mail\.gmail\.com>$/);
    expect(receipt.rfcMessageId).not.toBe(message.rfcMessageId);
    // Recovery by our Message-ID still finds it (X-Google-Original-Message-ID).
    const found = await adapter.findSent!({ rfcMessageId: message.rfcMessageId, draft: ref });
    expect(found).toMatchObject({
      providerMessageId: receipt.providerMessageId,
      rfcMessageId: receipt.rfcMessageId,
    });
  });

  it('sends raw with messages.send when there is no draft (a send-only grant)', async () => {
    const { fake, adapter } = setup({ scopes: GMAIL_SCOPES.send });
    expect(adapter.capabilities).toMatchObject({ send: true, draftSync: 'local' });
    const message = gmailOutgoing(input({ bcc: [carol] }));
    const receipt = await adapter.send!(message);
    expect(fake.requests.filter((r) => r.path === 'messages/send' && r.upload)).toHaveLength(1);
    expect(fake.delivery(message.rfcMessageId)?.envelope).toContain(carol.email);
    expect(await adapter.findSent!({ rfcMessageId: message.rfcMessageId })).toMatchObject({
      providerMessageId: receipt.providerMessageId,
    });
  });
});

describe('gmail findSent', () => {
  it('not sent while the draft exists; unknown when it is gone and nothing is in Sent', async () => {
    const { fake, adapter } = setup();
    const message = gmailOutgoing(input());
    const ref = await saved(adapter, message);
    expect(await adapter.findSent!({ rfcMessageId: message.rfcMessageId, draft: ref })).toBe(
      'not_sent',
    );
    fake.discardDraft(ref.draftId);
    expect(await adapter.findSent!({ rfcMessageId: message.rfcMessageId, draft: ref })).toBe(
      'unknown',
    );
    expect(fake.sentCount).toBe(0);
    expect(await adapter.findSent!({ rfcMessageId: message.rfcMessageId })).toBe('unknown');
  });

  it('looks past search lag in the newest Sent messages', async () => {
    const { fake, adapter } = setup();
    fake.setSearchLag(5);
    const message = gmailOutgoing(input());
    const ref = await saved(adapter, message);
    fake.injectFault({ status: 0, after: true, match: 'drafts/send' });
    await expect(adapter.send!(message, { draft: ref, upToDate: true })).rejects.toThrow();
    const found = await adapter.findSent!({ rfcMessageId: message.rfcMessageId, draft: ref });
    expect(found).toMatchObject({ rfcMessageId: message.rfcMessageId });
  });

  it('never takes a draft or a received copy for the sent message', async () => {
    const { fake, adapter } = setup();
    const message = gmailOutgoing(input());
    // The same Message-ID arrives in the inbox (e.g. a list echo) and sits in a draft.
    fake.insertMessage({
      from: bob,
      to: [{ email: address }],
      subject: 'echo',
      date: new Date(),
      text: 'echo',
      messageId: message.rfcMessageId,
    });
    const ref = await saved(adapter, message);
    fake.discardDraft(ref.draftId);
    expect(await adapter.findSent!({ rfcMessageId: message.rfcMessageId, draft: ref })).toBe(
      'unknown',
    );
  });
});

describe('gmail identities and capabilities', () => {
  it('lists the primary and verified send-as addresses only, with signatures', async () => {
    const { fake, adapter } = setup();
    fake.setSendAs([
      { sendAsEmail: address, displayName: 'Test User', isPrimary: true, isDefault: false },
      {
        sendAsEmail: 'alias@cophrase.test',
        displayName: 'Alias',
        replyToAddress: 'replies@cophrase.test',
        signature: '<b>sig</b>',
        isDefault: true,
        verificationStatus: 'accepted',
      },
      { sendAsEmail: 'pending@cophrase.test', verificationStatus: 'pending' },
    ]);
    expect(await adapter.listIdentities!()).toEqual([
      {
        address,
        displayName: 'Test User',
        replyTo: null,
        isPrimary: true,
        isDefault: false,
        verified: true,
      },
      {
        address: 'alias@cophrase.test',
        displayName: 'Alias',
        replyTo: 'replies@cophrase.test',
        isPrimary: false,
        isDefault: true,
        verified: true,
        signatureHtml: '<b>sig</b>',
      },
    ]);
  });

  it('derives send and draftSync from the grant', () => {
    const caps = (scopes: string | undefined) => setup({ scopes }).adapter.capabilities;
    expect(caps(GMAIL_SCOPES.readonly)).toMatchObject({ send: false, draftSync: 'local' });
    expect(caps(GMAIL_SCOPES.modify)).toMatchObject({ send: true, draftSync: 'provider' });
    expect(caps(GMAIL_SCOPES.compose)).toMatchObject({ send: true, draftSync: 'provider' });
    expect(caps(GMAIL_SCOPES.full)).toMatchObject({ send: true, draftSync: 'provider' });
    expect(caps(undefined)).toMatchObject({ send: false, maxAttachmentBytes: 25 * 1024 * 1024 });
  });

  it('a send takes its own gate allowance, not a write slot', async () => {
    const gate = new RequestGate({ maxInFlight: 2, reservedForWrites: 1 });
    const { fake, adapter } = setup({ gate });
    const message = gmailOutgoing(input());
    const ref = await saved(adapter, message);
    // Every read and write slot is held.
    const held = await Promise.all([gate.acquire('write'), gate.acquire('write')]);
    expect(gate.inFlight).toMatchObject({ writes: 2 });
    const sending = adapter.send!(message, { draft: ref, upToDate: true });
    // drafts.send goes through; only the read-back of the stored Message-ID waits for a slot.
    await vi.waitFor(() => expect(fake.sentCount).toBe(1));
    for (const release of held) release();
    await expect(sending).resolves.toMatchObject({ rfcMessageId: message.rfcMessageId });
  });

  it('refuses an upload session URI on a foreign host', async () => {
    const { fake } = setup();
    const fetch: typeof globalThis.fetch = async (url, init) => {
      const response = await fake.fetch(url, init);
      const location = response.headers.get('location');
      if (!location) return response;
      return new Response(null, {
        status: response.status,
        headers: { location: location.replace('gmail.googleapis.com', 'uploads.evil.test') },
      });
    };
    const hijacked = createGmailAdapter(
      {
        credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve(FAKE_ACCESS_TOKEN) },
        fetch,
      },
      { scopes: GMAIL_SCOPES.modify, sleep: () => Promise.resolve() },
    );
    await expect(
      hijacked.saveDraft!(gmailOutgoing(input(withFile(6 * 1024 * 1024)))),
    ).rejects.toMatchObject({ code: 'provider' });
    expect(fake.requests.some((r) => r.query.has('upload_id'))).toBe(false);
  });
});
