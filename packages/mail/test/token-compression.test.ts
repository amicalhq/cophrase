// SPDX-License-Identifier: AGPL-3.0-only

// Every route that renders mail with minted image tokens (the single body, body prefetch, the
// draft's quote) is sent uncompressed, cached renderings included: the tokens sit beside HTML
// anyone can send, and compression would let response sizes reveal them (BREACH). Lists stay
// compressed.
import type { DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { upsertBodies, upsertFolders, upsertMessages, type MailboxRef } from '../src/repository.ts';
import { drafts, messages, senderPreferences } from '../src/schema.ts';
import { passThroughSanitize } from '../src/testing.ts';
import {
  DRIVERS,
  GMAIL_FOLDERS,
  addMailbox,
  createMailApp,
  createMailDatabase,
  message,
} from './helpers.ts';

const BR = { 'accept-encoding': 'br, gzip' };
/** Long enough that size alone would not keep it uncompressed. */
const FILLER = '<p>Quarterly numbers attached, more below.</p>'.repeat(60);

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`token-bearing bodies uncompressed on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let app: FastifyInstance;
    let box: MailboxRef;
    let messageId: Id<'msg'>;
    let draftId: Id<'drf'>;

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
      const created = await createMailApp(handle, {
        sanitize: passThroughSanitize,
        blobUrl: (path) => `https://mail.example${path}`,
        imageProxy: { key: randomBytes(32).toString('base64'), publicUrl: 'https://mail.example' },
      });
      app = created.app;
      const { identity } = created;
      box = await addMailbox(handle, identity);
      await handle.db.transaction((tx) => upsertFolders(tx, box, GMAIL_FOLDERS));
      const stored = await handle.db.transaction(async (tx) => {
        const result = await upsertMessages(tx, box, [
          message({
            providerMessageId: 'm1',
            providerThreadId: 't1',
            from: { name: 'Alice', email: 'alice@example.com' },
          }),
          ...Array.from({ length: 20 }, (_, i) =>
            message({ providerMessageId: `x${i}`, providerThreadId: `tx${i}`, subject: `S ${i}` }),
          ),
        ]);
        await upsertBodies(tx, box, [
          {
            providerMessageId: 'm1',
            html: `${FILLER}<img src="https://images.example.com/chart.png">`,
            text: 'Numbers',
          },
        ]);
        return result;
      });
      messageId = stored.messageIds.get('m1')!;
      // A standing allow for the sender, so prefetch (which never asks) renders proxied images.
      await handle.db
        .update(messages)
        .set({ fromAuthenticated: true })
        .where(eq(messages.id, messageId));
      await handle.db.insert(senderPreferences).values({
        id: newId('spr'),
        organizationId: identity.organizationId,
        userId: identity.userId,
        matchType: 'address',
        matchValue: 'alice@example.com',
        remoteImages: 'allow',
      });
      draftId = newId('drf');
      await handle.db.insert(drafts).values({
        id: draftId,
        organizationId: identity.organizationId,
        userId: identity.userId,
        mailboxId: box.id,
        kind: 'reply',
        subject: 'Re: Numbers',
        bodyHtml: '<p>Thanks</p>',
        bodyText: 'Thanks',
        parentMailboxId: box.id,
        parentProviderMessageId: 'm1',
        parentProviderThreadId: 't1',
        quoteMailboxId: box.id,
        quoteProviderMessageId: 'm1',
        quoteProviderThreadId: 't1',
        quoteMode: 'collapsed',
        rfcMessageId: `<${draftId}@example.test>`,
        revision: 1,
      });
    });
    afterAll(async () => {
      await app?.close();
      await handle?.close();
    });

    const routes = () => [
      { method: 'GET' as const, url: `/v1/mail/messages/${messageId}/body?remoteImages=allow` },
      { method: 'GET' as const, url: `/v1/mail/messages/${messageId}/body` },
      {
        method: 'POST' as const,
        url: '/v1/mail/bodies',
        payload: { messageIds: [messageId] },
      },
      { method: 'GET' as const, url: `/v1/mail/drafts/${draftId}/quote?remoteImages=allow` },
    ];

    it('sends every token-bearing rendering uncompressed, cached or not', async () => {
      for (const route of routes()) {
        for (const attempt of ['first', 'cached']) {
          const response = await app.inject({ ...route, headers: BR });
          expect(response.statusCode, `${route.url} ${attempt}`).toBe(200);
          // The rendering does carry a proxy token, and is long enough to compress.
          expect(response.body, route.url).toMatch(/t=v1\.usr_/);
          expect(response.rawPayload.byteLength).toBeGreaterThan(1024);
          expect(response.headers['content-encoding'], `${route.url} ${attempt}`).toBeUndefined();
        }
      }
    });

    it('still compresses lists', async () => {
      const list = await app.inject({
        method: 'GET',
        url: `/v1/mail/threads?mailboxId=${box.id}&limit=50`,
        headers: BR,
      });
      expect(list.statusCode).toBe(200);
      expect(list.headers['content-encoding']).toBe('br');
    });
  });
}
