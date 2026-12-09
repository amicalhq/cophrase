// SPDX-License-Identifier: AGPL-3.0-only

// A keypress during a backfill: against the Gmail fake with a per-user rate limit, the sync
// lane paces itself under it (no throttling) and an archive's write-back still reaches the
// provider within a few seconds while the backfill runs, through the real job runner.
//
// The quota and the mailbox budget are both scaled 10x (2,500 units/s, 450 tokens/s) so the
// backfill takes seconds, not minutes; their ratios are the defaults' (DEFAULT_BUCKETS.gmail).
import { MAIL_COMMANDS } from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { FAKE_ACCESS_TOKEN, GmailFake } from '@cophrase/mail-providers/gmail/fake';
import { createJobRunner, type JobRunner } from '@cophrase/server';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mailboxes, messages } from '../src/schema.ts';
import { DEFAULT_BUCKETS } from '../src/sync/adapters.ts';
import { DRIVERS, createMailDatabase } from './helpers.ts';
import { liveMessages, syncHarness, type SyncHarness } from './sync-helpers.ts';

/** CI sets TIMING_SCALE: a shared CI runner is several times slower than a developer machine. */
const TIMING_SCALE = Number(process.env.TIMING_SCALE) || 1;
const SCALE = 10;
const DAY = 86_400_000;

async function until(check: () => Promise<boolean>, timeoutMs: number): Promise<number> {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > timeoutMs) throw new Error(`not reached within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return Date.now() - started;
}

for (const driver of DRIVERS) {
  describe.runIf(driver.enabled)(`write-back during a backfill (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let fake: GmailFake;
    let harness: SyncHarness;
    let runner: JobRunner;
    let mailboxId: Id<'mbx'>;

    beforeEach(async () => {
      handle = await createMailDatabase(driver);
      fake = new GmailFake({ quota: { unitsPerSecond: 250 * SCALE } });
      const gmail = DEFAULT_BUCKETS.gmail;
      harness = await syncHarness(handle, {
        adapters: { fetch: fake.fetch.bind(fake) },
        buckets: {
          gmail: {
            capacity: gmail.capacity * SCALE,
            refillPerSecond: gmail.refillPerSecond * SCALE,
            backgroundShare: gmail.backgroundShare!,
          },
        },
        // No body prefetch work: every message is older than the prefetch window.
        bodyPrefetchDays: 1,
        // The bucket's lanes at a scaled-up rate are under test; the per-minute ledger (which
        // first-sync-writes covers) would pace the scaled backfill at its real-world start.
        gmailQuota: false,
      });
    });
    afterEach(async () => {
      await runner?.stop();
      await harness.close();
      await handle.close();
    });

    it('archives within seconds while a large backfill runs, without throttling', async () => {
      const total = 1500;
      for (let index = 0; index < total; index += 1) {
        fake.loadMessage(
          {
            from: { name: 'Sender', email: `s${index % 40}@example.test` },
            to: [{ email: 'user@cophrase.test' }],
            subject: `Old ${index}`,
            date: new Date(Date.now() - 40 * DAY - index * 3_600_000),
            text: 'x',
          },
          { labelIds: index % 3 === 0 ? ['INBOX'] : [] },
        );
      }
      fake.finishLoad();
      const target = fake.insertMessage(
        {
          from: { name: 'Alice', email: 'alice@example.test' },
          to: [{ email: 'user@cophrase.test' }],
          subject: 'Archive me',
          date: new Date(Date.now() - 2 * DAY),
          text: 'Hi',
        },
        { labelIds: ['INBOX'] },
      );
      mailboxId = await harness.addMailbox('gmail');
      harness.credentials.setOAuth(mailboxId, FAKE_ACCESS_TOKEN);
      const [row] = await handle.db.select().from(mailboxes).where(eq(mailboxes.id, mailboxId));
      await handle.db
        .update(mailboxes)
        .set({ capabilities: { ...row!.capabilities, write: true } })
        .where(eq(mailboxes.id, mailboxId));
      runner = createJobRunner({ db: handle.db, jobs: harness.sync.jobs, pollIntervalMs: 50 });
      await runner.start();

      // First paint brings the newest Inbox thread; the backfill keeps going.
      let threadId: Id<'thr'> | null = null;
      await until(async () => {
        const [message] = await handle.db
          .select({ threadId: messages.threadId })
          .from(messages)
          .where(eq(messages.providerMessageId, target));
        threadId = message?.threadId ?? null;
        return threadId !== null;
      }, 20_000);
      expect((await liveMessages(handle, mailboxId)).length).toBeLessThan(total / 2);

      const response = await harness.app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: {
          id: newId('cmd'),
          type: MAIL_COMMANDS.archive,
          payload: { threadIds: [threadId], archived: true },
        },
      });
      expect(response.json()).toMatchObject({ status: 'applied', result: { affected: 1 } });
      const tookMs = await until(
        () => Promise.resolve(!fake.getMessage(target)!.labelIds.includes('INBOX')),
        10_000 * TIMING_SCALE,
      );
      // The 2 s batching delay plus a poll; never the backfill's pace.
      expect(tookMs).toBeLessThan(2_000 + 3_000 * TIMING_SCALE);
      // The provider had not finished being listed when the write landed.
      expect((await liveMessages(handle, mailboxId)).length).toBeLessThan(total + 1);

      await until(async () => (await liveMessages(handle, mailboxId)).length === total + 1, 60_000);
      // Paced under the limit: Gmail never had to throttle the mailbox.
      expect(fake.throttled).toBe(0);
    });
  });
}
