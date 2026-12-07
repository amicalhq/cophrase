// SPDX-License-Identifier: AGPL-3.0-only

// Lock order of keyed-job ensures on Postgres: `ensureKeyedJobTx` (and the drafts job's own
// ensure) take the organization change-log lock before the job's advisory lock, so every path
// takes organization lock, then the job's lock. Here a draft save (a command: it ensures the
// drafts push job in `handle`, and the executor appends its changes afterwards) races sync
// storing an unlinked provider draft (it flushes the stored message's changes first, then
// ensures the same drafts job to reconcile it). Without the shared order the two deadlock (40P01).
import type { DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { onDraftMessage } from '../src/hooks.ts';
import { upsertMessages } from '../src/repository.ts';
import { DRIVERS, createMailDatabase, message } from './helpers.ts';
import { sendHarness, type SendHarness } from './send-helpers.ts';

const ROUNDS = 30;

for (const driver of DRIVERS.filter((entry) => entry.name === 'postgres')) {
  describe.skipIf(!driver.enabled)(`keyed-job lock order on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let h: SendHarness;
    beforeAll(async () => {
      handle = await createMailDatabase(driver);
      h = await sendHarness(handle, 'gmail');
      await h.syncNow();
    });
    afterAll(async () => {
      await h?.close();
      await handle?.close();
    });

    it('runs a draft save and sync reconciling a provider draft concurrently without a deadlock', async () => {
      const draftId = await h.draft();
      for (let round = 0; round < ROUNDS; round += 1) {
        const { revision } = await h.draftRow(draftId);
        const saveDraft = () =>
          h.app.inject({
            method: 'POST',
            url: '/v1/commands',
            payload: {
              id: newId('cmd'),
              type: 'mail.draft.save',
              payload: { id: draftId, patch: { subject: `Plans ${round}` } },
              expectedRevision: revision,
            },
          });
        const stored = message({
          draft: true,
          folders: ['DRAFT'],
          from: { email: h.address },
          to: [{ email: 'alice@example.test' }],
        });
        let save!: ReturnType<typeof saveDraft>;
        const sync = handle.db.transaction(async (tx) => {
          const result = await upsertMessages(tx, h.mailbox, [stored], { incremental: true });
          // The stored message's changes are flushed: the save starts now and reaches its
          // drafts job ensure while this transaction is between its flush and its own ensure.
          save = saveDraft();
          await tx.execute(sql`select pg_sleep(${round % 2 === 0 ? 0.05 : 0.005})`);
          await onDraftMessage(tx, {
            mailbox: h.mailbox,
            stored: [stored],
            messageIds: result.messageIds,
            removed: [],
          });
        });
        const synced = (await Promise.allSettled([sync]))[0];
        const [saved] = await Promise.allSettled([save]);
        expect(synced).toMatchObject({ status: 'fulfilled' });
        expect(saved.status).toBe('fulfilled');
        const response = (saved as PromiseFulfilledResult<Awaited<ReturnType<typeof saveDraft>>>)
          .value;
        expect(response.json(), response.body).toMatchObject({ status: 'applied' });
      }
    });
  });
}
