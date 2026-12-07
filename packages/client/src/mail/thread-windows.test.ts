// SPDX-License-Identifier: AGPL-3.0-only

import type { Transport } from '@cophrase/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiClient } from '../api.ts';
import { FakeServer } from '../testing/fake-server.ts';
import { createThreadWindows, type ThreadList, type ThreadWindows } from './thread-windows.ts';
import type { ViewContext } from './views.ts';

const open: ThreadWindows[] = [];

afterEach(() => {
  for (const windows of open.splice(0)) windows.dispose();
});

function setup(
  options: {
    threads?: number;
    transport?: (server: FakeServer) => Transport;
    /** Wraps the view context, e.g. to simulate labels that are not loaded yet. */
    context?: (full: () => ViewContext) => () => ViewContext | undefined;
  } = {},
) {
  const server = new FakeServer({ mail: { threads: options.threads ?? 600 } });
  const transport = options.transport?.(server) ?? server.transport();
  const api = createApiClient(transport);
  const mail = server.mail!;
  const context = (): ViewContext => ({
    labels: new Map(mail.labels.map((l) => [l.id, l])),
    unifiedMailboxIds: new Set(
      mail.preferences.filter((p) => p.includeInUnified).map((p) => p.mailboxId),
    ),
  });
  const windows = createThreadWindows({
    api,
    windowSize: 50,
    initialCursor: () => Promise.resolve(server.seq),
    viewContext: options.context ? options.context(context) : context,
    pollIntervalMs: 0,
    reconcileDelayMs: 20,
  });
  open.push(windows);
  return { server, mail, windows };
}

/** Ids at rows `[start, end)` of a list, as loaded. */
function loadedIds(list: ThreadList, start: number, end: number) {
  return Array.from({ length: end - start }, (_, i) => list.rowAt(start + i)?.id);
}

async function settled(list: ThreadList) {
  await vi.waitFor(() => {
    expect(list.getSnapshot().status).toBe('ready');
    expect(list.windows().every((w) => w.status === 'ready')).toBe(true);
  });
}

describe('thread windows', () => {
  it('loads the first window and the count', async () => {
    const { mail, windows } = setup();
    const list = windows.list({ view: 'inbox' });
    const lease = list.lease();
    lease.setRange(0, 30);
    await settled(list);

    const expected = mail.view('inbox');
    expect(list.getSnapshot().total).toBe(expected.length);
    expect(list.getSnapshot().unread).toBe(expected.filter((t) => t.unreadCount > 0).length);
    expect(loadedIds(list, 0, 50)).toEqual(expected.slice(0, 50).map((t) => t.id));
    expect(windows.collection.size).toBe(50);
    lease.release();
  });

  it('starts a deep window at an anchor cursor, not an offset, and holds only that window', async () => {
    const { mail, windows, server } = setup({ threads: 5000 });
    const list = windows.list({ view: 'all' });
    const lease = list.lease();
    lease.setRange(0, 10);
    await settled(list);
    const before = server.requests.length;

    lease.setRange(2010, 2040);
    await settled(list);
    const expected = mail.view('all');
    expect(loadedIds(list, 2000, 2050)).toEqual(expected.slice(2000, 2050).map((t) => t.id));
    expect(list.windows().map((w) => [w.start, w.length])).toEqual([[2000, 50]]);
    expect(windows.collection.size).toBe(50);
    expect(windows.stats().anchorLookups).toBe(1);
    // One anchor lookup and one window read; no request ever carries an offset.
    const paths = server.requests.slice(before).map((r) => r.path);
    expect(paths.filter((p) => p.startsWith('/v1/mail/threads'))).toHaveLength(2);
    expect(server.requests.some((r) => /offset=/.test(r.path))).toBe(false);
    lease.release();
  });

  it('continues from the neighbour window cursor without an anchor lookup', async () => {
    const { mail, windows } = setup();
    const list = windows.list({ view: 'all' });
    const lease = list.lease();
    lease.setRange(0, 40);
    await settled(list);
    lease.setRange(0, 90);
    await settled(list);
    expect(windows.stats().anchorLookups).toBe(0);
    expect(loadedIds(list, 0, 100)).toEqual(
      mail
        .view('all')
        .slice(0, 100)
        .map((t) => t.id),
    );
    lease.release();
  });

  it('evicts rows of released windows, keeping rows other lists still reference', async () => {
    const { mail, windows } = setup();
    const unified = windows.list({ view: 'inbox' });
    const first = mail.mailboxes[0]!.id;
    const single = windows.list({ view: 'inbox', mailboxId: first });
    const a = unified.lease();
    const b = single.lease();
    a.setRange(0, 50);
    b.setRange(0, 50);
    await settled(unified);
    await settled(single);
    const shared = loadedIds(single, 0, 50).filter((id) => loadedIds(unified, 0, 50).includes(id));
    expect(shared.length).toBeGreaterThan(0);

    a.setRange(100, 150);
    await settled(unified);
    // Moving a lease drops the old window; shared rows survive through the other list.
    expect(unified.rowAt(0)).toBeUndefined();
    for (const id of shared) expect(windows.collection.has(id!)).toBe(true);
    expect(windows.collection.size).toBe(
      new Set([...loadedIds(unified, 100, 150), ...loadedIds(single, 0, 50)]).size,
    );

    a.release();
    b.release();
    await vi.waitFor(() => expect(windows.collection.size).toBe(0));
    expect(windows.stats().evictedRows).toBeGreaterThanOrEqual(100);
  });

  it('inserts a new thread at the top and shifts deeper windows', async () => {
    const { mail, windows } = setup();
    const list = windows.list({ view: 'inbox' });
    const lease = list.lease();
    lease.setRange(0, 50);
    await settled(list);
    const deep = list.lease();
    deep.setRange(100, 150);
    await settled(list);
    const total = list.getSnapshot().total!;
    const row100 = list.rowAt(100)!.id;

    const fresh = mail.deliver(mail.mailboxes[1]!.id, { subject: 'Hot off the press' });
    await vi.waitFor(() => expect(list.rowAt(0)?.id).toBe(fresh.id));
    expect(list.getSnapshot().total).toBe(total + 1);
    expect(list.rowAt(101)?.id).toBe(row100);
    expect(windows.stats().insertedAtTop).toBe(1);
    // The reconcile pass agrees with the local accounting.
    await vi.waitFor(() => expect(windows.stats().reconciles).toBeGreaterThan(0));
    await settled(list);
    expect(loadedIds(list, 0, 51)).toEqual(
      mail
        .view('inbox')
        .slice(0, 51)
        .map((t) => t.id),
    );
    lease.release();
    deep.release();
  });

  it('applies upserts to loaded rows and removes threads that leave the view', async () => {
    const { mail, windows } = setup();
    const list = windows.list({ view: 'inbox' });
    const lease = list.lease();
    lease.setRange(0, 50);
    await settled(list);
    const total = list.getSnapshot().total!;
    const target = list.rowAt(3)!;
    const next = list.rowAt(4)!.id;

    mail.updateThread(target.id, { unreadCount: 0, starred: true });
    await vi.waitFor(() => expect(windows.get(target.id)?.starred).toBe(true));
    expect(windows.collection.get(target.id)?.unreadCount).toBe(0);
    expect(list.rowAt(3)?.id).toBe(target.id);

    // Archive: drop the inbox label.
    const inbox = mail.mailbox(target.mailboxId)!.bySystem.inbox!;
    mail.updateThread(target.id, { labelIds: target.labelIds.filter((id) => id !== inbox) });
    await vi.waitFor(() => expect(list.rowAt(3)?.id).toBe(next));
    expect(list.getSnapshot().total).toBe(total - 1);
    expect(list.indexOf(target.id)).toBeUndefined();
    lease.release();
  });

  it('moves a thread with a new message to the top', async () => {
    const { mail, windows } = setup();
    const list = windows.list({ view: 'all' });
    const lease = list.lease();
    lease.setRange(0, 50);
    await settled(list);
    const total = list.getSnapshot().total!;
    const target = list.rowAt(20)!;
    mail.updateThread(target.id, {
      lastMessageAt: new Date(mail.now + 60_000).toISOString(),
      messageCount: target.messageCount + 1,
    });
    await vi.waitFor(() => expect(list.rowAt(0)?.id).toBe(target.id));
    expect(list.getSnapshot().total).toBe(total);
    expect(loadedIds(list, 0, 50)).toEqual(
      mail
        .view('all')
        .slice(0, 50)
        .map((t) => t.id),
    );
    lease.release();
  });

  it('counts and locates threads, asking the server for unloaded ones', async () => {
    const { mail, windows } = setup({ threads: 2000 });
    const list = windows.list({ view: 'all' });
    const lease = list.lease();
    lease.setRange(0, 20);
    await settled(list);
    const deep = mail.view('all')[1234]!;
    await expect(list.locate(deep.id)).resolves.toBe(1234);
    await expect(list.locate(list.rowAt(5)!.id)).resolves.toBe(5);
    lease.release();
  });

  it('marks the end of a list from a short window', async () => {
    const { windows, mail } = setup({ threads: 120 });
    const list = windows.list({ view: 'spam' });
    const lease = list.lease();
    lease.setRange(0, 50);
    await settled(list);
    expect(list.getSnapshot().total).toBe(mail.view('spam').length);
    expect(list.windows().length).toBeLessThanOrEqual(1);
    lease.release();
  });

  it('re-reads the count when a released list is leased again', async () => {
    const { mail, windows } = setup();
    const list = windows.list({ view: 'inbox' });
    let lease = list.lease();
    lease.setRange(0, 50);
    await settled(list);
    lease.release();

    // While nothing leases the list it ignores the feed.
    for (let i = 0; i < 5; i++) mail.deliver(mail.mailboxes[0]!.id, { subject: `New ${i}` });
    await windows.pull();

    lease = list.lease();
    lease.setRange(0, 2000);
    const expected = mail.view('inbox');
    await vi.waitFor(() => expect(list.getSnapshot().total).toBe(expected.length));
    await settled(list);
    expect(loadedIds(list, 0, expected.length)).toEqual(expected.map((t) => t.id));
  });

  it('reconciles deeper windows when an unloaded thread moves to the top', async () => {
    const { mail, windows } = setup({ threads: 3000 });
    const list = windows.list({ view: 'all' });
    const top = list.lease();
    top.setRange(0, 50);
    const deep = list.lease();
    deep.setRange(300, 350);
    await settled(list);
    const victim = list.rowAt(320)!;
    deep.setRange(1000, 1050);
    await settled(list);
    expect(windows.get(victim.id)).toBeUndefined();

    const newest = Date.parse(list.rowAt(0)!.lastMessageAt);
    mail.updateThread(victim.id, { lastMessageAt: new Date(newest + 60_000).toISOString() });
    await windows.pull();

    const expected = mail.view('all');
    await vi.waitFor(() =>
      expect(loadedIds(list, 1000, 1050)).toEqual(expected.slice(1000, 1050).map((t) => t.id)),
    );
    expect(list.rowAt(0)?.id).toBe(victim.id);
    expect(list.getSnapshot().total).toBe(expected.length);
  });

  it('asks the server instead of dropping rows while labels are not loaded', async () => {
    let ready = true;
    const { mail, windows } = setup({ context: (full) => () => (ready ? full() : undefined) });
    const list = windows.list({ view: 'inbox' });
    const lease = list.lease();
    lease.setRange(0, 50);
    await settled(list);
    const row = list.rowAt(3)!;

    ready = false;
    mail.updateThread(row.id, { subject: 'Edited while labels reload' });
    await windows.pull();
    expect(list.rowAt(3)?.id).toBe(row.id);
    const reconciles = windows.stats().reconciles;
    await vi.waitFor(() => expect(windows.stats().reconciles).toBeGreaterThan(reconciles));
    await settled(list);
    expect(list.rowAt(3)?.subject).toBe('Edited while labels reload');
    expect(loadedIds(list, 0, 50)).toEqual(
      mail
        .view('inbox')
        .slice(0, 50)
        .map((t) => t.id),
    );
  });
});
