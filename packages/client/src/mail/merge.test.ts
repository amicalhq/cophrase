// SPDX-License-Identifier: AGPL-3.0-only

import {
  threadSortKey,
  type Label,
  type SearchResponse,
  type ServerEvent,
  type ThreadSummary,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import { describe, expect, it, vi } from 'vitest';
import { createApiClient } from '../api.ts';
import { ApiClientError } from '../errors.ts';
import { FakeServer } from '../testing/fake-server.ts';
import type { ThreadListSource } from './api.ts';
import { foldLabelName, labelSourceIn, mergeLabels, resolveLabelName } from './label-merge.ts';
import {
  buildLegs,
  createMergedSearch,
  createMergedThreadLists,
  decodeSortKey,
  LegStuckError,
  mergeByDate,
  readMergedList,
  reciprocalRankFusion,
  SearchCursorError,
  type MergeLeg,
  type MergeLegApi,
  type MergedSearch,
  type MergedSearchParams,
  type SearchLeg,
} from './merge.ts';
import { createThreadWindows } from './thread-windows.ts';
import { compareThreads } from './views.ts';

const T0 = Date.parse('2026-11-01T00:00:00.000Z');

function thread(mailboxId: Id<'mbx'>, ms: number, unread = 0): ThreadSummary {
  return {
    id: newId('thr'),
    mailboxId,
    sortAt: new Date(ms).toISOString(),
    lastMessageAt: new Date(ms).toISOString(),
    unreadCount: unread,
  } as ThreadSummary;
}

/** A deterministic pseudo-random sequence, so failures reproduce. */
function random(seed: number) {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) % 2 ** 31;
    return s / 2 ** 31;
  };
}

/**
 * One workspace's mail server over an array: lists by sort key (the boundary row is included
 * again), ranks, index anchors and search.
 */
class FakeWorkspace {
  readonly organizationId = newId('org');
  readonly mailboxes: Id<'mbx'>[];
  threads: ThreadSummary[] = [];
  /** Search results in the server's relevance order. */
  ranked: ThreadSummary[] = [];
  calls: string[] = [];
  /** Every request fails with this (a suspended workspace, a network error). */
  fail: Error | undefined;
  /**
   * `after` repeats the whole tie group at the cursor's millisecond (from its first row), as a
   * server that includes boundary ties would: such a leg cannot page past a group larger than
   * one page.
   */
  restartTies = false;

  constructor(mailboxCount: number) {
    this.mailboxes = Array.from({ length: mailboxCount }, () => newId('mbx'));
  }

  /** Records a call; answers on a later microtask, as a server would. */
  async #served(call: string) {
    this.calls.push(call);
    await Promise.resolve();
    if (this.fail) throw this.fail;
  }

  add(rows: ThreadSummary[]) {
    this.threads = [...this.threads, ...rows].sort(compareThreads);
  }

  #rows(source: Pick<ThreadListSource, 'mailboxIds'>) {
    const ids = source.mailboxIds;
    return ids ? this.threads.filter((t) => ids.includes(t.mailboxId)) : this.threads;
  }

  #page(rows: ThreadSummary[], after: string | undefined, limit: number) {
    let start = 0;
    if (after !== undefined) {
      const key = decodeSortKey(after)!;
      // The boundary row itself comes again.
      const at = { sortAt: new Date(key.ms).toISOString(), id: key.id };
      start = this.restartTies
        ? rows.findIndex((t) => Date.parse(t.sortAt) <= key.ms)
        : rows.findIndex((t) => compareThreads(t, at) >= 0);
      if (start < 0) start = rows.length;
    }
    const threads = rows.slice(start, start + limit);
    const more = start + limit < rows.length;
    return { threads, next: more && threads.length ? threadSortKey(threads.at(-1)!) : null };
  }

  readonly mail: MergeLegApi = {
    threads: {
      list: async ({ after, limit, ...source }) => {
        await this.#served('list');
        return this.#page(this.#rows(source), after, limit ?? 50);
      },
      count: async (source) => {
        await this.#served('count');
        const rows = this.#rows(source);
        return { total: rows.length, unread: rows.filter((t) => t.unreadCount > 0).length };
      },
      rank: async (source, sortKey) => {
        await this.#served('rank');
        const key = decodeSortKey(sortKey)!;
        return this.#rows(source).filter(
          (t) => compareThreads(t, { sortAt: new Date(key.ms).toISOString(), id: key.id }) < 0,
        ).length;
      },
      position: async (source, threadId) => {
        await this.#served('position');
        const index = this.#rows(source).findIndex((t) => t.id === threadId);
        return index < 0 ? null : index;
      },
      anchor: async (source, index) => {
        await this.#served('anchor');
        const rows = this.#rows(source);
        return index > rows.length ? null : threadSortKey(rows[index - 1]!);
      },
      get: async (threadId) => {
        await this.#served('get');
        const found = this.threads.find((t) => t.id === threadId);
        if (!found)
          throw new ApiClientError({ status: 404, code: 'not_found', message: 'No such thread' });
        return { thread: found, messages: [] };
      },
    },
    search: async ({ mailboxIds, after, limit }) => {
      await this.#served('search');
      const rows = this.ranked.filter((t) => !mailboxIds || mailboxIds.includes(t.mailboxId));
      const start = after ? Number(after) : 0;
      const size = limit ?? 50;
      const threads = rows.slice(start, start + size);
      return {
        threads,
        next: start + size < rows.length ? String(start + size) : null,
        coverage: 'complete' as const,
        providerFallback: false,
      };
    },
  };
}

/** Workspaces with threads, some at the same millisecond across and within workspaces. */
function fixture(sizes: readonly number[], seed = 7) {
  const next = random(seed);
  const workspaces = sizes.map((size) => {
    const ws = new FakeWorkspace(2);
    ws.add(
      Array.from({ length: size }, (_, i) =>
        thread(
          ws.mailboxes[i % 2]!,
          // Coarse times make ties common.
          T0 - Math.floor(next() * size * 2) * 60_000,
          next() < 0.3 ? 1 : 0,
        ),
      ),
    );
    return ws;
  });
  const legs = (only?: (ws: FakeWorkspace) => readonly Id<'mbx'>[]): MergeLeg[] =>
    buildLegs(
      workspaces.map((ws) => ({
        organizationId: ws.organizationId,
        mail: ws.mail,
        source: { view: 'all' },
        mailboxIds: only ? only(ws) : ws.mailboxes,
      })),
    );
  const reference = (only?: (ws: FakeWorkspace) => readonly Id<'mbx'>[]) =>
    workspaces
      .flatMap((ws) => {
        const ids = only ? only(ws) : ws.mailboxes;
        return ws.threads.filter((t) => ids.includes(t.mailboxId));
      })
      .sort(compareThreads);
  return { workspaces, legs, reference };
}

const source: ThreadListSource = { view: 'all' };

describe('merged thread lists', () => {
  it('merges legs by sort key across pages, with no gaps or repeats', async () => {
    const { legs, reference } = fixture([120, 75, 33]);
    const lists = createMergedThreadLists({ legs: () => legs() });
    for (const pageSize of [1, 7, 50, 200]) {
      const ids = (await readMergedList(lists, source, pageSize)).map((t) => t.id);
      expect(ids).toEqual(reference().map((t) => t.id));
    }
  });

  it('carries one cursor every leg continues from', async () => {
    const { legs, reference } = fixture([40, 40]);
    const lists = createMergedThreadLists({ legs: () => legs() });
    const first = await lists.threads.list({ ...source, limit: 25 });
    expect(first.next).toBe(threadSortKey(first.threads.at(-1)!));
    // A page can start after any row the client holds.
    const ref = reference();
    const after = await lists.threads.list({ ...source, after: threadSortKey(ref[59]!), limit: 5 });
    expect(after.threads.map((t) => t.id)).toEqual(ref.slice(60, 65).map((t) => t.id));
  });

  it('sums counts and skips workspaces without included mailboxes', async () => {
    const { workspaces, legs, reference } = fixture([30, 20, 10]);
    const onlyFirstTwo = (ws: FakeWorkspace) => (ws === workspaces[2] ? [] : ws.mailboxes);
    const lists = createMergedThreadLists({ legs: () => legs(onlyFirstTwo) });
    const count = await lists.threads.count(source);
    const expected = reference(onlyFirstTwo);
    expect(count.total).toBe(expected.length);
    expect(count.unread).toBe(expected.filter((t) => t.unreadCount > 0).length);
    expect(workspaces[2]!.calls).toEqual([]);
    expect((await readMergedList(lists, source, 9)).map((t) => t.id)).toEqual(
      expected.map((t) => t.id),
    );
  });

  it('finds a merged position as the sum of leg ranks', async () => {
    const { workspaces, legs, reference } = fixture([90, 60]);
    const onlyFirstMailbox = (ws: FakeWorkspace) => [ws.mailboxes[0]!];
    const lists = createMergedThreadLists({ legs: () => legs(onlyFirstMailbox) });
    const ref = reference(onlyFirstMailbox);
    for (const index of [0, 1, 17, 44, ref.length - 1]) {
      expect(await lists.threads.position(source, ref[index]!.id)).toBe(index);
      expect(await lists.threads.rank(source, threadSortKey(ref[index]!))).toBe(index);
    }
    // A thread of a mailbox the list leaves out is not in it.
    const outside = workspaces[1]!.threads.find((t) => t.mailboxId === workspaces[1]!.mailboxes[1]);
    expect(await lists.threads.position(source, outside!.id)).toBeNull();
    expect(await lists.threads.position(source, newId('thr'))).toBeNull();
  });

  it('anchors a window at any merged index', async () => {
    const { legs, reference } = fixture([260, 140, 30]);
    const lists = createMergedThreadLists({ legs: () => legs() });
    const ref = reference();
    for (const index of [1, 50, 199, 200, 201, 333, ref.length - 1]) {
      const cursor = await lists.threads.anchor(source, index);
      expect(cursor).toBe(threadSortKey(ref[index - 1]!));
      const page = await lists.threads.list({ ...source, after: cursor!, limit: 3 });
      expect(page.threads.map((t) => t.id)).toEqual(ref.slice(index, index + 3).map((t) => t.id));
    }
    const atEnd = await lists.threads.anchor(source, ref.length);
    expect((await lists.threads.list({ ...source, after: atEnd!, limit: 3 })).threads).toEqual([]);
    expect(await lists.threads.anchor(source, ref.length + 1)).toBeNull();
  });

  it('goes straight to the only leg when it names no mailboxes or query', async () => {
    const { workspaces } = fixture([30, 30]);
    const ws = workspaces[0]!;
    const lists = createMergedThreadLists({
      legs: () => [{ key: 'a', organizationId: ws.organizationId, mail: ws.mail, source }],
    });
    await lists.threads.list({ ...source, limit: 10 });
    await lists.threads.position(source, ws.threads[3]!.id);
    await lists.threads.anchor(source, 5);
    expect(ws.calls).toEqual(['list', 'position', 'anchor']);
    expect(workspaces[1]!.calls).toEqual([]);
  });

  it('finds position and anchor of one leg with mailboxIds or a query through the merge', async () => {
    const { workspaces, legs, reference } = fixture([120, 30]);
    const onlyFirst = (ws: FakeWorkspace) => (ws === workspaces[0] ? [ws.mailboxes[0]!] : []);
    const lists = createMergedThreadLists({ legs: () => legs(onlyFirst) });
    const ref = reference(onlyFirst);
    expect(ref.length).toBeGreaterThan(40);
    expect(await lists.threads.position(source, ref[37]!.id)).toBe(37);
    expect(await lists.threads.anchor(source, 41)).toBe(threadSortKey(ref[40]!));
    // The index routes, which may ignore the leg's mailboxes, were never asked.
    expect(workspaces[0]!.calls).not.toContain('position');
    expect(workspaces[0]!.calls).not.toContain('anchor');
    // A thread of the other mailbox is not in the list.
    const other = workspaces[0]!.threads.find((t) => t.mailboxId === workspaces[0]!.mailboxes[1]);
    expect(await lists.threads.position(source, other!.id)).toBeNull();

    const query = { raw: 'is:unread', clauses: [] };
    const ws = workspaces[1]!;
    const withQuery = createMergedThreadLists({
      legs: () => [
        {
          key: 'q',
          organizationId: ws.organizationId,
          mail: ws.mail,
          source: { view: 'all', query },
        },
      ],
    });
    ws.calls = [];
    expect(await withQuery.threads.anchor(source, 3)).toBe(threadSortKey(ws.threads[2]!));
    expect(await withQuery.threads.position(source, ws.threads[5]!.id)).toBe(5);
    expect(ws.calls).not.toContain('anchor');
    expect(ws.calls).not.toContain('position');
  });

  it('pages through tie groups larger than a page', async () => {
    const big = new FakeWorkspace(1);
    big.add(Array.from({ length: 450 }, () => thread(big.mailboxes[0]!, T0)));
    big.add(Array.from({ length: 20 }, (_, i) => thread(big.mailboxes[0]!, T0 - (i + 1) * 1000)));
    const small = new FakeWorkspace(1);
    small.add(Array.from({ length: 30 }, (_, i) => thread(small.mailboxes[0]!, T0 - i * 500)));
    const all = [big, small];
    const legs = () =>
      buildLegs(
        all.map((ws) => ({
          organizationId: ws.organizationId,
          mail: ws.mail,
          source: { view: 'all' },
          mailboxIds: ws.mailboxes,
        })),
      );
    const ref = all.flatMap((ws) => ws.threads).sort(compareThreads);
    const lists = createMergedThreadLists({ legs, bufferLimit: 0 });
    for (const pageSize of [50, 199]) {
      const ids = (await readMergedList(lists, source, pageSize)).map((t) => t.id);
      expect(ids).toEqual(ref.map((t) => t.id));
    }
    // A thread deep in the tie group: found past 200 tied rows.
    expect(await lists.threads.position(source, ref[420]!.id)).toBe(420);
    expect(await lists.threads.anchor(source, 430)).toBe(threadSortKey(ref[429]!));

    // A leg that repeats the whole group cannot get past it: that is an error, not the end.
    big.restartTies = true;
    await expect(readMergedList(lists, source, 50)).rejects.toBeInstanceOf(LegStuckError);
  });

  it('drops a refused leg, reports it and asks it again only after the set changes', async () => {
    const { workspaces, legs, reference } = fixture([60, 40]);
    const [a, b] = workspaces as [FakeWorkspace, FakeWorkspace];
    let generation = 1;
    const failed = vi.fn();
    const lists = createMergedThreadLists({
      legs: () => legs(),
      generation: () => generation,
      onLegFailure: failed,
    });
    const first = await lists.threads.list({ ...source, limit: 20 });
    expect(first.threads.map((t) => t.id)).toEqual(
      reference()
        .slice(0, 20)
        .map((t) => t.id),
    );
    // The second workspace is suspended mid-scroll.
    b.fail = new ApiClientError({ status: 403, code: 'forbidden', message: 'Suspended' });
    const rest = await readMergedList(
      {
        threads: {
          ...lists.threads,
          list: (params) =>
            lists.threads.list({ ...params, after: params.after ?? first.next!, limit: 20 }),
        },
      },
      source,
    );
    const onlyA = a.threads.filter((t) => compareThreads(t, first.threads.at(-1)!) > 0);
    // One leg left: pages go to it as they are, and this fake repeats each boundary row.
    expect([...new Set(rest.map((t) => t.id))]).toEqual(onlyA.map((t) => t.id));
    expect(failed).toHaveBeenCalledTimes(1);
    expect(lists.failedLegs().map((f) => f.organizationId)).toEqual([b.organizationId]);
    const asked = b.calls.length;
    expect((await lists.threads.count(source)).total).toBe(a.threads.length);
    expect(b.calls.length).toBe(asked);

    // The set changed (the workspace was restored): it is asked again.
    b.fail = undefined;
    generation++;
    expect((await lists.threads.count(source)).total).toBe(100);
    expect(lists.failedLegs()).toEqual([]);

    // Any other error rejects.
    a.fail = new ApiClientError({ status: 0, code: 'network', message: 'Offline' });
    await expect(lists.threads.list({ ...source, limit: 5 })).rejects.toThrow('Offline');
  });

  it('serves later pages from rows read ahead until changes arrive', async () => {
    const { workspaces, legs, reference } = fixture([100, 100]);
    let onEvent: ((event: ServerEvent) => void) | undefined;
    const lists = createMergedThreadLists({
      legs: () => legs(),
      subscribe: (listener) => {
        onEvent = listener;
        return () => {};
      },
    });
    const first = await lists.threads.list({ ...source, limit: 50 });
    const asked = workspaces.map((ws) => ws.calls.length);
    // Each leg returned 50 rows and about half were used: the next page needs no request.
    const second = await lists.threads.list({ ...source, after: first.next!, limit: 10 });
    expect(second.threads.map((t) => t.id)).toEqual(
      reference()
        .slice(50, 60)
        .map((t) => t.id),
    );
    expect(workspaces.map((ws) => ws.calls.length)).toEqual(asked);
    onEvent!({ type: 'changes', seq: '9' });
    await lists.threads.list({ ...source, after: first.next!, limit: 10 });
    expect(workspaces.map((ws) => ws.calls.length)).toEqual(asked.map((n) => n + 1));
  });

  it('shares one walk between concurrent anchors and stops it once all cancel', async () => {
    const { workspaces, legs, reference } = fixture([400, 400]);
    const lists = createMergedThreadLists({ legs: () => legs(), bufferLimit: 0 });
    const ref = reference();
    const [x, y] = await Promise.all([
      lists.threads.anchor(source, 600),
      lists.threads.anchor(source, 600),
    ]);
    expect(x).toBe(threadSortKey(ref[599]!));
    expect(y).toBe(x);
    const walked = workspaces[0]!.calls.length;
    // A later anchor starts from the nearest one found.
    expect(await lists.threads.anchor(source, 650)).toBe(threadSortKey(ref[649]!));
    expect(workspaces[0]!.calls.length - walked).toBe(1);

    let cancel = false;
    const cancelled = lists.threads.anchor(source, 790, { cancelled: () => cancel });
    cancel = true;
    await expect(cancelled).rejects.toThrow('Cancelled');
  });

  it('splits a workspace with more mailboxes than one request names', () => {
    const many = Array.from({ length: 450 }, () => newId('mbx'));
    const legs = buildLegs([
      {
        organizationId: newId('org'),
        mail: new FakeWorkspace(0).mail,
        source: { view: 'inbox' },
        mailboxIds: many,
      },
    ]);
    expect(legs.map((l) => l.source.mailboxIds!.length)).toEqual([100, 100, 100, 100, 50]);
    expect(new Set(legs.map((l) => l.key)).size).toBe(5);
    expect(legs.flatMap((l) => l.source.mailboxIds!)).toEqual(many);
  });
});

describe('merged search', () => {
  function searchFixture(sizes: readonly number[]) {
    const { workspaces } = fixture(sizes, 11);
    const next = random(3);
    for (const ws of workspaces) {
      ws.ranked = [...ws.threads].sort(() => next() - 0.5);
    }
    const legs = (): SearchLeg[] =>
      workspaces.map((ws) => ({
        key: ws.organizationId,
        organizationId: ws.organizationId,
        mail: ws.mail,
        scope: { mailboxIds: ws.mailboxes },
      }));
    return { workspaces, search: createMergedSearch({ legs }) };
  }

  it('fuses first pages by reciprocal rank (k = 60)', () => {
    const a = [thread(newId('mbx'), T0), thread(newId('mbx'), T0 - 1000)];
    const b = [thread(newId('mbx'), T0 - 5000), a[1]!];
    const fused = reciprocalRankFusion([a, b]);
    // a[1] is in both lists (1/62 + 1/62) and beats either first place (1/61).
    expect(fused.map((t) => t.id)).toEqual([a[1]!.id, a[0]!.id, b[0]!.id]);
  });

  /** Every page of a merged search, read to the end. */
  async function readAll(search: MergedSearch, params: Omit<MergedSearchParams, 'after'>) {
    const pages: SearchResponse[] = [];
    let after: string | undefined;
    for (;;) {
      const page = await search.search({ ...params, ...(after ? { after } : {}) });
      pages.push(page);
      if (page.next === null) return pages;
      after = page.next;
    }
  }

  it('fuses first pages by relevance, `limit` rows at a time, then goes on by date', async () => {
    const { workspaces, search } = searchFixture([30, 30, 25]);
    // Each workspace searches newest first, as the server does.
    for (const ws of workspaces) ws.ranked = [...ws.threads];
    const pages = await readAll(search, { q: 'invoice', order: 'relevance', limit: 10 });
    for (const page of pages.slice(0, -1)) expect(page.threads).toHaveLength(10);
    const rows = pages.flatMap((p) => p.threads.map((t) => t.id));
    const fused = reciprocalRankFusion(workspaces.map((ws) => ws.ranked.slice(0, 10)));
    const later = mergeByDate(workspaces.map((ws) => ws.ranked.slice(10)));
    expect(rows).toEqual([...fused, ...later].map((t) => t.id));
    // Rank 1 of each workspace first (tied score, newer first).
    const firstRanks = workspaces.map((ws) => ws.ranked[0]!).sort(compareThreads);
    expect(rows.slice(0, 3)).toEqual(firstRanks.map((t) => t.id));
  });

  it('defaults to date order', async () => {
    const { workspaces, search } = searchFixture([20, 20]);
    for (const ws of workspaces) ws.ranked = [...ws.threads];
    const rows = (await readAll(search, { q: 'x', limit: 7 })).flatMap((p) => p.threads);
    expect(rows.map((t) => t.id)).toEqual(
      workspaces
        .flatMap((ws) => ws.threads)
        .sort(compareThreads)
        .map((t) => t.id),
    );
  });

  it('merges by date past the search page size', async () => {
    // Two workspaces interleaved in time: each leg's taken rows pass 100 within one page.
    const a = new FakeWorkspace(1);
    const b = new FakeWorkspace(1);
    for (let i = 0; i < 300; i++) {
      const ws = i % 2 === 0 ? a : b;
      ws.add([thread(ws.mailboxes[0]!, T0 - i * 1000)]);
    }
    for (const ws of [a, b]) ws.ranked = [...ws.threads];
    const search = createMergedSearch({
      legs: () =>
        [a, b].map((ws) => ({
          key: ws.organizationId,
          organizationId: ws.organizationId,
          mail: ws.mail,
          scope: {},
        })),
    });
    const pages = await readAll(search, { q: 'x', order: 'date', limit: 90 });
    for (const page of pages) expect(page.threads.length).toBeLessThanOrEqual(90);
    expect(pages.flatMap((p) => p.threads.map((t) => t.id))).toEqual(
      [...a.threads, ...b.threads].sort(compareThreads).map((t) => t.id),
    );
  });

  it('drops a refused leg and answers with partial coverage', async () => {
    const { workspaces } = fixture([20, 20], 5);
    for (const ws of workspaces) ws.ranked = [...ws.threads];
    workspaces[1]!.fail = new ApiClientError({ status: 403, code: 'forbidden', message: 'No' });
    const failed = vi.fn();
    const search = createMergedSearch({
      legs: () =>
        workspaces.map((ws) => ({
          key: ws.organizationId,
          organizationId: ws.organizationId,
          mail: ws.mail,
          scope: {},
        })),
      onLegFailure: failed,
    });
    const page = await search.search({ q: 'x', limit: 50 });
    expect(page.coverage).toBe('partial');
    expect(page.threads.map((t) => t.id)).toEqual(workspaces[0]!.threads.map((t) => t.id));
    expect(failed).toHaveBeenCalledTimes(1);
    expect(search.failedLegs()).toHaveLength(1);
    workspaces[0]!.fail = new ApiClientError({ status: 0, code: 'network', message: 'Offline' });
    await expect(search.search({ q: 'x' })).rejects.toThrow('Offline');
  });

  it('refuses a cursor that is not this search’s instead of starting again', async () => {
    const { workspaces, search } = searchFixture([30, 30]);
    for (const ws of workspaces) ws.ranked = [...ws.threads];
    const first = await search.search({ q: 'x', limit: 10 });
    // Another order, a leg's own cursor, or garbage.
    await expect(
      search.search({ q: 'x', order: 'relevance', after: first.next!, limit: 10 }),
    ).rejects.toBeInstanceOf(SearchCursorError);
    await expect(search.search({ q: 'x', after: '10', limit: 10 })).rejects.toBeInstanceOf(
      SearchCursorError,
    );

    // Down to one leg: a merged cursor continues that leg where it was.
    const ws = workspaces[0]!;
    const one = createMergedSearch({
      legs: () => [
        { key: ws.organizationId, organizationId: ws.organizationId, mail: ws.mail, scope: {} },
      ],
    });
    const taken = new Set(first.threads.map((t) => t.id));
    const rest = (await one.search({ q: 'x', after: first.next!, limit: 100 })).threads;
    expect(rest.map((t) => t.id)).toEqual(
      ws.threads.filter((t) => !taken.has(t.id)).map((t) => t.id),
    );
    // A merged cursor that knows none of the legs.
    const stranger = createMergedSearch({
      legs: () => [{ key: 'other', organizationId: newId('org'), mail: ws.mail, scope: {} }],
    });
    await expect(stranger.search({ q: 'x', after: first.next! })).rejects.toBeInstanceOf(
      SearchCursorError,
    );
  });

  it('merges by date when sorted by date', async () => {
    const { workspaces, search } = searchFixture([45, 12, 30]);
    for (const ws of workspaces) ws.ranked = [...ws.threads]; // Each workspace by date.
    const reference = workspaces.flatMap((ws) => ws.threads).sort(compareThreads);
    const seen: string[] = [];
    let after: string | undefined;
    for (;;) {
      const page = await search.search({
        q: 'invoice',
        order: 'date',
        limit: 8,
        ...(after ? { after } : {}),
      });
      expect(page.threads.length).toBeLessThanOrEqual(8);
      seen.push(...page.threads.map((t) => t.id));
      if (page.next === null) break;
      after = page.next;
    }
    expect(seen).toEqual(reference.map((t) => t.id));
  });

  it('searches the only workspace directly', async () => {
    const { workspaces } = searchFixture([20]);
    const ws = workspaces[0]!;
    const search = createMergedSearch({
      legs: () => [{ key: 'a', organizationId: ws.organizationId, mail: ws.mail, scope: {} }],
    });
    const page = await search.search({ q: 'x', limit: 5 });
    expect(page.threads).toEqual(ws.ranked.slice(0, 5));
    expect(page.next).toBe('5');
  });
});

describe('label merge', () => {
  const home = newId('org');
  const team = newId('org');
  const label = (
    organizationId: Id<'org'>,
    name: string,
    source: 'app' | 'provider',
    unreadCount = 0,
  ): Label & { organizationId: Id<'org'> } =>
    ({
      id: newId('lbl'),
      organizationId,
      ownerType: source === 'app' ? 'user' : 'mailbox',
      mailboxId: source === 'app' ? null : newId('mbx'),
      source,
      type: 'user',
      systemId: null,
      isFolder: false,
      name,
      parentId: null,
      color: null,
      unreadCount,
      totalCount: unreadCount,
    }) as Label & { organizationId: Id<'org'> };

  it('merges app labels by case-folded name and keeps provider labels per mailbox', () => {
    const homeTodo = label(home, 'To do', 'app', 2);
    const teamTodo = label(team, 'TO DO ', 'app', 3);
    const homeGmail = label(home, 'Receipts', 'provider');
    const teamGmail = label(team, 'Receipts', 'provider');
    const merged = mergeLabels([homeTodo, homeGmail, teamTodo, teamGmail]);
    expect(merged.map((m) => [m.name, m.source])).toEqual([
      ['To do', 'app'],
      ['Receipts', 'provider'],
      ['Receipts', 'provider'],
    ]);
    const todo = merged[0]!;
    expect(todo.unreadCount).toBe(5);
    expect(todo.mailboxId).toBeNull();
    expect([...todo.byWorkspace]).toEqual([
      [home, homeTodo.id],
      [team, teamTodo.id],
    ]);
    expect(merged[1]!.mailboxId).toBe(homeGmail.mailboxId);
    expect(foldLabelName('  To\u00a0  do')).toBe('to do');
  });

  it('folds names with Unicode case rules', () => {
    const merged = mergeLabels([
      label(home, 'Straße', 'app'),
      label(team, 'STRASSE', 'app'),
      label(home, 'Cafe\u0301', 'app'),
      label(team, 'café', 'app'),
      label(home, 'ΟΔΟΣ', 'app'),
      label(team, 'οδος', 'app'),
      // Full-width letters are other characters to the eye: not merged.
      label(team, 'Ｔｏ do', 'app'),
      label(home, 'To do', 'app'),
    ]);
    expect(merged.map((m) => m.labels.length)).toEqual([2, 2, 2, 1, 1]);
  });

  it('resolves two labels folding equal in one workspace to one, and says so', () => {
    const homeTodo = label(home, 'Todo', 'app');
    const later = label(team, 'TODO', 'app');
    const exact = label(team, 'Todo', 'app');
    const merged = mergeLabels([homeTodo, later, exact])[0]!;
    expect(merged.byWorkspace.get(team)).toBe(exact.id);
    expect(merged.duplicates).toEqual([team]);
    expect(resolveLabelName([later, exact], 'TODO').get(team)).toBe(later.id);
    // Neither spelled as asked: the oldest.
    expect(resolveLabelName([exact, later], 'todo').get(team)).toBe(
      exact.id < later.id ? exact.id : later.id,
    );
  });

  it('resolves a merged name to each workspace’s label id', () => {
    const homeTodo = label(home, 'To do', 'app');
    const teamTodo = label(team, 'to do', 'app');
    const labels = [homeTodo, teamTodo, label(team, 'To do', 'provider')];
    expect([...resolveLabelName(labels, 'TO DO')]).toEqual([
      [home, homeTodo.id],
      [team, teamTodo.id],
    ]);
    const merged = mergeLabels(labels)[0]!;
    expect(labelSourceIn(merged, team)).toEqual({ view: `label:${teamTodo.id}` });
    expect(labelSourceIn(merged, newId('org'))).toBeUndefined();
  });
});

describe('merged lists in thread windows', () => {
  it('serves windows anywhere in a merged list', async () => {
    const { legs, reference } = fixture([400, 250]);
    const server = new FakeServer();
    const windows = createThreadWindows({
      api: createApiClient(server.transport()),
      mail: createMergedThreadLists({ legs: () => legs() }),
      windowSize: 50,
      initialCursor: () => Promise.resolve(server.seq),
      viewContext: () => ({ labels: new Map(), unifiedMailboxIds: new Set() }),
      pollIntervalMs: 0,
    });
    try {
      const ref = reference();
      const list = windows.list(source);
      const lease = list.lease();
      lease.setRange(410, 430);
      await vi.waitFor(() => expect(list.rowAt(420)?.id).toBe(ref[420]!.id));
      expect(list.getSnapshot().total).toBe(ref.length);
      expect(await list.locate(ref[333]!.id)).toBe(333);
      lease.release();
    } finally {
      windows.dispose();
    }
  });
});
