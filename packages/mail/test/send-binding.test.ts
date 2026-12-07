// SPDX-License-Identifier: AGPL-3.0-only

// A send from a composer is bound to the content that composer last acknowledged. Two real
// `DraftSession`s talk to the production `POST /v1/commands` route on PGlite and Postgres: the
// first is clean and has not heard about the second's edit (the feed is not connected), so only
// the server's compare under the draft lock can stop it from queueing content nobody reviewed.
import { createApiClient, createHttpTransport, DraftSession, sendDraft } from '@cophrase/client';
import type { DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { createOutgoingSanitizer } from '@cophrase/sanitize';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensureProviderDraft } from '../src/drafts/index.ts';
import { mailboxes } from '../src/schema.ts';
import { DRIVERS, createMailDatabase } from './helpers.ts';
import { ALICE, sendHarness, type SendHarness } from './send-helpers.ts';

const MALLORY = { email: 'mallory@example.test' };
const paragraph = (text: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});
const textOf = (value: Record<string, unknown> | null) =>
  JSON.stringify(value).match(/"text":"([^"]*)"/)?.[1] ?? '';

interface WireCommand {
  id: string;
  type: string;
  payload: { id?: string };
  expectedRevision?: number;
}

for (const driver of DRIVERS) {
  describe.runIf(driver.enabled)(`send bound to the composer's content (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: SendHarness;
    /** Every command that reached the route, in order. */
    let wire: WireCommand[];
    /** Runs right before each `mail.draft.send` attempt leaves the client (from 1). */
    let onSendAttempt: ((attempt: number) => Promise<void>) | null;
    let attempts: number;
    /** The first `mail.draft.send` attempt is lost: before the server, or after it answered. */
    let lose: 'before' | 'after' | null;

    const fetchThroughRoute: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : (input as URL).href);
      const body = typeof init?.body === 'string' ? init.body : undefined;
      const parsed = body ? (JSON.parse(body) as WireCommand) : undefined;
      const sending = parsed?.type === 'mail.draft.send';
      if (sending) {
        attempts += 1;
        await onSendAttempt?.(attempts);
      }
      if (sending && lose === 'before') {
        lose = null;
        throw new TypeError('fetch failed');
      }
      if (parsed) wire.push(parsed);
      const response = await h.app.inject({
        method: init?.method as 'GET' | 'POST',
        url: `${url.pathname}${url.search}`,
        ...(body ? { payload: body, headers: { 'content-type': 'application/json' } } : {}),
      });
      if (sending && lose === 'after') {
        lose = null;
        throw new TypeError('fetch failed');
      }
      return new Response(response.body, {
        status: response.statusCode,
        headers: { 'content-type': 'application/json' },
      });
    };

    const options = () => ({
      api: createApiClient(createHttpTransport('http://server.test', { fetch: fetchThroughRoute })),
      serialize: (value: Record<string, unknown> | null) => ({
        html: `<p>${textOf(value)}</p>`,
        text: textOf(value),
      }),
      retryDelayMs: () => 1,
    });

    /** A draft saved by one client, then open in two: both show the same content, both clean. */
    async function twoClients() {
      const a = await DraftSession.create(
        { id: newId('drf'), kind: 'new', mailboxId: h.mailbox.id },
        options(),
      );
      a.edit({ to: [ALICE], subject: 'Plans', doc: paragraph('Approved') });
      await a.flush();
      const b = await DraftSession.open(a.id, options());
      return { a, b };
    }

    const sends = () => wire.filter((command) => command.type === 'mail.draft.send');

    async function ownBlob() {
      const blob = await h.blobs.put(handle.db, h.identity.organizationId, Buffer.from('notes'), {
        declaredType: 'text/plain',
        createdBy: h.identity.userId,
      });
      return {
        blobId: blob.id,
        filename: 'notes.txt',
        mimeType: 'text/plain',
        size: 5,
        inline: false,
        contentId: null,
      };
    }

    beforeEach(async () => {
      handle = await createMailDatabase(driver);
      h = await sendHarness(handle, 'gmail');
      wire = [];
      onSendAttempt = null;
      attempts = 0;
      lose = null;
    });
    afterEach(async () => {
      await h?.close();
      await handle?.close();
    });

    const edits: [string, () => Promise<Parameters<DraftSession['edit']>[0]>][] = [
      ['To', () => Promise.resolve({ to: [MALLORY] })],
      ['Cc', () => Promise.resolve({ cc: [MALLORY] })],
      ['Bcc', () => Promise.resolve({ bcc: [MALLORY] })],
      ['subject', () => Promise.resolve({ subject: 'Changed' })],
      ['body', () => Promise.resolve({ doc: paragraph('Changed') })],
      ['attachments', async () => ({ attachments: [await ownBlob()] })],
    ];

    it.each(edits)('refuses to queue a %s change the composer never saw', async (_, edit) => {
      const { a, b } = await twoClients();
      const patch = await edit();
      b.edit(patch);
      await b.flush();

      await expect(a.send()).rejects.toMatchObject({ code: 'revision_mismatch' });

      const row = await h.draftRow(a.id);
      expect(row.state).toBe('editing');
      expect(row.sendAt).toBeNull();
      h.clock.now += 60_000;
      await h.run();
      expect(h.deliveries()).toBe(0);
      // The composer now shows the newer version, says so, and sends it once asked again.
      expect(a.state.editedElsewhere).toBe(true);
      expect(a.state.contentVersion).toBe(1);
      expect(a.state.fields).toMatchObject(patch);
      await expect(a.send()).resolves.toMatchObject({ state: 'queued' });
      expect(sends().at(-1)!.expectedRevision).toBe(row.editedRevision);
      expect(a.state.editedElsewhere).toBe(false);
    });

    it('refuses an edit landing between the flush and the send handling', async () => {
      const { a, b } = await twoClients();
      a.edit({ subject: 'Final' });
      onSendAttempt = async () => {
        await b.reload();
        b.edit({ to: [MALLORY] });
        await b.flush();
      };

      await expect(a.send()).rejects.toMatchObject({ code: 'revision_mismatch' });

      expect((await h.draftRow(a.id)).state).toBe('editing');
      expect(a.state.fields.to).toEqual([MALLORY]);
      expect(a.state.fields.subject).toBe('Final');
    });

    it('sends the local version as a copy when unsaved edits meet an edit elsewhere', async () => {
      const { a, b } = await twoClients();
      const original = a.id;
      b.edit({ to: [MALLORY] });
      await b.flush();
      a.edit({ subject: 'Mine' });

      await expect(a.send()).resolves.toMatchObject({ state: 'queued' });

      expect(a.id).not.toBe(original);
      expect(a.state.forkedFrom).toBe(original);
      expect((await h.draftRow(original)).state).toBe('editing');
      const copy = await h.draftRow(a.id);
      expect(copy).toMatchObject({ state: 'queued', subject: 'Mine' });
      expect(copy.addresses.to).toEqual([ALICE]);
    });

    it('resends a lost response as the identical command, answered from the first', async () => {
      const { a } = await twoClients();
      lose = 'after';

      await expect(a.send()).resolves.toMatchObject({ state: 'queued' });

      const [first, second] = sends();
      expect(sends()).toHaveLength(2);
      expect(second).toEqual(first);
      expect(first!.expectedRevision).toBe((await h.draftRow(a.id)).editedRevision);
    });

    it('keeps the revision when the first attempt never arrived and an edit lands meanwhile', async () => {
      const { a, b } = await twoClients();
      lose = 'before';
      onSendAttempt = async (attempt) => {
        expect(attempt).toBeLessThanOrEqual(2);
        if (attempt !== 2) return;
        b.edit({ bcc: [MALLORY] });
        await b.flush();
      };

      await expect(a.send()).rejects.toMatchObject({ code: 'revision_mismatch' });

      expect(attempts).toBe(2);
      expect((await h.draftRow(a.id)).state).toBe('editing');
    });

    it('is not refused by provider bookkeeping, which changes no content', async () => {
      const { a } = await twoClients();
      const before = await h.draftRow(a.id);
      const [mailbox] = await handle.db
        .select()
        .from(mailboxes)
        .where(eq(mailboxes.id, h.mailbox.id));
      await ensureProviderDraft(
        {
          db: handle.db,
          mailbox: mailbox!,
          adapter: await h.sync.engine.adapterFor(handle.db, mailbox!),
          options: { outgoing: createOutgoingSanitizer(), blobs: h.blobs },
          now: () => h.clock.now,
        },
        a.id,
      );
      const after = await h.draftRow(a.id);
      expect(after.revision).toBeGreaterThan(before.revision);
      expect(after.editedRevision).toBe(before.editedRevision);

      await expect(a.send()).resolves.toMatchObject({ state: 'queued' });
    });

    it('binds a scheduled send, and a send after undo from a reopened composer', async () => {
      const { a, b } = await twoClients();
      const sendAt = new Date(h.clock.now + 3_600_000).toISOString();
      b.edit({ subject: 'Changed' });
      await b.flush();
      await expect(a.send({ sendAt })).rejects.toMatchObject({ code: 'revision_mismatch' });
      expect((await h.draftRow(a.id)).scheduled).toBe(false);

      await expect(a.send({ sendAt })).resolves.toMatchObject({ scheduled: true });
      await h.applied('mail.draft.unsend', { id: a.id });
      const reopened = await DraftSession.open(a.id, options());
      await expect(reopened.send()).resolves.toMatchObject({ state: 'queued', scheduled: false });
    });

    it('binds a send from a list to the row the list shows', async () => {
      const { a, b } = await twoClients();
      const shown = a.state.draft.editedRevision;
      b.edit({ to: [MALLORY] });
      await b.flush();
      const { api } = options();

      await expect(sendDraft(api, { id: a.id }, { expectedRevision: shown })).rejects.toMatchObject(
        { code: 'revision_mismatch' },
      );
      expect((await h.draftRow(a.id)).state).toBe('editing');

      await expect(
        sendDraft(api, { id: a.id }, { expectedRevision: b.state.draft.editedRevision }),
      ).resolves.toMatchObject({ state: 'queued' });
    });
  });
}
