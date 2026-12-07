// SPDX-License-Identifier: AGPL-3.0-only

// The sanitizer through the product path: messages whose HTML bodies are the
// sanitizer's XSS corpus are synced from the Gmail fake (bodies prefetched by the engine) and
// read back through `GET /v1/mail/messages/:id/body` of a mail module wired like the desktop
// utility process. Every vector must come back neutralized (nothing executable, navigating or
// remote), and fidelity samples must keep their layout and text.
import { loadServerConfig } from '@cophrase/config';
import type { MessageBody } from '@cophrase/contracts';
import { type DatabaseHandle, ensureLocalIdentity } from '@cophrase/db';
import { createTestPglite } from '@cophrase/db/testing';
import { FAKE_ACCESS_TOKEN, GmailFake } from '@cophrase/mail-providers/gmail/fake';
import { createSanitizer } from '@cophrase/sanitize';
import { VECTORS, audit, buildCorpus } from '@cophrase/sanitize/testing';
import { createServer, moduleMigrations, localServerIdentity } from '@cophrase/server';
import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMailModule, mailModule } from '../src/module.ts';
import { sanitizerFrom } from '../src/options.ts';
import { createMailbox } from '../src/repository.ts';
import { createMailSync, type MailSync } from '../src/sync/index.ts';
import { CAPABILITIES, FakeCredentials } from './sync-helpers.ts';

const corpus = buildCorpus();
const newsletter = corpus.find((email) => email.kind === 'newsletter')!.html;
const FIDELITY = ['newsletter-2', 'transactional-2', 'outlook-4', 'gmail-reply-2', 'tracking-1'];

describe('sanitized bodies through the read API (PGlite)', () => {
  let handle: DatabaseHandle;
  let app: FastifyInstance;
  let sync: MailSync;
  /** Subject → message ID. */
  const ids = new Map<string, string>();

  beforeAll(async () => {
    handle = await createTestPglite({ modules: moduleMigrations([mailModule]) });
    const identity = await ensureLocalIdentity(handle.db);
    const gmail = new GmailFake();
    const insert = (subject: string, html: string, index: number) =>
      gmail.insertMessage(
        {
          from: { email: 'sender@example.test' },
          to: [{ email: gmail.address }],
          subject,
          date: new Date(Date.now() - (index + 1) * 60_000),
          html,
        },
        { labelIds: ['INBOX'] },
      );
    let index = 0;
    for (const vector of VECTORS) {
      const payload = vector.html.replaceAll('__X__', 'parent.__hit()');
      insert(`vector ${vector.id}`, payload, index++);
      insert(`embedded ${vector.id}`, newsletter.replace('</body>', `${payload}</body>`), index++);
    }
    for (const id of FIDELITY)
      insert(`corpus ${id}`, corpus.find((e) => e.id === id)!.html, index++);

    const credentials = new FakeCredentials();
    sync = createMailSync({
      credentials,
      adapters: { fetch: gmail.fetch, gmail: { sleep: () => Promise.resolve() } },
      // The whole test mailbox in one run, bodies included.
      buckets: { gmail: { capacity: 10_000, refillPerSecond: 10_000 } },
      runBudgetMs: 120_000,
    });
    // As the desktop utility process wires it.
    const serverConfig = loadServerConfig({ NODE_ENV: 'test' });
    app = await createServer({
      config: serverConfig,
      db: handle.db,
      modules: [
        createMailModule({
          sync,
          sanitize: sanitizerFrom(createSanitizer({ policyVersion: '1' })),
          sanitizePolicyVersion: 1,
          blobUrl: (path) => `cophrase://${path.replace(/^\/v1\//, '')}`,
        }),
      ],
      deployment: 'embedded',
      serverIdentity: localServerIdentity('embedded', {}, identity),
    });
    const mailboxId = await handle.db.transaction((tx) =>
      createMailbox(tx, {
        organizationId: identity.organizationId,
        ownerUserId: identity.userId,
        provider: 'gmail',
        address: gmail.address,
        capabilities: CAPABILITIES.gmail,
        authMethod: 'oauth',
      }),
    );
    credentials.setOAuth(mailboxId, FAKE_ACCESS_TOKEN);
    for (let run = 0; run < 20; run += 1) {
      if ((await sync.engine.syncMailbox(handle.db, mailboxId)).delayMs !== 0) break;
    }
    const rows = (
      (await handle.db.execute(sql`
        select m.id, m.subject, b.html is not null as has_html from mail.messages m
        left join mail.message_bodies b on b.message_id = m.id`)) as {
        rows: { id: string; subject: string; has_html: boolean }[];
      }
    ).rows;
    for (const row of rows) {
      // Prefetch stored the original HTML of every message: the reads below never fetch.
      expect(row.has_html, row.subject).toBe(true);
      ids.set(row.subject, row.id);
    }
    expect(ids.size).toBe(VECTORS.length * 2 + FIDELITY.length);
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await sync?.close();
    await handle?.close();
  });

  const body = async (subject: string, remoteImages: 'block' | 'allow' = 'block') => {
    const id = ids.get(subject);
    expect(id, subject).toBeDefined();
    const response = await app.inject({
      url: `/v1/mail/messages/${id}/body?remoteImages=${remoteImages}`,
    });
    expect(response.statusCode).toBe(200);
    return response.json<MessageBody>();
  };

  describe.each(VECTORS)('$group / $id', (vector) => {
    it('is neutralized alone and inside an email', async () => {
      for (const subject of [`vector ${vector.id}`, `embedded ${vector.id}`]) {
        const { html } = await body(subject);
        expect(audit(html ?? ''), subject).toEqual([]);
      }
    });

    it('has nothing executable with remote images allowed', async () => {
      const { html } = await body(`vector ${vector.id}`, 'allow');
      expect(audit(html ?? '').filter((finding) => finding.severity !== 'leak')).toEqual([]);
    });
  });

  it('blocks remote images and counts them, and loads them on request', async () => {
    const blocked = await body('corpus tracking-1');
    expect(blocked.remoteImages).toBeGreaterThan(0);
    expect(blocked.html).not.toMatch(/<img[^>]*\ssrc="(https?:)?\/\//i);
    const allowed = await body('corpus tracking-1', 'allow');
    expect(allowed.html).toMatch(/<img[^>]*\ssrc="https:\/\//i);
  });

  it.each(FIDELITY)('%s keeps its layout and text', async (id) => {
    const original = corpus.find((email) => email.id === id)!.html;
    const { html } = await body(`corpus ${id}`);
    const tables = (value: string) =>
      value.replace(/<!--[\s\S]*?-->/g, '').match(/<table\b/gi)?.length ?? 0;
    const text = (value: string) =>
      value
        .replace(/<style[\s\S]*?<\/style>|<!--[\s\S]*?-->|<[^>]+>/g, ' ')
        .replace(/&nbsp;|\s+/g, ' ')
        .trim().length;
    expect(tables(html!)).toBe(tables(original));
    expect(text(html!)).toBeGreaterThan(text(original) * 0.8);
    expect(audit(html!)).toEqual([]);
  });

  it('rewrites inline cid images to the blob route', async () => {
    const { html } = await body('corpus transactional-2');
    const id = ids.get('corpus transactional-2');
    expect(html).toContain(`cophrase://mail/blobs/messages/${id}/cid/`);
    expect(html).not.toMatch(/src="cid:/i);
  });
});
