// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import type { MailAdapter, ProviderChange, WriteOp } from '../adapter.ts';
import type { TestMessageInput } from '../mime.ts';
import { GraphFake } from './fake.ts';
import { graphHarness } from './testing.ts';

/** A write op without its id (distributes over the union). */
type OpInput = WriteOp extends infer T ? (T extends WriteOp ? Omit<T, 'id'> : never) : never;

function message(n: number): TestMessageInput {
  return {
    from: { name: 'Alice', email: 'alice@example.test' },
    to: [{ email: 'user@cophrase.test' }],
    subject: `Message ${n}`,
    date: new Date(Date.UTC(2026, 0, 1) + n * 60_000),
    text: `Body ${n}`,
  };
}

let n = 0;
const op = (value: OpInput): WriteOp => ({ ...value, id: `op-${(n += 1)}` });

async function setup(count: number, fake = new GraphFake()) {
  const harness = graphHarness(fake);
  const ids: string[] = [];
  for (let i = 1; i <= count; i += 1) ids.push(await fake.addMessage(message(i)));
  const targets = (list: string[]) => list.map((providerMessageId) => ({ providerMessageId }));
  const track = () => {
    const from = fake.requests.length;
    return () => fake.requests.slice(from);
  };
  return { ...harness, ids, targets, track };
}

async function round(adapter: MailAdapter, cursor: string, folder: string) {
  const changes: ProviderChange[] = [];
  let current = cursor;
  for (;;) {
    const result = await adapter.sync(current, folder);
    if (result.status !== 'ok') throw new Error('expired');
    changes.push(...result.changes);
    current = result.cursor;
    if (!result.hasMore) return { changes, cursor: current };
  }
}

describe('graph writes', () => {
  it('derives capabilities.write from the grant scope', () => {
    const write = (scopes: string | null) =>
      graphHarness(new GraphFake(), { scopes }).adapter.capabilities.write;
    expect(write('Mail.ReadWrite User.Read offline_access')).toBe(true);
    expect(write('https://graph.microsoft.com/Mail.ReadWrite')).toBe(true);
    expect(write('Mail.Read User.Read offline_access')).toBe(false);
    expect(write(null)).toBe(false);
  });

  it('patches flags for several messages in one JSON batch, with state', async () => {
    const { fake, adapter, ids, targets, track } = await setup(3);
    const sent = track();
    const [result] = await adapter.applyChanges([
      op({ kind: 'set_flags', targets: targets(ids), unread: false, starred: true }),
    ]);
    expect(sent().filter((r) => !r.batched)).toHaveLength(1);
    const patches = sent().filter((r) => r.batched);
    expect(patches.map((r) => r.method)).toEqual(['PATCH', 'PATCH', 'PATCH']);
    expect(patches[0]?.body).toEqual({ isRead: true, flag: { flagStatus: 'flagged' } });
    expect(patches.every((r) => r.prefer?.includes('IdType="ImmutableId"'))).toBe(true);
    for (const [i, item] of (result?.items ?? []).entries()) {
      expect(item).toMatchObject({
        status: 'ok',
        state: {
          providerMessageId: ids[i],
          flags: { unread: false, starred: true },
          placements: [{ folderProviderId: fake.wellKnownId('inbox') }],
          placementsComplete: false,
        },
      });
    }
  });

  it('moves with immutable IDs; without the header the fake gives a new ID', async () => {
    const { fake, adapter, ids, targets, track } = await setup(2);
    const [kept, rekeyed] = ids as [string, string];
    const archive = fake.wellKnownId('archive');
    const sent = track();
    const [result] = await adapter.applyChanges([
      op({
        kind: 'move',
        targets: targets([kept]),
        fromFolderProviderId: fake.wellKnownId('inbox'),
        toFolderProviderId: archive,
      }),
    ]);
    expect(sent().find((r) => r.url.endsWith('/move'))?.prefer).toContain('IdType="ImmutableId"');
    expect(result?.items[0]).toMatchObject({
      status: 'ok',
      state: { providerMessageId: kept, placements: [{ folderProviderId: archive }] },
    });
    expect(fake.snapshot(kept)?.folderId).toBe(archive);

    // The same move without `Prefer: IdType="ImmutableId"` loses the ID.
    const response = await fake.fetch(
      `${fake.baseUrl}/me/messages/${encodeURIComponent(rekeyed)}/move`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${fake.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ destinationId: 'archive' }),
      },
    );
    expect(response.status).toBe(201);
    const moved = (await response.json()) as { id: string; parentFolderId: string };
    expect(moved.id).not.toBe(rekeyed);
    expect(moved.parentFolderId).toBe(archive);
    expect(fake.snapshot(rekeyed)).toBeNull();
  });

  it('accepts well-known names as move targets (archive, deleteditems, junkemail)', async () => {
    const { fake, adapter, ids, targets } = await setup(3);
    const inbox = fake.wellKnownId('inbox');
    const names = ['archive', 'deleteditems', 'junkemail'];
    await adapter.applyChanges(
      names.map((name, i) =>
        op({
          kind: 'move',
          targets: targets([ids[i]!]),
          fromFolderProviderId: inbox,
          toFolderProviderId: name,
        }),
      ),
    );
    expect(ids.map((id) => fake.snapshot(id)?.folderId)).toEqual(
      names.map((name) => fake.wellKnownId(name)),
    );
  });

  it('tells a gone message from a missing destination folder', async () => {
    const { fake, adapter, ids, targets } = await setup(2);
    const [alive, deleted] = ids as [string, string];
    fake.hardDelete(deleted);
    const inbox = fake.wellKnownId('inbox');
    const [toMissing, ofDeleted, flagsOfDeleted] = await adapter.applyChanges([
      op({
        kind: 'move',
        targets: targets([alive]),
        fromFolderProviderId: inbox,
        toFolderProviderId: 'AAMk-no-such-folder',
      }),
      op({
        kind: 'move',
        targets: targets([deleted]),
        fromFolderProviderId: inbox,
        toFolderProviderId: 'archive',
      }),
      op({ kind: 'set_flags', targets: targets([deleted]), starred: true }),
    ]);
    expect(toMissing?.items[0]).toMatchObject({
      status: 'error',
      error: { code: 'missing_target' },
    });
    expect(ofDeleted?.items[0]?.status).toBe('gone');
    expect(flagsOfDeleted?.items[0]?.status).toBe('gone');
    expect(fake.snapshot(alive)?.folderId).toBe(inbox);
  });

  it('batches by 20 and keeps one request per message per batch, in order', async () => {
    const { fake, adapter, ids, targets, track } = await setup(25);
    const sent = track();
    const [first] = ids as [string];
    await adapter.applyChanges([
      op({ kind: 'set_flags', targets: targets(ids), unread: false }),
      op({ kind: 'set_flags', targets: targets([first]), starred: true }),
      op({
        kind: 'move',
        targets: targets([first]),
        fromFolderProviderId: fake.wellKnownId('inbox'),
        toFolderProviderId: 'archive',
      }),
    ]);
    const batches = sent().filter((r) => !r.batched);
    // [20 PATCH] [5 PATCH + the star of `first`] [the move of `first`, already in batch 2].
    expect(batches).toHaveLength(3);
    const firstRequests = sent().filter(
      (r) => r.batched && r.url.includes(encodeURIComponent(first)),
    );
    expect(firstRequests.map((r) => r.method)).toEqual(['PATCH', 'PATCH', 'POST']);
    expect(fake.snapshot(first)).toMatchObject({
      isRead: true,
      flagStatus: 'flagged',
      folderId: fake.wellKnownId('archive'),
    });
  });

  it('retries a throttled sub-request with its Retry-After', async () => {
    const { fake, adapter, ids, targets, sleeps } = await setup(2);
    fake.throttle(1, 4, 'batchItem');
    const [result] = await adapter.applyChanges([
      op({ kind: 'set_flags', targets: targets(ids), starred: true }),
    ]);
    expect(result?.items.map((item) => item.status)).toEqual(['ok', 'ok']);
    expect(sleeps).toEqual([4000]);
  });

  it('reports exhausted throttling per message instead of throwing', async () => {
    const { fake, adapter, ids, targets, sleeps } = await setup(2);
    // Every sub-request is throttled through all five attempts.
    fake.throttle(10, 1, 'batchItem');
    const [result] = await adapter.applyChanges([
      op({ kind: 'set_flags', targets: targets(ids), starred: true }),
    ]);
    expect(sleeps).toEqual([1000, 1000, 1000, 1000]);
    expect(result?.items).toMatchObject([
      { status: 'error', error: { code: 'rate_limited', retryAfterMs: 1000 } },
      { status: 'error', error: { code: 'rate_limited', retryAfterMs: 1000 } },
    ]);
    expect(fake.snapshot(ids[0]!)?.flagStatus).toBe('notFlagged');
  });

  it('answers not_supported for label and trash ops (labels are folders)', async () => {
    const { adapter, ids, targets, track } = await setup(1);
    const sent = track();
    const results = await adapter.applyChanges([
      op({ kind: 'add_labels', targets: targets(ids), labelProviderIds: ['x'] }),
      op({ kind: 'trash', targets: targets(ids) }),
    ]);
    expect(results.flatMap((r) => r.items)).toMatchObject([
      { status: 'error', error: { code: 'not_supported' } },
      { status: 'error', error: { code: 'not_supported' } },
    ]);
    expect(sent()).toHaveLength(0);
  });

  it('reads write state for settle and omits gone messages', async () => {
    const { fake, adapter, ids, targets } = await setup(2);
    const [a, b] = ids as [string, string];
    fake.setFlags(a, { unread: false, starred: true });
    fake.hardDelete(b);
    expect(await adapter.getWriteState(targets([a, b]))).toEqual([
      {
        providerMessageId: a,
        flags: { unread: false, starred: true },
        placements: [{ folderProviderId: fake.wellKnownId('inbox') }],
        placementsComplete: false,
      },
    ]);
  });

  it('a move shows as @removed in the source a round before the destination upsert', async () => {
    const fake = new GraphFake({ moveArrivalLag: 1 });
    const { adapter, ids, targets } = await setup(1, fake);
    const [id] = ids as [string];
    const inbox = fake.wellKnownId('inbox');
    const archive = fake.wellKnownId('archive');
    const inboxCursor = await adapter.getStartCursor(inbox);
    const archiveCursor = await adapter.getStartCursor(archive);
    await adapter.applyChanges([
      op({
        kind: 'move',
        targets: targets([id]),
        fromFolderProviderId: inbox,
        toFolderProviderId: archive,
      }),
    ]);
    const source = await round(adapter, inboxCursor, inbox);
    expect(source.changes).toEqual([
      { type: 'delete', providerMessageId: id, folderProviderId: inbox },
    ]);
    const firstRound = await round(adapter, archiveCursor, archive);
    expect(firstRound.changes).toEqual([]);
    const secondRound = await round(adapter, firstRound.cursor, archive);
    expect(secondRound.changes).toMatchObject([
      {
        type: 'upsert',
        message: { providerMessageId: id, placements: [{ folderProviderId: archive }] },
      },
    ]);
  });
});
