// SPDX-License-Identifier: AGPL-3.0-only

import { newId, type Id } from '@cophrase/ids';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_CHANGES_LIMIT,
  InvalidCursorError,
  appendChanges,
  latestSeq,
  pruneChanges,
  readChanges,
  type NewChange,
} from '../src/changes.ts';
import { createDatabase, type DatabaseHandle } from '../src/database.ts';
import { changes } from '../src/schema/platform.ts';
import { createTestPostgres, type TestPostgres } from '../src/testing.ts';
import { DRIVERS, postgresEnabled } from './drivers.ts';

function change(scopeId: string, entityId: string, overrides: Partial<NewChange> = {}): NewChange {
  return {
    scopeType: 'user',
    scopeId,
    entity: 'demo_note',
    entityId,
    op: 'upsert',
    revision: 1,
    actor: 'user:test',
    data: { id: entityId },
    ...overrides,
  };
}

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`change log on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    beforeAll(async () => {
      handle = await driver.create();
    });
    afterAll(async () => {
      await handle?.close();
    });

    it('appends in a transaction and reads by scope after a cursor', async () => {
      const { db } = handle;
      const org = newId('org');
      const otherOrg = newId('org');
      const alice = newId('usr');
      const bob = newId('usr');
      const commandId = newId('cmd');
      const seqs = await db.transaction((tx) =>
        appendChanges(tx, org, [
          change(alice, 'dmn_1', { commandId }),
          change(bob, 'dmn_2'),
          change(alice, 'dmn_3', { op: 'delete', data: { ignored: true } }),
          change(org, 'org_setting', { scopeType: 'organization' }),
        ]),
      );
      expect(seqs).toHaveLength(4);
      await db.transaction((tx) => appendChanges(tx, otherOrg, [change(alice, 'dmn_x')]));

      const all = await readChanges(db, org, null, [{ type: 'user', id: alice }], 100);
      expect(all.status).toBe('ok');
      if (all.status !== 'ok') return;
      expect(all.changes.map((c) => c.entityId)).toEqual(['dmn_1', 'dmn_3']);
      expect(all.changes[0]).toMatchObject({
        commandId,
        data: { id: 'dmn_1' },
        revision: 1,
        scopeType: 'user',
      });
      expect(all.changes[1]).not.toHaveProperty('data');
      expect(all.cursor).toBe(all.changes[1]!.seq);
      expect(all.hasMore).toBe(false);

      const scoped = await readChanges(
        db,
        org,
        '0',
        [
          { type: 'user', id: bob },
          { type: 'organization', id: org },
        ],
        1,
      );
      expect(scoped).toMatchObject({ status: 'ok', hasMore: true });
      if (scoped.status !== 'ok') return;
      expect(scoped.changes.map((c) => c.entityId)).toEqual(['dmn_2']);
      const next = await readChanges(
        db,
        org,
        scoped.cursor,
        [
          { type: 'user', id: bob },
          { type: 'organization', id: org },
        ],
        1,
      );
      expect(next).toMatchObject({ status: 'ok', hasMore: false });
      if (next.status !== 'ok') return;
      expect(next.changes.map((c) => c.entityId)).toEqual(['org_setting']);

      const empty = await readChanges(db, org, next.cursor, [{ type: 'user', id: alice }], 10);
      expect(empty).toEqual({ status: 'ok', changes: [], cursor: next.cursor, hasMore: false });
      expect(await readChanges(db, org, null, [], 10)).toMatchObject({ status: 'ok', changes: [] });
      expect(await latestSeq(db, org)).toBe(seqs.at(-1));
    });

    it('filters by entity and pages through matches only', async () => {
      const { db } = handle;
      const org = newId('org');
      const alice = newId('usr');
      const scopes = [{ type: 'user' as const, id: alice }];
      await db.transaction((tx) =>
        appendChanges(tx, org, [
          change(alice, 'thr_1', { entity: 'thread' }),
          change(alice, 'lbl_1', { entity: 'label' }),
          change(alice, 'thr_2', { entity: 'thread' }),
          change(alice, 'mbx_1', { entity: 'mailbox' }),
          change(alice, 'thr_3', { entity: 'thread', op: 'delete' }),
        ]),
      );

      const threads = await readChanges(db, org, null, scopes, 2, { entities: ['thread'] });
      expect(threads).toMatchObject({ status: 'ok', hasMore: true });
      if (threads.status !== 'ok') return;
      expect(threads.changes.map((c) => c.entityId)).toEqual(['thr_1', 'thr_2']);
      const rest = await readChanges(db, org, threads.cursor, scopes, 2, { entities: ['thread'] });
      expect(rest).toMatchObject({ status: 'ok', hasMore: false });
      if (rest.status !== 'ok') return;
      expect(rest.changes.map((c) => c.entityId)).toEqual(['thr_3']);

      const several = await readChanges(db, org, null, scopes, 10, {
        entities: ['label', 'mailbox'],
      });
      if (several.status !== 'ok') throw new Error('expected ok');
      expect(several.changes.map((c) => c.entityId)).toEqual(['lbl_1', 'mbx_1']);

      // No match: the cursor still advances to the high-water mark.
      const top = await latestSeq(db, org);
      const none = await readChanges(db, org, '0', scopes, 10, { entities: ['unknown'] });
      expect(none).toEqual({ status: 'ok', changes: [], cursor: top, hasMore: false });
      expect(rest.cursor).toBe(top);
      // A later matching change is still found from the advanced cursor.
      await db.transaction((tx) =>
        appendChanges(tx, org, [change(alice, 'unk_1', { entity: 'unknown' })]),
      );
      const later = await readChanges(
        db,
        org,
        none.status === 'ok' ? none.cursor : '0',
        scopes,
        10,
        {
          entities: ['unknown'],
        },
      );
      if (later.status !== 'ok') throw new Error('expected ok');
      expect(later.changes.map((c) => c.entityId)).toEqual(['unk_1']);

      const unfiltered = await readChanges(db, org, null, scopes, 10, { entities: [] });
      if (unfiltered.status !== 'ok') throw new Error('expected ok');
      expect(unfiltered.changes).toHaveLength(6);
    });

    it('takes any well-formed scope type a module grants, and refuses a malformed one', async () => {
      const { db } = handle;
      const org = newId('org');
      await db.transaction((tx) =>
        appendChanges(tx, org, [change('board_1', 'dmn_b', { scopeType: 'board' })]),
      );
      const read = await readChanges(db, org, null, [{ type: 'board', id: 'board_1' }], 10);
      expect(read).toMatchObject({
        status: 'ok',
        changes: [{ entityId: 'dmn_b', scopeType: 'board' }],
      });
      await expect(
        db.transaction((tx) =>
          appendChanges(tx, org, [change('x', 'dmn_c', { scopeType: 'Not A Scope' })]),
        ),
      ).rejects.toThrow();
    });

    it('rolls back appended changes with the transaction', async () => {
      const { db } = handle;
      const org = newId('org');
      const user = newId('usr');
      await expect(
        db.transaction(async (tx) => {
          await appendChanges(tx, org, [change(user, 'dmn_1')]);
          throw new Error('abort');
        }),
      ).rejects.toThrow('abort');
      expect(await readChanges(db, org, null, [{ type: 'user', id: user }], 10)).toMatchObject({
        changes: [],
      });
    });

    it('prunes old changes and expires cursors below pruned_through_seq', async () => {
      const { db } = handle;
      const org = newId('org');
      const user = newId('usr');
      const scopes = [{ type: 'user' as const, id: user }];
      const old = await db.transaction((tx) =>
        appendChanges(tx, org, [change(user, 'dmn_1'), change(user, 'dmn_2')]),
      );
      await db
        .update(changes)
        .set({ createdAt: sql`now() - interval '40 days'` })
        .where(sql`${changes.organizationId} = ${org}`);
      const fresh = await db.transaction((tx) => appendChanges(tx, org, [change(user, 'dmn_3')]));

      const results = await pruneChanges(db, new Date(Date.now() - 30 * 24 * 3600 * 1000));
      expect(results.find((r) => r.organizationId === org)).toEqual({
        organizationId: org,
        prunedThroughSeq: old[1],
        deleted: 2,
      });

      expect(await readChanges(db, org, '0', scopes, 10)).toEqual({
        status: 'expired',
        prunedThroughSeq: old[1],
      });
      expect(await readChanges(db, org, old[0], scopes, 10)).toMatchObject({ status: 'expired' });
      const atPruned = await readChanges(db, org, old[1], scopes, 10);
      expect(atPruned).toMatchObject({ status: 'ok' });
      if (atPruned.status !== 'ok') return;
      expect(atPruned.changes.map((c) => c.seq)).toEqual(fresh);

      // Pruning again with an earlier cutoff never lowers pruned_through_seq.
      await pruneChanges(db, new Date(Date.now() - 100 * 24 * 3600 * 1000));
      expect(await readChanges(db, org, old[0], scopes, 10)).toEqual({
        status: 'expired',
        prunedThroughSeq: old[1],
      });
      expect(await latestSeq(db, org)).toBe(fresh[0]);
    });

    it('rejects malformed and out-of-range cursors with a typed error', async () => {
      const org = newId('org');
      for (const cursor of ['abc', '-1', '9223372036854775808', '1'.repeat(40), -1n]) {
        const error = await readChanges(handle.db, org, cursor, [], 10).catch((e: unknown) => e);
        expect(error, String(cursor)).toBeInstanceOf(InvalidCursorError);
        expect((error as InvalidCursorError).code).toBe('bad_request');
      }
      await expect(
        readChanges(handle.db, org, '9223372036854775807', [{ type: 'user', id: 'x' }], 10),
      ).resolves.toMatchObject({ status: 'ok', changes: [] });
    });

    it('uses the default page size for a non-finite limit', async () => {
      const { db } = handle;
      const org = newId('org');
      const user = newId('usr');
      await db.transaction((tx) =>
        appendChanges(
          tx,
          org,
          Array.from({ length: 3 }, (_, i) => change(user, `dmn_${i}`)),
        ),
      );
      for (const limit of [Number.NaN, Number.POSITIVE_INFINITY]) {
        const page = await readChanges(db, org, null, [{ type: 'user', id: user }], limit);
        expect(page).toMatchObject({ status: 'ok', hasMore: false });
        expect(page.status === 'ok' && page.changes.length).toBe(3);
      }
      expect(DEFAULT_CHANGES_LIMIT).toBe(500);
    });

    it('gives created_at that never decreases along seq', async () => {
      const { db } = handle;
      const org = newId('org');
      const user = newId('usr');
      for (let i = 0; i < 5; i += 1) {
        await db.transaction((tx) =>
          appendChanges(tx, org, [change(user, `a${i}`), change(user, `b${i}`)]),
        );
      }
      const page = await readChanges(db, org, null, [{ type: 'user', id: user }], 100);
      const times = page.status === 'ok' ? page.changes.map((c) => c.createdAt.getTime()) : [];
      expect(times).toHaveLength(10);
      expect([...times].sort((a, b) => a - b)).toEqual(times);
    });

    it('prunes in batches, one organization at a time', async () => {
      const { db } = handle;
      const org = newId('org');
      const user = newId('usr');
      await db.transaction((tx) =>
        appendChanges(
          tx,
          org,
          Array.from({ length: 12 }, (_, i) => change(user, `dmn_${i}`)),
        ),
      );
      await db
        .update(changes)
        .set({ createdAt: sql`now() - interval '40 days'` })
        .where(sql`${changes.organizationId} = ${org}`);
      const results = await pruneChanges(db, new Date(Date.now() - 30 * 24 * 3600 * 1000), {
        batchSize: 5,
      });
      expect(results.find((r) => r.organizationId === org)?.deleted).toBe(12);
      const left = await db
        .select()
        .from(changes)
        .where(sql`${changes.organizationId} = ${org}`);
      expect(left).toEqual([]);
    });
  });
}

describe.skipIf(!postgresEnabled)('change log ordering under concurrency on postgres', () => {
  let test: TestPostgres;
  const writers: DatabaseHandle[] = [];
  beforeAll(async () => {
    test = await createTestPostgres();
  });
  afterAll(async () => {
    await Promise.all(writers.map((writer) => writer.close()));
    await test?.close();
  });

  it('a reader following its cursor never misses a seq while 50 commands append concurrently', async () => {
    const org: Id<'org'> = newId('org');
    const user = newId('usr');
    const scopes = [{ type: 'user' as const, id: user }];
    const N = 50;
    // Separate pools, so every append runs on its own connection.
    for (let i = 0; i < 5; i += 1)
      writers.push(await createDatabase({ databaseUrl: test.databaseUrl, poolMax: 10 }));
    const reader = await createDatabase({ databaseUrl: test.databaseUrl, poolMax: 1 });
    writers.push(reader);

    let done = false;
    const seen: string[] = [];
    const poll = (async () => {
      let cursor = '0';
      for (;;) {
        const finished = done;
        const page = await readChanges(reader.db, org, cursor, scopes, 7);
        if (page.status !== 'ok') throw new Error('unexpected expiry');
        seen.push(...page.changes.map((c) => c.seq));
        cursor = page.cursor;
        if (finished && !page.hasMore) break;
      }
    })();

    const appended = await Promise.all(
      Array.from({ length: N }, (_, i) =>
        writers[i % 5]!.db.transaction(async (tx) => {
          // Work before the append widens the window for out-of-order commits.
          await tx.execute(sql`select pg_sleep(${(i % 7) / 1000})`);
          const seqs = await appendChanges(tx, org, [
            change(user, `dmn_${i}_a`),
            change(user, `dmn_${i}_b`),
          ]);
          // Varying work between taking seqs and committing: without the lock, later seqs
          // would commit first and a polling reader would skip the earlier ones.
          await tx.execute(sql`select pg_sleep(${(((N - i) % 10) * 4) / 1000})`);
          return seqs;
        }),
      ),
    );
    done = true;
    await poll;

    const expected = appended.flat().sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
    expect(expected).toHaveLength(2 * N);
    expect(seen).toEqual(expected);
  });
});
