// SPDX-License-Identifier: AGPL-3.0-only

// End to end through the Gmail fake and the real job runner: a triage command, the write-back
// job applying it at the fake, the next sync's history echo settling to synced, and undo.
import { MAIL_COMMANDS } from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { FAKE_ACCESS_TOKEN, GmailFake } from '@cophrase/mail-providers/gmail/fake';
import { createJobRunner } from '@cophrase/server';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mailboxes, messageLabels, messages, writebackOps } from '../src/schema.ts';
import { DRIVERS, createMailDatabase } from './helpers.ts';
import { recent, syncHarness, type SyncHarness } from './sync-helpers.ts';

for (const driver of DRIVERS) {
  describe.runIf(driver.enabled)(`triage end to end on the Gmail fake (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let fake: GmailFake;
    let harness: SyncHarness;
    let mailboxId: Id<'mbx'>;

    beforeEach(async () => {
      handle = await createMailDatabase(driver);
      fake = new GmailFake();
      harness = await syncHarness(handle, {
        adapters: { fetch: fake.fetch.bind(fake), gmail: { sleep: () => Promise.resolve() } },
        writebackDelayMs: 0,
      });
      mailboxId = await harness.addMailbox('gmail');
      harness.credentials.setOAuth(mailboxId, FAKE_ACCESS_TOKEN);
      const [row] = await handle.db.select().from(mailboxes).where(eq(mailboxes.id, mailboxId));
      await handle.db
        .update(mailboxes)
        .set({ capabilities: { ...row!.capabilities, write: true } })
        .where(eq(mailboxes.id, mailboxId));
    });
    afterEach(async () => {
      await harness.close();
      await handle.close();
    });

    const runJobs = async () => {
      const runner = createJobRunner({ db: handle.db, jobs: harness.sync.jobs, leaseMs: 30_000 });
      await runner.drain();
    };

    it('archive reaches the provider, the echo settles, undo restores it', async () => {
      const providerId = fake.insertMessage(
        {
          from: { name: 'Alice', email: 'alice@example.test' },
          to: [{ email: 'user@cophrase.test' }],
          subject: 'Hello',
          date: recent(1),
          text: 'Hi',
        },
        { labelIds: ['INBOX'] },
      );
      await harness.runUntilIdle(mailboxId);
      const [row] = await handle.db
        .select()
        .from(messages)
        .where(eq(messages.providerMessageId, providerId));
      const archive = newId('cmd');
      const response = await harness.app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: {
          id: archive,
          type: MAIL_COMMANDS.archive,
          payload: { threadIds: [row!.threadId], archived: true },
        },
      });
      expect(response.json()).toMatchObject({ status: 'applied', result: { affected: 1 } });

      await runJobs();
      expect(fake.getMessage(providerId)!.labelIds).not.toContain('INBOX');
      expect(await handle.db.select().from(writebackOps)).toEqual([]);
      // The next sync sees our own change in history; nothing flips back.
      await harness.runUntilIdle(mailboxId);
      const memberships = await handle.db
        .select()
        .from(messageLabels)
        .where(eq(messageLabels.messageId, row!.id));
      expect(memberships.every((m) => m.providerState === 'synced')).toBe(true);
      const inbox = await harness.app.inject({ url: '/v1/mail/threads?view=inbox' });
      expect(inbox.json<{ threads: unknown[] }>().threads).toEqual([]);

      await harness.app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: { id: newId('cmd'), type: MAIL_COMMANDS.undo, payload: { commandIds: [archive] } },
      });
      await runJobs();
      expect(fake.getMessage(providerId)!.labelIds).toContain('INBOX');
      await harness.runUntilIdle(mailboxId);
      const again = await harness.app.inject({ url: '/v1/mail/threads?view=inbox' });
      expect(again.json<{ threads: unknown[] }>().threads).toHaveLength(1);
    });
  });
}
