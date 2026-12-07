// SPDX-License-Identifier: AGPL-3.0-only

// Sync batches reach clients: an SSE subscriber on /v1/events gets a `changes` event after the
// engine commits a batch (not only after commands).
import { ensureLocalIdentity } from '@cophrase/db';
import { loadServerConfig } from '@cophrase/config';
import { FAKE_ACCESS_TOKEN, GmailFake } from '@cophrase/mail-providers/gmail/fake';
import { createTestPglite } from '@cophrase/db/testing';
import {
  createEventHub,
  createServer,
  moduleMigrations,
  localServerIdentity,
} from '@cophrase/server';
import { describe, expect, it } from 'vitest';
import { createMailModule, mailModule } from '../src/module.ts';
import { createMailbox } from '../src/repository.ts';
import { createMailSync } from '../src/sync/index.ts';
import { FakeCredentials, CAPABILITIES, recent } from './sync-helpers.ts';

describe('sync change notifications', () => {
  it('sends an SSE changes event after a sync batch', async () => {
    const handle = await createTestPglite({ modules: moduleMigrations([mailModule]) });
    const identity = await ensureLocalIdentity(handle.db);
    const fake = new GmailFake();
    fake.insertMessage({
      from: { email: 'alice@example.test' },
      to: [{ email: 'user@cophrase.test' }],
      subject: 'Hello',
      date: recent(1),
      text: 'Hi',
    });
    const credentials = new FakeCredentials();
    const events = createEventHub({ debounceMs: 5 });
    const sync = createMailSync({
      credentials,
      adapters: { fetch: fake.fetch, gmail: { sleep: () => Promise.resolve() } },
    });
    const serverConfig = loadServerConfig({ NODE_ENV: 'test' });
    const app = await createServer({
      config: serverConfig,
      db: handle.db,
      modules: [createMailModule({ sync })],
      deployment: 'remote',
      localIdentityPolicy: { allowed: true },
      serverIdentity: localServerIdentity('remote', { allowed: true }, identity),
      events,
      heartbeatMs: 60_000,
    });
    const abort = new AbortController();
    try {
      const mailboxId = await handle.db.transaction((tx) =>
        createMailbox(tx, {
          organizationId: identity.organizationId,
          ownerUserId: identity.userId,
          provider: 'gmail',
          address: 'user@cophrase.test',
          capabilities: CAPABILITIES.gmail,
          authMethod: 'oauth',
        }),
      );
      credentials.setOAuth(mailboxId, FAKE_ACCESS_TOKEN);
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const response = await fetch(`${address}/v1/events`, { signal: abort.signal });
      expect(response.status).toBe(200);
      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      const received = (async () => {
        const decoder = new TextDecoder();
        let text = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return text;
          text += decoder.decode(value);
          if (text.includes('"type":"changes"')) return text;
        }
      })();
      // Wait until the stream is subscribed before the batch commits.
      await expect.poll(() => events.listenerCount(identity.organizationId)).toBe(1);
      await sync.engine.syncMailbox(handle.db, mailboxId, {
        notify: (organizationId, seq) => events.notifyChanges(organizationId, seq),
      });
      expect(await received).toContain('"type":"changes"');
    } finally {
      abort.abort();
      await app.close();
      events.close();
      await sync.close();
      await handle.close();
    }
  });
});
