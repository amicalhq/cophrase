// SPDX-License-Identifier: AGPL-3.0-only

// The quote route and the outgoing body builder against a migrated database: scoping by
// organization and author, the quote's remote images and re-attached inline parts. Avatars have
// their own suite (avatars.test.ts).
import type { DraftQuote } from '@cophrase/contracts';
import { userSettings, type DatabaseHandle, type LocalIdentity } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { createOutgoingSanitizer, createSanitizer } from '@cophrase/sanitize';
import { and, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MailModuleOptions } from '../src/options.ts';
import { sanitizerFrom } from '../src/options.ts';
import { buildOutgoingBody, quotedPartBytes } from '../src/quote/body.ts';
import { OutgoingHtmlError } from '../src/quote/outgoing.ts';
import { rowsOf } from '../src/threads.ts';
import { upsertBodies, upsertMessages, type MailboxRef } from '../src/repository.ts';
import { drafts, signatures } from '../src/schema.ts';
import {
  DRIVERS,
  addMailbox,
  attachment,
  colleagueIdentity,
  createMailApp,
  createMailDatabase,
  getJson,
  message,
} from './helpers.ts';

const API = 'https://mail.example.test';

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`compose HTML on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let app: FastifyInstance;
    let identity: LocalIdentity;
    let mailbox: MailboxRef;
    let options: MailModuleOptions;
    const fetchBlob = vi.fn(() => Promise.resolve(new Uint8Array([7, 7, 7])));

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
      options = {
        // Outside the app, as the host that boots the server configures it: blob URLs on the API
        // origin.
        sanitize: sanitizerFrom(
          createSanitizer({
            policyVersion: '1',
            urlPattern: /^https:\/\/mail\.example\.test\/v1\/mail\/blobs\/[^\s,"'()\\<>]{1,2040}$/,
          }),
        ),
        outgoing: createOutgoingSanitizer(),
        blobUrl: (path) => `${API}${path}`,
        fetchBlob,
      };
      ({ app, identity } = await createMailApp(handle, options));
      mailbox = await addMailbox(handle, identity, { address: 'me@example.test' });
      await setSetting('general', { timeZone: 'UTC' });
    });

    async function setSetting(key: string, value: unknown) {
      await handle.db
        .delete(userSettings)
        .where(
          and(
            eq(userSettings.organizationId, identity.organizationId),
            eq(userSettings.userId, identity.userId),
            eq(userSettings.key, key),
          ),
        );
      await handle.db.insert(userSettings).values({
        organizationId: identity.organizationId,
        userId: identity.userId,
        key,
        value,
      });
    }
    afterAll(async () => {
      await app?.close();
      await handle?.close();
    });
    beforeEach(() => {
      fetchBlob.mockClear();
    });

    async function storeOriginal(providerMessageId: string) {
      const original = message({
        providerMessageId,
        providerThreadId: `thread-${providerMessageId}`,
        from: { name: 'Alice Example', email: 'alice@example.com' },
        subject: 'Plans',
        internalDate: new Date(Date.UTC(2026, 10, 2, 15, 4)),
        attachments: [
          attachment({
            providerRef: `${providerMessageId}-logo`,
            filename: 'logo.png',
            mimeType: 'image/png',
            contentId: 'logo@alice',
            inline: true,
          }),
        ],
      });
      const stored = await handle.db.transaction(async (tx) => {
        const r = await upsertMessages(tx, mailbox, [original]);
        await upsertBodies(tx, mailbox, [
          {
            providerMessageId,
            html: '<p>Original <img src="cid:logo@alice" alt="logo"> <img src="https://news.example.com/p.png"></p><script>alert(1)</script>',
            text: 'Original',
          },
        ]);
        return r;
      });
      return stored.messageIds.get(providerMessageId)!;
    }

    async function draftFor(
      providerMessageId: string,
      userId: Id<'usr'> = identity.userId,
      extra = {},
    ) {
      const id = newId('drf');
      await handle.db.insert(drafts).values({
        id,
        organizationId: identity.organizationId,
        userId,
        mailboxId: mailbox.id,
        kind: 'reply',
        subject: 'Re: Plans',
        bodyHtml: `<p>Thanks!</p><img src="cophrase://mail/blobs/${newId('blb')}"><a href="${API}/v1/mail/blobs/attachments/att_x">f</a>`,
        bodyText: 'Thanks!',
        parentMailboxId: mailbox.id,
        parentProviderMessageId: providerMessageId,
        parentProviderThreadId: `thread-${providerMessageId}`,
        quoteMailboxId: mailbox.id,
        quoteProviderMessageId: providerMessageId,
        quoteProviderThreadId: `thread-${providerMessageId}`,
        quoteMode: 'collapsed',
        rfcMessageId: `<${id}@example.test>`,
        revision: 1,
        ...extra,
      });
      return id;
    }

    describe('quote route', () => {
      it('serves the quoted original sanitized, with cid images as blob URLs and remote images blocked', async () => {
        const messageId = await storeOriginal('q-1');
        const draftId = await draftFor('q-1');
        const { status, body } = await getJson<DraftQuote>(app, `/v1/mail/drafts/${draftId}/quote`);
        expect(status).toBe(200);
        expect(body.attribution).toBe(
          'On Mon, Nov 2, 2026 at 3:04 PM UTC, Alice Example <alice@example.com> wrote:',
        );
        expect(body.text).toBe('Original');
        expect(body.remoteImages).toBe(1);
        expect(body.html).toContain(
          `src="${API}/v1/mail/blobs/messages/${messageId}/cid/logo%40alice"`,
        );
        // Blocked: a placeholder, the original kept only for "Load images".
        expect(body.html).not.toMatch(/\ssrc="https:\/\/news\.example\.com/);
        expect(body.html).toContain('data-cophrase-src="https://news.example.com/p.png"');
        expect(body.html).not.toContain('<script');

        const allowed = await getJson<DraftQuote>(
          app,
          `/v1/mail/drafts/${draftId}/quote?remoteImages=allow`,
        );
        expect(allowed.body.html).toContain('src="https://news.example.com/p.png"');
      });

      it("writes the attribution date in the user's general.timeZone", async () => {
        await storeOriginal('q-tz');
        const draftId = await draftFor('q-tz');
        await setSetting('general', { timeZone: 'America/New_York' });
        try {
          const { body } = await getJson<DraftQuote>(app, `/v1/mail/drafts/${draftId}/quote`);
          expect(body.attribution).toBe(
            'On Mon, Nov 2, 2026 at 10:04 AM, Alice Example <alice@example.com> wrote:',
          );
        } finally {
          await setSetting('general', { timeZone: 'UTC' });
        }
      });

      it("answers 404 for another user's draft, a missing draft and a draft without a quote", async () => {
        await storeOriginal('q-2');
        const colleague = await colleagueIdentity(handle, identity.organizationId);
        const theirs = await draftFor('q-2', colleague.userId);
        expect((await getJson(app, `/v1/mail/drafts/${theirs}/quote`)).status).toBe(404);
        expect((await getJson(app, `/v1/mail/drafts/${newId('drf')}/quote`)).status).toBe(404);
        expect((await getJson(app, `/v1/mail/drafts/not-an-id/quote`)).status).toBe(404);
        const none = await draftFor('q-2', identity.userId, {
          quoteMailboxId: null,
          quoteProviderMessageId: null,
          quoteProviderThreadId: null,
          quoteMode: null,
        });
        expect((await getJson(app, `/v1/mail/drafts/${none}/quote`)).status).toBe(404);
      });
    });

    it('the composer-chip avatar route answers 404 with default settings and no avatar sources', async () => {
      // Every switch defaults on, but this server has no lookup service and no provider access:
      // nothing can be asked, so nothing is (no entry is even created).
      for (const email of ['alice@example.com', 'brand@brand.example', 'x']) {
        const r = await app.inject({
          method: 'GET',
          url: `/v1/mail/avatars/${encodeURIComponent(email)}`,
        });
        expect(r.statusCode).toBe(404);
      }
      const entries = await handle.db.execute(
        sql`select count(*)::int as n from mail.avatar_addresses`,
      );
      expect(rowsOf<{ n: number }>(entries)[0]!.n).toBe(0);
    });

    describe('outgoing body', () => {
      it('assembles body, signature and quote with no local URL and the original part re-attached', async () => {
        const messageId = await storeOriginal('q-3');
        const signatureId = newId('sig');
        await handle.db.insert(signatures).values({
          id: signatureId,
          organizationId: identity.organizationId,
          userId: identity.userId,
          name: 'Work',
          html: '<p>-- Me <img src="https://cdn.example.com/s.png" onerror="x()"></p>',
          revision: 1,
        });
        const draftId = await draftFor('q-3', identity.userId, { signatureId });
        const ctx = { organizationId: identity.organizationId, userId: identity.userId };
        const body = await buildOutgoingBody(handle.db, ctx, options, draftId);
        expect(body.html).not.toMatch(/cophrase:|mail\.example\.test|\/v1\/|onerror|<script/);
        expect(body.html).toContain('src="https://cdn.example.com/s.png"');
        expect(body.html).toContain('src="https://news.example.com/p.png"');
        expect(body.html).toContain('src="cid:logo@alice"');
        expect(body.quotedParts).toEqual([
          expect.objectContaining({
            messageId,
            contentId: 'logo@alice',
            sentContentId: 'logo@alice',
          }),
        ]);
        expect(body.text).toBe(
          'Thanks!\n\nf\n\n-- Me\n\nOn Mon, Nov 2, 2026 at 3:04 PM UTC, Alice Example <alice@example.com> wrote:\n> Original [logo]',
        );

        const bytes = await quotedPartBytes(handle.db, ctx, options, body.quotedParts[0]!);
        expect(bytes).toEqual(new Uint8Array([7, 7, 7]));
        expect(fetchBlob).toHaveBeenCalledTimes(1);
      });

      it('never sends a proxied image URL (it carries the reader token)', async () => {
        await storeOriginal('q-5');
        const proxied =
          'https://mirror.example.net/v1/image-proxy?u=https%3A%2F%2Fa.example%2Fx.png&t=v1.x';
        const draftId = await draftFor('q-5', identity.userId, {
          bodyHtml: `<p>Look</p><img src="${proxied}" alt="x"><img src="https://a.example/y.png">`,
        });
        const ctx = { organizationId: identity.organizationId, userId: identity.userId };
        const body = await buildOutgoingBody(handle.db, ctx, options, draftId);
        expect(body.html).not.toContain('image-proxy');
        expect(body.html).toContain('src="https://a.example/y.png"');
      });

      it('is scoped to the author and refuses without an outgoing sanitizer', async () => {
        await storeOriginal('q-4');
        const colleague = await colleagueIdentity(handle, identity.organizationId);
        const theirs = await draftFor('q-4', colleague.userId);
        const ctx = { organizationId: identity.organizationId, userId: identity.userId };
        await expect(buildOutgoingBody(handle.db, ctx, options, theirs)).rejects.toThrow(
          OutgoingHtmlError,
        );
        const mine = await draftFor('q-4');
        const { outgoing: _outgoing, ...without } = options;
        await expect(buildOutgoingBody(handle.db, ctx, without, mine)).rejects.toThrow(
          /No outgoing/,
        );
        const otherOrg = { organizationId: newId('org'), userId: identity.userId };
        await expect(
          quotedPartBytes(handle.db, otherOrg, options, {
            attachmentId: newId('att'),
            messageId: newId('msg'),
          }),
        ).resolves.toBeNull();
      });
    });
  });
}
