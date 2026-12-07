// SPDX-License-Identifier: AGPL-3.0-only

// Graph drafts, sending and recovery against the fake: the reply family, attachment
// reconciliation, upload sessions (no Authorization, allowlisted hosts, < 4 MB ranges), the send
// client's no-retry rule, refusals and every `findSent` outcome.
import { describe, expect, it } from 'vitest';
import { ProviderError, SendRefusedError, type ProviderDraftRef } from '../adapter.ts';
import type { ComposeInput } from '../conformance.ts';
import { createGraphAdapter } from './adapter.ts';
import { DraftConflictError, isAllowedUploadUrl } from './compose.ts';
import { FAKE_REQUEST_LIMIT, GraphFake } from './fake.ts';
import { graphOutgoing } from './testing.ts';

const address = 'user@cophrase.test';
const bob = { name: 'Bob', email: 'bob@example.test' };
const carol = { name: 'Carol', email: 'carol@example.test' };

let counter = 0;
function input(extra: Partial<ComposeInput> = {}): ComposeInput {
  counter += 1;
  return {
    kind: 'new',
    rfcMessageId: `<graph.compose.${counter}@cophrase.test>`,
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

function file(
  name: string,
  size: number,
  extra: Partial<ComposeInput['attachments'][number]> = {},
) {
  return {
    filename: name,
    mimeType: 'application/octet-stream',
    inline: false,
    contentId: null,
    content: Uint8Array.from({ length: size }, (_, i) => (i * 13 + 1) & 0xff),
    ...extra,
  };
}

/**
 * An adapter on the fake whose fetch can lose the response of chosen requests after the fake
 * served them (a dropped connection after the server acted).
 */
function setup(
  options: {
    fake?: GraphFake;
    scopes?: string;
    /** Answers instead of the fake (the fake never sees the request). */
    intercept?: (method: string, href: string) => Response | null;
    /** Rewrites the fake's response. */
    rewrite?: (href: string, response: Response) => Promise<Response>;
  } = {},
) {
  const fake = options.fake ?? new GraphFake({ address });
  const scopes = options.scopes;
  const lose: Array<(method: string, url: string) => boolean> = [];
  const sleeps: number[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const intercepted = options.intercept?.(method, href);
    if (intercepted) return intercepted;
    let response = await fake.fetch(url, init);
    if (options.rewrite) response = await options.rewrite(href, response);
    const index = lose.findIndex((match) => match(method, href));
    if (index >= 0) {
      lose.splice(index, 1);
      throw new TypeError('fetch failed');
    }
    return response;
  };
  const adapter = createGraphAdapter(
    {
      credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve(fake.accessToken) },
      fetch,
    },
    {
      baseUrl: fake.baseUrl,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      scopes: scopes ?? 'Mail.ReadWrite Mail.Send User.Read offline_access',
      findSentAttempts: 3,
    },
  );
  return { fake, adapter, sleeps, lose };
}

type GraphRef = Extract<ProviderDraftRef, { provider: 'microsoft' }>;

/** Non-GET requests as `METHOD messages/:id/...` (IDs blanked). */
function writes(fake: GraphFake): string[] {
  return fake.requests
    .filter((r) => r.method !== 'GET')
    .map((r) => {
      const path = new URL(r.url).pathname.split('/').slice(3);
      return `${r.method} ${path.map((s, i) => (i === 1 || i === 3 ? ':id' : s)).join('/')}`;
    });
}

async function saved(adapter: ReturnType<typeof setup>['adapter'], value: ComposeInput) {
  return (await adapter.saveDraft!(graphOutgoing(value))).ref as GraphRef;
}

async function parentMessage(fake: GraphFake) {
  return fake.addMessage({
    from: bob,
    to: [{ email: address }],
    cc: [carol],
    subject: 'Plans',
    date: new Date(Date.UTC(2026, 0, 2)),
    text: 'Shall we?',
    messageId: '<plans@example.test>',
    attachments: [
      { filename: 'agenda.pdf', mimeType: 'application/pdf', content: new Uint8Array([1, 2]) },
    ],
  });
}

describe('graph drafts', () => {
  it('creates new mail with our Message-ID and reads back what Graph kept', async () => {
    const { fake, adapter } = setup();
    const value = input();
    const ref = await saved(adapter, value);
    expect(fake.draftList()).toEqual([
      expect.objectContaining({ id: ref.id, rfcMessageId: value.rfcMessageId }),
    ]);
    expect(ref.changeKey).toBe(fake.draftState(ref.id)?.changeKey);

    // When Graph assigns its own Message-ID, saveDraft and getDraft report it, findSent matches
    // it, and the receipt carries it.
    fake.setHonorClientMessageId(false);
    const other = input();
    const otherSaved = await adapter.saveDraft!(graphOutgoing(other));
    const assigned = otherSaved.rfcMessageId;
    expect(assigned).toMatch(/@fake\.prod\.outlook\.com>$/);
    expect(await adapter.getDraft!(otherSaved.ref)).toMatchObject({ rfcMessageId: assigned });
    const receipt = await adapter.send!(graphOutgoing(other), {
      draft: otherSaved.ref,
      upToDate: true,
    });
    expect(receipt.rfcMessageId).toBe(assigned);
    expect(fake.sentCopies(assigned!)).toHaveLength(1);
    expect(await adapter.findSent!({ rfcMessageId: assigned! })).toMatchObject({
      providerMessageId: otherSaved.ref.provider === 'microsoft' ? otherSaved.ref.id : '',
    });
  });

  it('refuses to overwrite a draft edited elsewhere (If-Match on the changeKey)', async () => {
    const { fake, adapter } = setup();
    const value = input({ subject: 'mine' });
    const ref = await saved(adapter, value);
    fake.editDraftElsewhere(ref.id, { subject: 'edited in Outlook' });
    const stale = adapter.saveDraft!(graphOutgoing({ ...value, subject: 'mine, later' }), ref);
    await expect(stale).rejects.toBeInstanceOf(DraftConflictError);
    expect(fake.draftList()).toEqual([expect.objectContaining({ subject: 'edited in Outlook' })]);
    // With the current changeKey the save goes through.
    const current = (await adapter.getDraft!(ref))!.ref;
    await expect(
      adapter.saveDraft!(graphOutgoing({ ...value, subject: 'mine, later' }), current),
    ).resolves.toMatchObject({ rfcMessageId: value.rfcMessageId });
  });

  it('starts replies and forwards with the reply family, then patches them', async () => {
    const { fake, adapter } = setup();
    const parentId = await parentMessage(fake);
    const conversation = (await adapter.getMessages([parentId]))[0]!.providerThreadId;
    const parent = { providerMessageId: parentId, providerThreadId: conversation };
    for (const kind of ['reply', 'reply_all', 'forward'] as const) {
      fake.requests.length = 0;
      const ref = await saved(
        adapter,
        input({
          kind,
          parent,
          subject: `${kind} Plans`,
          to: [carol],
          inReplyTo: '<plans@example.test>',
        }),
      );
      const action = {
        reply: 'createReply',
        reply_all: 'createReplyAll',
        forward: 'createForward',
      }[kind];
      expect(writes(fake).slice(0, 2)).toEqual([
        `POST messages/:id/${action}`,
        'PATCH messages/:id',
      ]);
      const [draft] = await adapter.getMessages([ref.id]);
      expect(draft).toMatchObject({
        providerThreadId: conversation,
        inReplyTo: '<plans@example.test>',
        subject: `${kind} Plans`,
        to: [carol],
        draft: true,
      });
      // createForward copied the parent's attachment; the draft's own list (none) wins.
      expect(draft!.attachments).toEqual([]);
    }
  });

  it('a reply whose parent is in another mailbox is made from MIME and keeps its threading', async () => {
    const { fake, adapter } = setup();
    // The thread lives in another account: this mailbox has no parent to call createReply on.
    const references = ['<root@example.test>', '<plans@example.test>'];
    for (const kind of ['reply', 'reply_all', 'forward'] as const) {
      fake.requests.length = 0;
      const value = input({
        kind,
        subject: `Re: Plans (${kind})`,
        cc: [carol],
        bcc: [{ email: 'hidden@example.test' }],
        inReplyTo: '<plans@example.test>',
        references,
        attachments: [file('notes.bin', 32)],
      });
      const ref = await saved(adapter, value);
      expect(writes(fake).slice(0, 3)).toEqual([
        'POST messages',
        'PATCH messages/:id',
        'POST messages/:id/attachments',
      ]);
      const created = fake.requests.find((r) => r.method === 'POST' && r.mime);
      // Headers, recipients and body travel as MIME; attachments follow separately.
      expect(created?.mime).toMatchObject({
        rfcMessageId: value.rfcMessageId,
        inReplyTo: '<plans@example.test>',
        references,
        attachments: [],
      });
      const [draft] = await adapter.getMessages([ref.id]);
      expect(draft).toMatchObject({
        rfcMessageId: value.rfcMessageId,
        inReplyTo: '<plans@example.test>',
        references,
        subject: value.subject,
        to: [bob],
        cc: [carol],
        draft: true,
      });
      expect(draft!.attachments).toEqual([expect.objectContaining({ filename: 'notes.bin' })]);

      const receipt = await adapter.send!(graphOutgoing(value), { draft: ref, upToDate: true });
      expect(receipt.rfcMessageId).toBe(value.rfcMessageId);
      expect(fake.delivery(value.rfcMessageId)).toMatchObject({
        inReplyTo: '<plans@example.test>',
        references,
        bccHeader: false,
        envelope: [bob.email, carol.email, 'hidden@example.test'],
      });
    }
  });

  it('a MIME-made reply joins the conversation it names when this mailbox has it', async () => {
    const { fake, adapter } = setup();
    // The same mail reached this mailbox too (both accounts were addressed).
    const copyId = await parentMessage(fake);
    const conversation = (await adapter.getMessages([copyId]))[0]!.providerThreadId;
    const value = input({
      kind: 'reply',
      inReplyTo: '<plans@example.test>',
      references: ['<plans@example.test>'],
    });
    const ref = await saved(adapter, value);
    const receipt = await adapter.send!(graphOutgoing(value), { draft: ref, upToDate: true });
    expect(receipt.providerThreadId).toBe(conversation);
  });

  it('a reply with no parent and nothing to thread on is plain new mail', async () => {
    const { fake, adapter } = setup();
    const value = input({ kind: 'reply' });
    await saved(adapter, value);
    expect(writes(fake)).toEqual(['POST messages']);
    expect(fake.requests.some((r) => r.mime)).toBe(false);
  });

  it('the fake refuses MIME that does not parse and MIME anywhere but a create', async () => {
    const { fake } = setup();
    const post = (path: string, body: string) =>
      fake.fetch(`${fake.baseUrl}/me/${path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${fake.accessToken}`,
          prefer: 'IdType="ImmutableId"',
          'content-type': 'text/plain',
        },
        body,
      });
    expect((await post('messages', Buffer.from('\r\n').toString('base64'))).status).toBe(400);
    const mime = Buffer.from('Subject: Hi\r\nMessage-ID: <a@b.test>\r\n\r\nHi').toString('base64');
    expect((await post('messages', mime)).status).toBe(201);
    expect((await post('sendMail', mime)).status).toBe(400);
  });

  it('sees every page of a long attachment list on a replace', async () => {
    const { fake, adapter } = setup();
    const files = Array.from({ length: 12 }, (_, i) => file(`f-${i}.bin`, 1000));
    const value = input({ attachments: files });
    const created = await adapter.saveDraft!(graphOutgoing(value));
    await adapter.saveDraft!(graphOutgoing(value), created.ref);
    const posts = fake.requests.filter((r) => r.method === 'POST' && /\/attachments$/.test(r.url));
    expect(posts).toHaveLength(12);
  });

  it('keeps matching attachments on a replace and changes only what differs', async () => {
    const { fake, adapter } = setup();
    // Graph reports the stored size (headers and encoding included), not our byte count.
    fake.setAttachmentSizeOverhead(437);
    const value = input({ attachments: [file('a.bin', 1000), file('b.bin', 2000)] });
    const ref = await saved(adapter, value);
    fake.requests.length = 0;
    const next = await adapter.saveDraft!(
      graphOutgoing({ ...value, attachments: [file('a.bin', 1000), file('c.bin', 3000)] }),
      ref,
    );
    // b.bin goes, c.bin comes, a.bin stays untouched.
    expect(writes(fake).filter((w) => w.includes('attachments'))).toEqual([
      'DELETE messages/:id/attachments/:id',
      'POST messages/:id/attachments',
    ]);
    expect(next.version).not.toBe(ref.changeKey);
    const [draft] = await adapter.getMessages([ref.id]);
    expect(draft!.attachments.map((a) => a.filename).sort()).toEqual(['a.bin', 'c.bin']);

    // An unchanged save touches no attachment; a same-named file of very different size or
    // another type is replaced.
    fake.requests.length = 0;
    const same = await adapter.saveDraft!(
      graphOutgoing({ ...value, attachments: [file('a.bin', 1000), file('c.bin', 3000)] }),
      next.ref,
    );
    expect(writes(fake).filter((w) => w.includes('attachments'))).toEqual([]);
    fake.requests.length = 0;
    await adapter.saveDraft!(
      graphOutgoing({
        ...value,
        attachments: [file('a.bin', 200_000), file('c.bin', 3000, { mimeType: 'text/plain' })],
      }),
      same.ref,
    );
    expect(writes(fake).filter((w) => w.includes('attachments'))).toEqual([
      'DELETE messages/:id/attachments/:id',
      'DELETE messages/:id/attachments/:id',
      'POST messages/:id/attachments',
      'POST messages/:id/attachments',
    ]);
  });

  it('replaces a same-named attachment whose bytes changed, even at the same size', async () => {
    const { fake, adapter } = setup();
    const original = file('report.pdf', 5000, { mimeType: 'application/pdf' });
    const revised = { ...original, content: original.content.map((b) => b ^ 0xff) };
    const value = input({ attachments: [original] });
    const ref = await saved(adapter, value);
    fake.requests.length = 0;
    await adapter.saveDraft!(graphOutgoing({ ...value, attachments: [revised] }), ref);
    expect(writes(fake).filter((w) => w.includes('attachments'))).toEqual([
      'DELETE messages/:id/attachments/:id',
      'POST messages/:id/attachments',
    ]);
    const [draft] = await adapter.getMessages([ref.id]);
    const bytes = await adapter.getAttachment(ref.id, draft!.attachments[0]!);
    expect(bytes).toEqual(revised.content);

    // An attachment this adapter did not upload (here: a fresh adapter) is never trusted.
    const other = setup({ fake });
    const current = (await other.adapter.getDraft!(ref))!.ref;
    fake.requests.length = 0;
    await other.adapter.saveDraft!(graphOutgoing({ ...value, attachments: [revised] }), current);
    expect(writes(fake).filter((w) => w.includes('attachments'))).toEqual([
      'DELETE messages/:id/attachments/:id',
      'POST messages/:id/attachments',
    ]);
  });

  it('uploads 3–150 MB through an upload session: no Authorization, ranges under 4 MB, in order', async () => {
    const { fake, adapter } = setup();
    const size = 9 * 1024 * 1024 + 123;
    const ref = await saved(
      adapter,
      input({ attachments: [file('large.bin', size), file('small.bin', 500)] }),
    );
    expect(fake.uploadRequests.length).toBeGreaterThanOrEqual(3);
    let next = 0;
    for (const request of fake.uploadRequests) {
      expect(request.authorization).toBe(false);
      expect(request.bytes).toBeLessThan(FAKE_REQUEST_LIMIT);
      expect(request.range).toBe(`bytes ${next}-${next + request.bytes - 1}/${size}`);
      next += request.bytes;
    }
    expect(fake.uploadRequests.at(-1)?.status).toBe(201);
    const [draft] = await adapter.getMessages([ref.id]);
    const large = draft!.attachments.find((a) => a.filename === 'large.bin')!;
    const bytes = await adapter.getAttachment(ref.id, large);
    expect(bytes.byteLength).toBe(size);
    // The upload URL never reaches the regular request log (it is not a Graph API request).
    expect(fake.requests.some((r) => r.url.includes('AttachmentSessions'))).toBe(false);
  });

  it('the fake refuses an Authorization header on upload URLs and JSON bodies over 4 MB', async () => {
    const fake = new GraphFake({ address });
    const id = (await fake
      .fetch(`${fake.baseUrl}/me/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${fake.accessToken}`, prefer: 'IdType="ImmutableId"' },
        body: JSON.stringify({ subject: 'x' }),
      })
      .then((r) => r.json())) as { id: string };
    const session = (await fake
      .fetch(
        `${fake.baseUrl}/me/messages/${encodeURIComponent(id.id)}/attachments/createUploadSession`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${fake.accessToken}`, prefer: 'IdType="ImmutableId"' },
          body: JSON.stringify({ AttachmentItem: { attachmentType: 'file', name: 'f', size: 4 } }),
        },
      )
      .then((r) => r.json())) as { uploadUrl: string };
    const put = await fake.fetch(session.uploadUrl, {
      method: 'PUT',
      headers: { authorization: `Bearer ${fake.accessToken}`, 'content-range': 'bytes 0-3/4' },
      body: new Uint8Array(4),
    });
    expect(put.status).toBe(401);
    const big = await fake.fetch(`${fake.baseUrl}/me/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${fake.accessToken}`, prefer: 'IdType="ImmutableId"' },
      body: JSON.stringify({ subject: 'x'.repeat(FAKE_REQUEST_LIMIT) }),
    });
    expect(big.status).toBe(413);
  });

  it('refuses an upload URL off the allowlist and removes the half-made draft', async () => {
    const { fake, adapter } = setup({
      rewrite: async (href, response) => {
        if (!href.endsWith('/createUploadSession')) return response;
        const body = (await response.json()) as { uploadUrl: string };
        const uploadUrl = body.uploadUrl.replace(
          'outlook.office.com',
          'outlook.office.com.evil.test',
        );
        return new Response(JSON.stringify({ ...body, uploadUrl }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    await expect(
      adapter.saveDraft!(
        graphOutgoing(input({ attachments: [file('large.bin', 4 * 1024 * 1024)] })),
      ),
    ).rejects.toMatchObject({ code: 'provider' });
    expect(fake.uploadRequests).toEqual([]);
    expect(fake.draftList()).toEqual([]);
  });

  it('allowlists Microsoft hosts over https only', () => {
    for (const ok of [
      'https://outlook.office.com/api/v2.0/x',
      'https://graph.microsoft.com/v1.0/x',
      'https://eu.outlook.office365.com/x',
      'https://outlook.office365.us/x',
      'https://graph.microsoft.us/x',
      'https://microsoftgraph.chinacloudapi.cn/x',
      'https://partner.outlook.cn/x',
    ]) {
      expect(isAllowedUploadUrl(ok), ok).toBe(true);
    }
    for (const bad of [
      'http://outlook.office.com/x',
      'https://outlook.office.com.evil.test/x',
      'https://evilgraph.microsoft.com.example/x',
      'https://notoffice.com/x',
      'https://user:pw@outlook.office.com/x',
      'https://127.0.0.1/x',
      'file:///etc/passwd',
      'not a url',
    ]) {
      expect(isAllowedUploadUrl(bad), bad).toBe(false);
    }
  });

  it('a changeKey edited elsewhere shows as a new version; a deleted draft is gone', async () => {
    const { fake, adapter } = setup();
    const ref = await saved(adapter, input());
    const edited = fake.editDraftElsewhere(ref.id, { subject: 'edited in Outlook' });
    expect(await adapter.getDraft!(ref)).toMatchObject({ version: edited });
    fake.hardDelete(ref.id);
    expect(await adapter.getDraft!(ref)).toBeNull();
    await expect(adapter.saveDraft!(graphOutgoing(input()), ref)).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(adapter.deleteDraft!(ref)).resolves.toBeUndefined();
  });
});

describe('graph send', () => {
  it('refuses a message with an iMIP part instead of dropping it, sending nothing', async () => {
    const { fake, adapter } = setup();
    const value = input();
    const ref = await saved(adapter, value);
    const content =
      'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nMETHOD:REPLY\r\nBEGIN:VEVENT\r\nUID:x@example.test\r\n' +
      'END:VEVENT\r\nEND:VCALENDAR\r\n';
    await expect(
      adapter.send!(
        { ...graphOutgoing(value), icalEvent: { method: 'REPLY', content } },
        { draft: ref },
      ),
    ).rejects.toMatchObject({ name: 'SendRefusedError', reason: 'send_not_allowed' });
    expect(fake.sentCount).toBe(0);
  });

  it('sends the draft once and keeps its immutable ID through the move to Sent Items', async () => {
    const { fake, adapter } = setup();
    const value = input({ cc: [carol], bcc: [{ email: 'hidden@example.test' }] });
    const ref = await saved(adapter, value);
    const receipt = await adapter.send!(graphOutgoing(value), { draft: ref });
    expect(receipt.providerMessageId).toBe(ref.id);
    expect(receipt.rfcMessageId).toBe(value.rfcMessageId);
    expect(fake.draftState(ref.id)).toMatchObject({
      isDraft: false,
      folderId: fake.wellKnownId('sentitems'),
    });
    expect(fake.sentCopies(value.rfcMessageId)).toEqual([
      { providerMessageId: ref.id, bcc: ['hidden@example.test'] },
    ]);
    expect(fake.delivery(value.rfcMessageId)).toMatchObject({
      bccHeader: false,
      envelope: [bob.email, carol.email, 'hidden@example.test'],
    });
  });

  it('does not retry a send inside the call; a lost response is found, never re-sent', async () => {
    const { fake, adapter, lose } = setup();
    const value = input();
    const ref = await saved(adapter, value);
    // The response is lost but the message went: the re-read sees isDraft = false.
    lose.push((method, url) => method === 'POST' && url.endsWith('/send'));
    await expect(
      adapter.send!(graphOutgoing(value), { draft: ref, upToDate: true }),
    ).resolves.toMatchObject({ providerMessageId: ref.id, rfcMessageId: value.rfcMessageId });
    expect(fake.sentCount).toBe(1);

    // Response lost and the re-read fails too: the error stands, findSent recovers later.
    const other = input();
    const otherRef = await saved(adapter, other);
    let posted = false;
    lose.push((method, url) => (posted = method === 'POST' && url.endsWith('/send')));
    lose.push(
      (method, url) => posted && method === 'GET' && url.includes(encodeURIComponent(otherRef.id)),
    );
    await expect(
      adapter.send!(graphOutgoing(other), { draft: otherRef, upToDate: true }),
    ).rejects.toMatchObject({ code: 'network' });
    expect(fake.sentCount).toBe(2);
    expect(
      await adapter.findSent!({ rfcMessageId: other.rfcMessageId, draft: otherRef }),
    ).toMatchObject({ providerMessageId: otherRef.id });
    expect(fake.sentCount).toBe(2);
    expect(await adapter.findSent!({ rfcMessageId: value.rfcMessageId, draft: ref })).toMatchObject(
      {
        providerMessageId: ref.id,
      },
    );
    // A retried send sees isDraft = false and returns the receipt without sending.
    await expect(
      adapter.send!(graphOutgoing(value), { draft: ref, upToDate: true }),
    ).resolves.toMatchObject({
      providerMessageId: ref.id,
    });
    expect(fake.sentCount).toBe(2);
    expect(fake.requests.filter((r) => r.url.endsWith('/send'))).toHaveLength(2);
  });

  it('the delivered-copy check fails when a server leaks Bcc', async () => {
    const { fake, adapter } = setup();
    fake.setStripBccOnDelivery(false);
    const value = input({ bcc: [{ email: 'hidden@example.test' }] });
    await adapter.send!(graphOutgoing(value), { draft: await saved(adapter, value) });
    expect(fake.delivery(value.rfcMessageId)?.bccHeader).toBe(true);
  });

  it('surfaces a throttled or failed send at once, after exactly one request', async () => {
    let sendCalls = 0;
    let answer = 429;
    const { fake, adapter } = setup({
      intercept: (method, href) => {
        if (method !== 'POST' || !href.endsWith('/send')) return null;
        sendCalls += 1;
        return new Response(JSON.stringify({ error: { code: 'TooManyRequests' } }), {
          status: answer,
          headers: { 'retry-after': '7', 'content-type': 'application/json' },
        });
      },
    });
    const value = input();
    const ref = await saved(adapter, value);
    await expect(
      adapter.send!(graphOutgoing(value), { draft: ref, upToDate: true }),
    ).rejects.toMatchObject({ code: 'rate_limited', retryAfterMs: 7000 });
    expect(sendCalls).toBe(1);
    answer = 504;
    await expect(
      adapter.send!(graphOutgoing(value), { draft: ref, upToDate: true }),
    ).rejects.toBeInstanceOf(ProviderError);
    expect(sendCalls).toBe(2);
    expect(fake.sentCount).toBe(0);
  });

  it('refuses permanently without Mail.Send, for invalid recipients and over the size limit', async () => {
    const { fake, adapter } = setup();
    const value = input();
    const ref = await saved(adapter, value);
    fake.setGrantedScopes(['Mail.ReadWrite', 'User.Read']);
    const noScope = adapter.send!(graphOutgoing(value), { draft: ref, upToDate: true });
    await expect(noScope).rejects.toBeInstanceOf(SendRefusedError);
    await expect(noScope).rejects.toMatchObject({ reason: 'send_not_allowed' });
    fake.setGrantedScopes(['Mail.ReadWrite', 'Mail.Send']);

    fake.setMaxMessageBytes(1000);
    const big = input({ attachments: [file('big.bin', 5000)] });
    await expect(
      adapter.send!(graphOutgoing(big), { draft: await saved(adapter, big) }),
    ).rejects.toMatchObject({ reason: 'too_large' });
    expect(fake.sentCount).toBe(0);
    await expect(
      adapter.send!(graphOutgoing(input({ to: [] })), { draft: ref }),
    ).rejects.toMatchObject({ reason: 'invalid_recipient' });
  });

  it('requires a saved draft', async () => {
    const { adapter } = setup();
    await expect(adapter.send!(graphOutgoing(input()))).rejects.toBeInstanceOf(ProviderError);
  });
});

describe('graph findSent', () => {
  it('isDraft decides while the ID exists, even before the Sent copy shows', async () => {
    const { fake, adapter } = setup();
    fake.setSentCopyLag(50);
    const value = input();
    const ref = await saved(adapter, value);
    expect(await adapter.findSent!({ rfcMessageId: value.rfcMessageId, draft: ref })).toBe(
      'not_sent',
    );
    await adapter.send!(graphOutgoing(value), { draft: ref, upToDate: true });
    expect(fake.sentCopies(value.rfcMessageId)).toEqual([]);
    expect(await adapter.findSent!({ rfcMessageId: value.rfcMessageId, draft: ref })).toMatchObject(
      {
        providerMessageId: ref.id,
      },
    );
    // The draft list no longer shows it.
    expect(fake.draftList()).toEqual([]);
  });

  it('a 404 finds the Sent Items copy by Message-ID', async () => {
    const { fake, adapter } = setup();
    // The copy lands in Sent Items under a new ID on the next request; the old ID answers 404.
    fake.setReissueSentIds(true);
    fake.setSentCopyLag(1);
    const value = input();
    const ref = await saved(adapter, value);
    await adapter.send!(graphOutgoing(value), { draft: ref, upToDate: true });
    const found = await adapter.findSent!({ rfcMessageId: value.rfcMessageId, draft: ref });
    expect(found).toMatchObject({ rfcMessageId: value.rfcMessageId });
    expect((found as { providerMessageId: string }).providerMessageId).not.toBe(ref.id);
    expect(fake.sentCount).toBe(1);
  });

  it('a 404 with nothing in Sent Items is unknown, never sent', async () => {
    const { fake, adapter, sleeps } = setup();
    const value = input();
    const ref = await saved(adapter, value);
    fake.discardDraftByMessageId(value.rfcMessageId);
    sleeps.length = 0;
    expect(await adapter.findSent!({ rfcMessageId: value.rfcMessageId, draft: ref })).toBe(
      'unknown',
    );
    expect(sleeps).toEqual([2000, 2000]);
    expect(fake.sentCount).toBe(0);
  });

  it('quotes the Message-ID safely in the OData filter', async () => {
    const { adapter } = setup();
    expect(await adapter.findSent!({ rfcMessageId: "<it's'@example.test>" })).toBe('unknown');
  });
});

describe('graph identities, deletion and capabilities', () => {
  it('lists the primary address only', async () => {
    const { adapter } = setup();
    expect(await adapter.listIdentities!()).toEqual([
      {
        address,
        displayName: 'Test User',
        replyTo: null,
        isPrimary: true,
        isDefault: true,
        verified: true,
      },
    ]);
  });

  it('never deletes a sent message through deleteDraft', async () => {
    const { fake, adapter } = setup();
    const value = input();
    const ref = await saved(adapter, value);
    await adapter.send!(graphOutgoing(value), { draft: ref, upToDate: true });
    await adapter.deleteDraft!(ref);
    expect(fake.sentCopies(value.rfcMessageId)).toHaveLength(1);
    expect(await adapter.getDraft!(ref)).toBeNull();
  });

  it('lists drafts with paging', async () => {
    const { adapter } = setup();
    const refs = [await saved(adapter, input()), await saved(adapter, input())];
    const { drafts } = await adapter.listDrafts!();
    expect(drafts.map((d) => d.messageId).sort()).toEqual(refs.map((r) => r.id).sort());
  });

  it('derives send from Mail.Send and draftSync from Mail.ReadWrite', () => {
    const caps = (scopes: string) => setup({ scopes }).adapter.capabilities;
    expect(caps('Mail.Read User.Read')).toMatchObject({
      write: false,
      send: false,
      draftSync: 'local',
    });
    expect(caps('Mail.ReadWrite User.Read')).toMatchObject({ send: false, draftSync: 'provider' });
    expect(caps('Mail.ReadWrite Mail.Send')).toMatchObject({
      send: true,
      draftSync: 'provider',
      maxAttachmentBytes: 25 * 1024 * 1024,
    });
  });
});
