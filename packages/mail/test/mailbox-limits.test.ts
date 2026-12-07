// SPDX-License-Identifier: AGPL-3.0-only

// Workspace limits at mail's edges: the mailbox count at linking (also under concurrent links),
// the indexing window of a new mailbox, the pause of a member's newest extra mailboxes, and a
// workspace's sync paused by its limit source.
import {
  jobs,
  type DatabaseHandle,
  type Executor,
  type Transaction,
  type LocalIdentity,
} from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import type { WorkspaceLimits, WorkspaceLimitSource } from '@cophrase/server';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FULL_HISTORY_SINCE,
  lockMemberLinks,
  mailboxLimitReached,
  ownMailboxesInOrder,
  pausedByLimit,
  syncTargetFor,
} from '../src/limits.ts';
import { noCredentials } from '../src/credentials.ts';
import { createMailbox } from '../src/repository.ts';
import { createMailSync, SYNC_JOB } from '../src/sync/index.ts';
import { mailboxes } from '../src/schema.ts';
import {
  DRIVERS,
  GMAIL_CAPABILITIES,
  addMailbox,
  createMailDatabase,
  otherIdentity,
} from './helpers.ts';

function source(limits: Partial<WorkspaceLimits>): WorkspaceLimitSource {
  return {
    limits: () => Promise.resolve({ mailboxesPerUser: null, searchWindowDays: null, ...limits }),
  };
}

const DAY = 86_400_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The linking handlers' critical section: lock (unless `lock` is false), count, then insert. A
 * pause between the count and the insert widens the window two links could interleave in.
 */
async function link(
  handle: DatabaseHandle,
  identity: LocalIdentity,
  limits: WorkspaceLimitSource,
  lock = true,
): Promise<'linked' | 'refused'> {
  return handle.db.transaction(async (tx: Transaction) => {
    if (lock) await lockMemberLinks(tx, identity);
    if ((await mailboxLimitReached(limits, tx, identity)) !== null) return 'refused';
    await sleep(30);
    await createMailbox(tx, {
      organizationId: identity.organizationId,
      ownerUserId: identity.userId,
      provider: 'gmail',
      address: `${newId('usr')}@example.com`,
      capabilities: GMAIL_CAPABILITIES,
      authMethod: 'oauth',
    });
    return 'linked';
  });
}

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`mailbox limits in mail (${driver.name})`, () => {
    let handle: DatabaseHandle;

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
    });
    afterAll(async () => {
      await handle?.close();
    });

    it('refuses a link at the count and none without a source', async () => {
      const me = await otherIdentity(handle);
      const two = source({ mailboxesPerUser: 2 });
      expect(await mailboxLimitReached(two, handle.db, me)).toBeNull();
      await addMailbox(handle, me);
      await addMailbox(handle, me);
      expect(await mailboxLimitReached(two, handle.db, me)).toBe(2);
      expect(await mailboxLimitReached(undefined, handle.db, me)).toBeNull();
      expect(await mailboxLimitReached(source({}), handle.db, me)).toBeNull();
      // A mailbox being removed no longer counts.
      const [first] = await ownMailboxesInOrder(handle.db, me);
      await handle.db.update(mailboxes).set({ status: 'removing' }).where(eq(mailboxes.id, first!));
      expect(await mailboxLimitReached(two, handle.db, me)).toBeNull();
    });

    it('indexes a new mailbox back as far as the window allows', async () => {
      const me = await otherIdentity(handle);
      const now = Date.UTC(2026, 10, 11);
      expect(await syncTargetFor(undefined, handle.db, me.organizationId, now)).toBeUndefined();
      expect(
        await syncTargetFor(source({ searchWindowDays: 365 }), handle.db, me.organizationId, now),
      ).toEqual(new Date(now - 365 * 86_400_000));
      expect(await syncTargetFor(source({}), handle.db, me.organizationId, now)).toEqual(
        FULL_HISTORY_SINCE,
      );
    });

    it("pauses the member's newest mailboxes beyond the count, keeping the oldest", async () => {
      const me = await otherIdentity(handle);
      const ids: Id<'mbx'>[] = [];
      for (let i = 0; i < 3; i += 1) {
        ids.push((await addMailbox(handle, me)).id);
        await sleep(5);
      }
      const rows = await Promise.all(
        ids.map(async (id) => {
          const [row] = await handle.db.select().from(mailboxes).where(eq(mailboxes.id, id));
          return row!;
        }),
      );
      const paused = async (limits: WorkspaceLimitSource | undefined, db: Executor = handle.db) =>
        Promise.all(rows.map((row) => pausedByLimit(limits, db, row)));
      expect(await paused(source({ mailboxesPerUser: 2 }))).toEqual([false, false, true]);
      expect(await paused(source({ mailboxesPerUser: 1 }))).toEqual([false, true, true]);
      expect(await paused(source({ mailboxesPerUser: 10 }))).toEqual([false, false, false]);
      expect(await paused(undefined)).toEqual([false, false, false]);
    });

    it('makes no provider call while the limit source pauses the workspace, and looks again later', async () => {
      const me = await otherIdentity(handle);
      const ref = await addMailbox(handle, me);
      const at = Date.now() + DAY;
      const asked: Array<{ organizationId: string; now: number }> = [];
      const pausing: WorkspaceLimitSource = {
        ...source({}),
        pausesSync: (_db, organizationId, now) => {
          asked.push({ organizationId, now });
          return Promise.resolve(true);
        },
      };
      const sync = createMailSync({
        credentials: noCredentials,
        limits: pausing,
        createAdapter: () => {
          throw new Error('a paused mailbox makes no provider calls');
        },
      });
      try {
        const [running] = await handle.db
          .insert(jobs)
          .values({
            kind: SYNC_JOB,
            organizationId: me.organizationId,
            payload: { mailboxId: ref.id },
            status: 'running',
          })
          .returning();
        await sync.jobs[SYNC_JOB]!.handle({
          db: handle.db,
          job: running!,
          signal: new AbortController().signal,
          log: { info: () => {}, warn: () => {}, error: () => {} },
          notifyChanges: () => {},
          modules: [],
          runCommand: () => Promise.reject(new Error('no command runner')),
          deriveCommandId: () => Promise.reject(new Error('no command ids')),
          publish: () => {},
          now: () => at,
        });
        // The source was asked for this workspace at the job's time.
        expect(asked).toContainEqual({ organizationId: me.organizationId, now: at });
        // The sync job looks again later.
        const queued = await handle.db
          .select()
          .from(jobs)
          .where(and(eq(jobs.kind, SYNC_JOB), eq(jobs.status, 'queued')));
        const next = queued.find(
          (job) => (job.payload as { mailboxId?: string }).mailboxId === ref.id,
        );
        expect(next?.runAt.getTime()).toBeGreaterThanOrEqual(Date.now() + 60_000);
      } finally {
        await sync.close();
      }
    });

    it.skipIf(driver.name !== 'postgres')(
      'ends concurrent links at exactly the limit',
      async () => {
        const me = await otherIdentity(handle);
        const limits = source({ mailboxesPerUser: 3 });
        const outcomes = await Promise.all(
          Array.from({ length: 8 }, () => link(handle, me, limits)),
        );
        expect(outcomes.filter((outcome) => outcome === 'linked')).toHaveLength(3);
        expect(await ownMailboxesInOrder(handle.db, me)).toHaveLength(3);
        // Another member of the same workspace has their own count.
        const colleague = { ...(await otherIdentity(handle)), organizationId: me.organizationId };
        expect(await link(handle, colleague, limits)).toBe('linked');
      },
    );

    it.skipIf(driver.name !== 'postgres')(
      'overshoots without the lock (the test can see the race)',
      async () => {
        const me = await otherIdentity(handle);
        const limits = source({ mailboxesPerUser: 3 });
        await Promise.all(Array.from({ length: 8 }, () => link(handle, me, limits, false)));
        expect((await ownMailboxesInOrder(handle.db, me)).length).toBeGreaterThan(3);
      },
    );
  });
}
