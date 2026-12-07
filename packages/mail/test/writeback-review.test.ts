// SPDX-License-Identifier: AGPL-3.0-only

// Write-back edge cases: a command overlapping a completion on a sibling message (lock order,
// Postgres), a stale retry finding the provider already at the target, IMAP-style re-pinning
// after a move, undo racing an in-flight op, and settle giving up after a day.
import { MAIL_COMMANDS } from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { ProviderError } from '@cophrase/mail-providers';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DRIVERS, createMailDatabase } from './helpers.ts';
import { gate } from './writeback-fake.ts';
import {
  drain,
  expectInvariant,
  harness,
  membershipOf,
  notificationsOf,
  opsOf,
  type Harness,
} from './writeback-helpers.ts';

for (const driver of DRIVERS) {
  describe.runIf(driver.enabled)(`write-back edge cases (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
    });
    beforeEach(async () => {
      h = await harness(handle, 'labels');
    });
    afterEach(async () => {
      await h.close();
    });

    it.runIf(driver.name === 'postgres')(
      'a command on one message overlaps the completion of its sibling without deadlock',
      async () => {
        const first = await h.seed({ providerThreadId: 'pt-race' });
        const second = await h.seed({ providerThreadId: 'pt-race', unread: true });
        await h.command(MAIL_COMMANDS.setStarred, { messageIds: [first.messageId], starred: true });
        // Pause the completion of `first` inside its transaction, after it queued a settle (the
        // seq advisory lock is held from there to commit).
        const hold = gate();
        const entered = gate();
        h.afterSettlesQueued = async () => {
          h.afterSettlesQueued = null;
          entered.open();
          await hold.promise;
        };
        const completion = h.writeback(3000);
        await entered.promise;
        // A command on the sibling message of the same thread: it must wait for the
        // completion's thread lock, not take the thread and then wait for the seq lock.
        const command = h.command(MAIL_COMMANDS.setRead, {
          messageIds: [second.messageId],
          read: true,
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
        hold.open();
        const [response] = await Promise.all([command, completion]);
        expect(response.status).toBe('applied');
        await expectInvariant(h);
      },
    );

    it('a stale retry that finds the provider already at the target completes, not reverts', async () => {
      const a = await h.seed();
      await h.command(MAIL_COMMANDS.trash, { threadIds: [a.threadId], trashed: true });
      // Round one: trash lands (and drops INBOX at the provider); remove-INBOX fails transiently.
      h.provider.failItem = (op) =>
        op.kind === 'remove_labels' ? new ProviderError('network', 'blip') : null;
      await h.writeback(3000);
      expect([...h.provider.messages.get(a.providerMessageId)!.folders]).toEqual(['TRASH']);
      h.provider.failItem = null;
      // The retry comes after the stale threshold: compare-and-set sees INBOX already gone.
      await drain(h, 11 * 60_000);
      expect(await notificationsOf(h)).toEqual([]);
      expect(await membershipOf(h, a.messageId, 'INBOX')).toBeNull();
      expect(await membershipOf(h, a.messageId, 'TRASH')).toBe('synced');
      expect(await opsOf(h)).toEqual([]);
      await expectInvariant(h);
    });

    it('undo racing an in-flight op queues behind it and wins', async () => {
      const a = await h.seed();
      const archive = newId('cmd');
      await h.command(MAIL_COMMANDS.archive, { threadIds: [a.threadId], archived: true }, archive);
      const hold = gate();
      const entered = gate();
      h.provider.beforeApply = async () => {
        entered.open();
        await hold.promise;
      };
      const running = h.writeback(3000);
      await entered.promise;
      await h.command(MAIL_COMMANDS.undo, { commandIds: [archive] });
      // The remove is in flight; the add waits behind it, and the Inbox shows locally.
      expect(await membershipOf(h, a.messageId, 'INBOX')).toBe('pending_add');
      const ops = await opsOf(h);
      expect(ops.map((op) => [op.kind, op.state]).sort()).toEqual([
        ['add_label', 'queued'],
        ['remove_label', 'in_flight'],
      ]);
      await expectInvariant(h);
      h.provider.beforeApply = null;
      hold.open();
      await running;
      expect(await membershipOf(h, a.messageId, 'INBOX')).toBe('pending_add');
      await expectInvariant(h);
      await drain(h);
      expect([...h.provider.messages.get(a.providerMessageId)!.folders]).toEqual(['INBOX']);
      expect(await membershipOf(h, a.messageId, 'INBOX')).toBe('synced');
    });

    it('a settle that keeps failing gives up after a day', async () => {
      const a = await h.seed();
      await h.command(MAIL_COMMANDS.setStarred, { messageIds: [a.messageId], starred: true });
      h.provider.writeStateError = new ProviderError('network', 'down');
      await h.writeback(3000);
      expect(await opsOf(h)).toMatchObject([{ kind: 'settle', state: 'queued', attempts: 1 }]);
      await h.writeback(25 * 3_600_000);
      expect(await opsOf(h)).toEqual([]);
    });
  });

  describe.runIf(driver.enabled)(`write-back pins on a folder provider (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
    });
    beforeEach(async () => {
      h = await harness(handle, 'folders');
    });
    afterEach(async () => {
      await h.close();
    });

    it('a flag op queued behind a move is re-pinned to where the move put the message', async () => {
      const a = await h.seed({ folders: [{ folderProviderId: 'inbox', uid: '5' }] });
      await h.command(MAIL_COMMANDS.archive, { threadIds: [a.threadId], archived: true });
      await h.command(MAIL_COMMANDS.setStarred, { messageIds: [a.messageId], starred: true });
      const flag = (await opsOf(h)).find((op) => op.kind === 'set_flag')!;
      // Pinned where the message still is (the pending source), with its UID.
      expect(flag).toMatchObject({ fromLabelId: await h.labelId('inbox'), pinUid: 5 });
      h.provider.movePlacementUid = '99';
      h.provider.failItem = (op) =>
        op.kind === 'set_flags' ? new ProviderError('network', 'blip') : null;
      await h.writeback(3000);
      const [repinned] = (await opsOf(h)).filter((op) => op.kind === 'set_flag');
      expect(repinned).toMatchObject({ fromLabelId: await h.labelId('archive'), pinUid: 99 });
      h.provider.failItem = null;
      await drain(h, 10_000);
      const sent = h.provider.applyCalls.at(-1)!.find((op) => op.kind === 'set_flags')!;
      expect(sent.targets[0]!.placement).toMatchObject({ folderProviderId: 'archive', uid: '99' });
      expect(h.provider.messages.get(a.providerMessageId)!.starred).toBe(true);
      await expectInvariant(h);
    });
  });
}
