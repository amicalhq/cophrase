// SPDX-License-Identifier: AGPL-3.0-only

// IMAP move bounds through the write-back job: `prepareWrites` runs once per move before its
// first attempt, the bound is persisted with the op before anything is sent, and every retry
// sends the same bound. Against the scripted provider; the real IMAP crash case is in
// writeback-imap.test.ts (Greenmail).
import { MAIL_COMMANDS } from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { ProviderError } from '@cophrase/mail-providers';
import { eq } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { writebackOps } from '../src/schema.ts';
import { DRIVERS, createMailDatabase } from './helpers.ts';
import { harness, opsOf, type Harness } from './writeback-helpers.ts';

const BOUND = { uidValidity: '7', uidNext: '42' };

for (const driver of DRIVERS) {
  describe.runIf(driver.enabled)(`write-back move bounds (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
    });
    beforeEach(async () => {
      h = await harness(handle, 'folders');
      h.provider.prepareBound = BOUND;
    });
    afterEach(async () => {
      await h.close();
    });

    const moveOps = () => h.provider.applyCalls.flat().filter((op) => op.kind === 'move');

    it('persists the bound before the first attempt and sends it', async () => {
      const a = await h.seed({ folders: [{ folderProviderId: 'inbox', uid: '5' }] });
      await h.command(MAIL_COMMANDS.archive, { threadIds: [a.threadId], archived: true });
      let persisted: unknown = null;
      h.provider.beforeApply = async () => {
        persisted = (await opsOf(h)).find((op) => op.kind === 'move');
      };
      await h.writeback(3000);
      expect(h.provider.prepareCalls).toHaveLength(1);
      expect(persisted).toMatchObject({ boundUidvalidity: '7', boundUidnext: 42 });
      expect(moveOps()).toMatchObject([{ destinationBound: BOUND }]);
      expect(h.provider.state(a.providerMessageId)?.placements).toEqual([
        { folderProviderId: 'archive' },
      ]);
    });

    it('sends the persisted bound on every retry without preparing again', async () => {
      const a = await h.seed({ folders: [{ folderProviderId: 'inbox', uid: '5' }] });
      await h.command(MAIL_COMMANDS.archive, { threadIds: [a.threadId], archived: true });
      h.provider.throwNext.push(new ProviderError('network', 'dropped after COPY'));
      await h.writeback(3000);
      expect(await opsOf(h)).toMatchObject([
        { kind: 'move', state: 'queued', boundUidvalidity: '7', boundUidnext: 42 },
      ]);
      // The server's UIDNEXT has moved on meanwhile: the retry must still carry the first bound.
      h.provider.prepareBound = { uidValidity: '7', uidNext: '99' };
      await h.writeback(10_000);
      expect(h.provider.prepareCalls).toHaveLength(1);
      expect(moveOps()).toMatchObject([{ destinationBound: BOUND }, { destinationBound: BOUND }]);
      expect((await opsOf(h)).filter((op) => op.kind === 'move')).toEqual([]);
    });

    it('a stale in-flight move re-claimed by a new lease keeps its bound', async () => {
      const a = await h.seed({ folders: [{ folderProviderId: 'inbox', uid: '5' }] });
      await h.command(MAIL_COMMANDS.archive, { threadIds: [a.threadId], archived: true });
      // The first run dies inside applyChanges (after the bound was persisted).
      h.provider.beforeApply = () => Promise.reject(new Error('process killed'));
      await expect(h.writeback(3000)).rejects.toThrow('process killed');
      expect(await opsOf(h)).toMatchObject([
        { kind: 'move', state: 'in_flight', boundUidnext: 42 },
      ]);
      h.provider.beforeApply = null;
      await h.writeback(0);
      expect(h.provider.prepareCalls).toHaveLength(1);
      expect(moveOps().at(-1)).toMatchObject({ destinationBound: BOUND });
    });

    it('sends nothing for an op another lease took while the bound was being prepared', async () => {
      const a = await h.seed({ folders: [{ folderProviderId: 'inbox', uid: '5' }] });
      await h.command(MAIL_COMMANDS.archive, { threadIds: [a.threadId], archived: true });
      const appliedAtPrepare: number[] = [];
      let takenOver = false;
      h.provider.onPrepare = async () => {
        appliedAtPrepare.push(h.provider.applyCalls.length);
        if (takenOver) return;
        takenOver = true;
        // Another lease takes the op over while the bound is being captured.
        await handle.db
          .update(writebackOps)
          .set({ leaseToken: 'someone-else' })
          .where(eq(writebackOps.kind, 'move'));
      };
      await h.writeback(3000);
      // Round one persisted nothing and sent nothing; the op (stale in flight under the other
      // token) was then claimed again, prepared again, and sent once with its bound.
      expect(appliedAtPrepare).toEqual([0, 0]);
      expect(moveOps()).toHaveLength(1);
      expect(moveOps()[0]).toMatchObject({ destinationBound: BOUND });
    });

    it('adapters without prepareWrites send moves without a bound', async () => {
      h.provider.prepareBound = null; // before the first run builds the adapter
      const a = await h.seed({ folders: [{ folderProviderId: 'inbox', uid: '5' }] });
      await h.command(MAIL_COMMANDS.archive, { threadIds: [a.threadId], archived: true });
      await h.writeback(3000);
      expect(moveOps()).toHaveLength(1);
      expect(moveOps()[0]).not.toHaveProperty('destinationBound');
      expect(h.provider.prepareCalls).toEqual([]);
    });
  });
}
