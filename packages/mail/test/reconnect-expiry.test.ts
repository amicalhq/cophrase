// SPDX-License-Identifier: AGPL-3.0-only

// Unreconnected mailboxes: entering `reconnect_required` starts the workspace's purge period,
// the owner is told at once and a week before the date, and the mailbox then goes through the
// unlinking removal; reconnecting ends the period. Periods are crossed with the job clock.
import { jobs, type DatabaseHandle } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { JobContext, SystemMail, SystemNotice, WorkspaceLimitSource } from '@cophrase/server';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setMailboxStatus } from '../src/repository.ts';
import { mailboxes } from '../src/schema.ts';
import { RECONNECT_EXPIRY_ACTOR, RECONNECT_EXPIRY_JOB } from '../src/sync/reconnect.ts';
import { createMailSync, PURGE_JOB } from '../src/sync/index.ts';
import { noCredentials } from '../src/credentials.ts';
import { DRIVERS, addMailbox, createMailDatabase, otherIdentity } from './helpers.ts';

const DAY = 86_400_000;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`unreconnected mailbox purge (${driver.name})`, () => {
    let handle: DatabaseHandle;
    const outbox: SystemNotice[] = [];
    const systemMail: SystemMail = {
      send: (mail) => {
        outbox.push(mail);
        return Promise.resolve();
      },
      appUrl: 'https://app.example',
    };
    /** Workspaces with a 30-day period; every other has none. */
    const ruled = new Set<string>();
    const limits: WorkspaceLimitSource = {
      limits: (_db, organizationId) =>
        Promise.resolve({
          mailboxesPerUser: null,
          searchWindowDays: null,
          reconnectPurgeAfterDays: ruled.has(organizationId) ? 30 : null,
        }),
    };
    const sync = createMailSync({ credentials: noCredentials, limits });
    const job = sync.jobs[RECONNECT_EXPIRY_JOB]!;
    const run = (at: number, mail: SystemMail | null = systemMail) =>
      job.handle({
        db: handle.db,
        job: {} as never,
        signal: new AbortController().signal,
        log: quiet,
        notifyChanges: () => {},
        modules: [],
        runCommand: () => Promise.reject(new Error('no command runner')),
        deriveCommandId: () => Promise.reject(new Error('no command ids')),
        publish: () => {},
        now: () => at,
        ...(mail ? { systemMail: mail } : {}),
      } satisfies JobContext);
    const mailbox = async (id: Id<'mbx'>) =>
      (await handle.db.select().from(mailboxes).where(eq(mailboxes.id, id)))[0]!;
    const purgeQueued = async (id: Id<'mbx'>) =>
      (
        await handle.db
          .select()
          .from(jobs)
          .where(and(eq(jobs.kind, PURGE_JOB), eq(jobs.status, 'queued')))
      ).some((row) => (row.payload as { mailboxId?: string }).mailboxId === id);
    const revoke = (ref: { id: Id<'mbx'>; organizationId: Id<'org'> }) =>
      handle.db.transaction((tx) => setMailboxStatus(tx, ref, 'reconnect_required'));

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
    });
    afterAll(async () => {
      await sync.close();
      await handle?.close();
    });

    it('is told at once and a week ahead, then purged after 30 days', async () => {
      const me = await otherIdentity(handle);
      ruled.add(me.organizationId);
      const ref = await addMailbox(handle, me, { address: 'box@example.com' });
      expect((await mailbox(ref.id)).reconnectRequiredSince).toBeNull();
      await revoke(ref);
      const since = (await mailbox(ref.id)).reconnectRequiredSince!;
      expect(since).toBeInstanceOf(Date);
      // Marked: one notice now, naming the purge date.
      const start = since.getTime();
      outbox.length = 0;
      await run(start + 60_000);
      await run(start + 2 * 60_000);
      expect(outbox).toEqual([
        expect.objectContaining({
          kind: 'mailbox-notice',
          to: `${me.userId}@example.com`,
          event: 'reconnect_required',
          address: 'box@example.com',
          purgeAt: new Date(start + 30 * DAY),
          url: 'https://app.example/settings/mailboxes',
        }),
      ]);
      // Day 22: nothing new. Day 23: the week-ahead notice.
      await run(start + 22 * DAY);
      expect(outbox).toHaveLength(1);
      await run(start + 23 * DAY);
      expect(outbox.at(-1)).toMatchObject({
        event: 'purge_soon',
        purgeAt: new Date(start + 30 * DAY),
      });
      await run(start + 29 * DAY);
      expect((await mailbox(ref.id)).status).toBe('reconnect_required');
      // Day 30: the unlinking removal starts (status `removing`, the purge job queued).
      await run(start + 30 * DAY + 2);
      expect((await mailbox(ref.id)).status).toBe('removing');
      expect(await purgeQueued(ref.id)).toBe(true);
      expect(outbox).toHaveLength(2);
    });

    it('starts over when the mailbox is reconnected', async () => {
      const me = await otherIdentity(handle);
      ruled.add(me.organizationId);
      const ref = await addMailbox(handle, me);
      await revoke(ref);
      const start = (await mailbox(ref.id)).reconnectRequiredSince!.getTime();
      await run(start + 1);
      expect((await mailbox(ref.id)).reconnectNoticeAt).not.toBeNull();
      // Reconnected: the period and its notices end.
      await handle.db.transaction((tx) => setMailboxStatus(tx, ref, 'syncing'));
      const back = await mailbox(ref.id);
      expect(back.reconnectRequiredSince).toBeNull();
      expect(back.reconnectNoticeAt).toBeNull();
      await run(start + 40 * DAY);
      expect((await mailbox(ref.id)).status).toBe('syncing');
    });

    it('moves the date when the week-ahead notice comes late, and purges unnoticed without mail', async () => {
      const me = await otherIdentity(handle);
      ruled.add(me.organizationId);
      const late = await addMailbox(handle, me);
      await revoke(late);
      const start = (await mailbox(late.id)).reconnectRequiredSince!.getTime();
      outbox.length = 0;
      // The runner was off for 35 days: the first notice is the last one, a week ahead.
      await run(start + 35 * DAY);
      expect(outbox).toEqual([
        expect.objectContaining({ event: 'purge_soon', purgeAt: new Date(start + 42 * DAY) }),
      ]);
      expect((await mailbox(late.id)).status).toBe('reconnect_required');
      await run(start + 42 * DAY);
      expect((await mailbox(late.id)).status).toBe('removing');

      // A server without its own mail can't tell anyone: the app shows the state, the date holds.
      const silent = await addMailbox(handle, me);
      await revoke(silent);
      const at = (await mailbox(silent.id)).reconnectRequiredSince!.getTime();
      await run(at + 30 * DAY, null);
      expect((await mailbox(silent.id)).status).toBe('removing');
    });

    it('keeps mailboxes where the workspace has no period, and counts imports from first sight', async () => {
      const free = await otherIdentity(handle);
      const kept = await addMailbox(handle, free);
      await revoke(kept);
      await run(Date.now() + 400 * DAY);
      expect((await mailbox(kept.id)).status).toBe('reconnect_required');
      expect((await mailbox(kept.id)).reconnectNoticeAt).toBeNull();

      const me = await otherIdentity(handle);
      ruled.add(me.organizationId);
      const imported = await addMailbox(handle, me);
      // An import writes the status without the repository: no start recorded.
      await handle.db
        .update(mailboxes)
        .set({ status: 'reconnect_required' })
        .where(eq(mailboxes.id, imported.id));
      const seen = Date.now() + DAY;
      await run(seen);
      expect((await mailbox(imported.id)).reconnectRequiredSince).toEqual(new Date(seen));
      await run(seen + 23 * DAY);
      await run(seen + 29 * DAY);
      expect((await mailbox(imported.id)).status).toBe('reconnect_required');
      await run(seen + 30 * DAY);
      expect((await mailbox(imported.id)).status).toBe('removing');
      expect(RECONNECT_EXPIRY_ACTOR).toBe('system:reconnect-expiry');
    });
  });
}
