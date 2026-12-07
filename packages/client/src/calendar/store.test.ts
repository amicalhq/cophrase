// SPDX-License-Identifier: AGPL-3.0-only

import type { CalendarInstance, CalendarInstancesResponse } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { afterEach, describe, expect, it } from 'vitest';
import { createApiClient } from '../api.ts';
import { FakeServer } from '../testing/fake-server.ts';
import { DEFAULT_MAILBOXES } from '../testing/mail-dataset.ts';
import { createCalendarReadApi, type CalendarReadApi } from './collections.ts';
import { applyOverlay, CalendarCommandError, CalendarStore, seriesKey } from './store.ts';

const NOW = Date.parse('2026-11-04T08:00:00Z');
const DAY = 86_400_000;
const WEEK_FROM = Date.parse('2026-11-01T00:00:00Z');
const WEEK_TO = WEEK_FROM + 7 * DAY;

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, timeout = 1000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error('Timed out');
    await tick();
  }
}

const stores: CalendarStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.dispose();
});

function setup(
  options: {
    failReads?: () => boolean;
    delayCommands?: () => Promise<void>;
    /** Answers instead of the server (a transport answering from its own copy). */
    staleReads?: () => CalendarInstancesResponse | null;
    held?: (commandId: Id<'cmd'>) => boolean;
  } = {},
) {
  // One Google mailbox, so each seeded event exists once.
  const server = new FakeServer({
    mail: { threads: 2, fixtures: false, mailboxes: [DEFAULT_MAILBOXES[0]!] },
    calendar: true,
  });
  server.clock = () => NOW;
  const base = server.transport();
  const transport = {
    ...base,
    async request(request: Parameters<typeof base.request>[0]) {
      if (request.method === 'POST' && options.delayCommands) await options.delayCommands();
      return base.request(request);
    },
  };
  const api = createApiClient(transport);
  const real = createCalendarReadApi(api);
  let reads = 0;
  const read: CalendarReadApi = {
    async instances(from, to, ids) {
      reads += 1;
      if (options.failReads?.()) throw new Error('offline');
      const stale = options.staleReads?.();
      if (stale) return stale;
      return real.instances(from, to, ids);
    },
    event: (id) => real.event(id),
  };
  const listeners = new Set<() => void>();
  const store = new CalendarStore({
    api,
    read,
    debounceMs: 10,
    ...(options.held ? { held: options.held } : {}),
    changes: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  stores.push(store);
  const notify = () => listeners.forEach((listener) => listener());
  const calendar = server.calendar!;
  const gmail = server.mail!.mailboxes.find((box) => box.provider === 'gmail')!;
  const primary = calendar.calendars.find((c) => c.mailboxId === gmail.id)!;
  return { server, store, notify, reads: () => reads, calendar, gmail, primary };
}

const titles = (store: CalendarStore) => store.getSnapshot()!.instances.map((i) => i.summary);

describe('CalendarStore', () => {
  it('fetches the visible window and serves the cached answer when navigating back', async () => {
    const { store, reads } = setup();
    store.setWindow(WEEK_FROM, WEEK_TO);
    expect(store.getSnapshot()).toMatchObject({ loading: true, instances: [] });
    await until(() => store.getSnapshot()!.loading === false);
    expect(titles(store)).toContain('Design review');
    expect(titles(store).filter((t) => t === 'Standup').length).toBeGreaterThan(1);
    const first = reads();

    store.setWindow(WEEK_TO, WEEK_TO + 7 * DAY);
    await until(() => store.getSnapshot()!.loading === false);
    store.setWindow(WEEK_FROM, WEEK_TO);
    // The cached answer shows at once, not a loading state.
    expect(store.getSnapshot()!.loading).toBe(false);
    expect(titles(store)).toContain('Design review');
    expect(reads()).toBe(first + 1);
  });

  it('refetches once, debounced, after a burst of changes', async () => {
    const { store, notify, reads } = setup();
    store.setWindow(WEEK_FROM, WEEK_TO);
    await until(() => !store.getSnapshot()!.loading);
    const before = reads();
    notify();
    notify();
    notify();
    await tick(40);
    expect(reads()).toBe(before + 1);
  });

  it('shows a create at once and keeps it once the server answers', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { store, gmail, primary } = setup({ delayCommands: () => gate });
    store.setWindow(WEEK_FROM, WEEK_TO);
    await until(() => !store.getSnapshot()!.loading);
    const created = store.create({
      calendarId: primary.id,
      mailboxId: gmail.id,
      fields: {
        summary: 'Lunch',
        start: { instant: '2026-11-05T12:00:00.000Z', timeZone: 'UTC' },
        end: { instant: '2026-11-05T13:00:00.000Z', timeZone: 'UTC' },
      },
    });
    // Same frame: before the command has even been sent.
    const shown = store.getSnapshot()!.instances.find((i) => i.summary === 'Lunch')!;
    expect(shown.pendingFields).toEqual(expect.arrayContaining(['summary', 'start', 'end']));
    release();
    const outcome = await created;
    expect(outcome.result.dueInSeconds).toBe(2);
    await until(() => store.pendingCount() === 0);
    const row = store.getSnapshot()!.instances.find((i) => i.summary === 'Lunch')!;
    expect(row.eventId).toBe(outcome.eventId);
    expect(row.revision).toBeGreaterThan(0);
  });

  it('keeps a command the transport has not sent yet over answers that do not reflect it', async () => {
    let kept: CalendarInstancesResponse | null = null;
    const held = new Set<string>();
    const { store, gmail, primary, notify } = setup({
      staleReads: () => kept,
      held: (id) => held.has(id),
    });
    store.setWindow(WEEK_FROM, WEEK_TO);
    await until(() => !store.getSnapshot()!.loading);
    // Offline: the cache answers with what it had before the command.
    kept = { instances: [...store.getSnapshot()!.instances], partial: false };
    const sent = store.create({
      calendarId: primary.id,
      mailboxId: gmail.id,
      fields: {
        summary: 'Queued lunch',
        start: { instant: '2026-11-05T12:00:00.000Z', timeZone: 'UTC' },
        end: { instant: '2026-11-05T13:00:00.000Z', timeZone: 'UTC' },
      },
    });
    const { commandId } = await sent;
    held.add(commandId);
    notify();
    await tick(40);
    expect(titles(store)).toContain('Queued lunch');
    expect(store.pendingCount()).toBe(1);

    // Sent: the next answer reflects it and the overlay goes.
    held.delete(commandId);
    kept = null;
    store.invalidate();
    await until(() => store.pendingCount() === 0);
    expect(titles(store).filter((t) => t === 'Queued lunch')).toHaveLength(1);
  });

  it('drops the overlay and reports the code when a command is rejected', async () => {
    const { store, calendar } = setup();
    store.setWindow(WEEK_FROM, WEEK_TO);
    await until(() => !store.getSnapshot()!.loading);
    const review = store.getSnapshot()!.instances.find((i) => i.summary === 'Design review')!;
    const original = review.start;
    const moving = store.update({
      instance: review,
      scope: 'all',
      patch: {
        start: { instant: '2026-11-05T16:00:00.000Z', timeZone: 'UTC' },
        end: { instant: '2026-11-05T17:00:00.000Z', timeZone: 'UTC' },
      },
    });
    expect(
      store.getSnapshot()!.instances.find((i) => i.summary === 'Design review')!.start,
    ).toEqual({
      instant: '2026-11-05T16:00:00.000Z',
      timeZone: 'UTC',
    });
    await expect(moving).rejects.toBeInstanceOf(CalendarCommandError);
    expect(
      store.getSnapshot()!.instances.find((i) => i.summary === 'Design review')!.start,
    ).toEqual(original);
    expect(calendar.event(review.eventId)!.start).toEqual(original);
  });

  it('keeps the last answer and reports offline when a fetch fails', async () => {
    let offline = false;
    const { store, notify } = setup({ failReads: () => offline });
    store.setWindow(WEEK_FROM, WEEK_TO);
    await until(() => !store.getSnapshot()!.loading);
    const count = store.getSnapshot()!.instances.length;
    offline = true;
    notify();
    await until(() => store.getSnapshot()!.offline);
    expect(store.getSnapshot()!.instances).toHaveLength(count);
    offline = false;
    await store.refresh();
    expect(store.getSnapshot()!.offline).toBe(false);

    // A window never fetched while offline has nothing to show and says so.
    offline = true;
    store.setWindow(WEEK_TO, WEEK_TO + 7 * DAY);
    await until(() => store.getSnapshot()!.offline);
    expect(store.getSnapshot()).toMatchObject({ loading: false, instances: [] });
  });

  it('moves a whole series, this and following, or one occurrence', async () => {
    const { store, server } = setup();
    store.setWindow(WEEK_FROM, WEEK_TO);
    await until(() => !store.getSnapshot()!.loading);
    const standups = () =>
      store
        .getSnapshot()!
        .instances.filter((i) => i.summary === 'Standup')
        .map((i) => i.start);
    const [first, second] = store.getSnapshot()!.instances.filter((i) => i.summary === 'Standup');
    // "this": only the occurrence moves (and becomes an exception at the server).
    await store.update({
      instance: second!,
      scope: 'this',
      patch: {
        start: { instant: '2026-11-05T10:00:00.000Z', timeZone: 'UTC' },
        end: { instant: '2026-11-05T10:15:00.000Z', timeZone: 'UTC' },
      },
    });
    await until(() => store.pendingCount() === 0);
    expect(standups()).toContainEqual({ instant: '2026-11-05T10:00:00.000Z', timeZone: 'UTC' });
    expect(standups()).toContainEqual(first!.start);
    server.calendar!.settle();

    // "all": every occurrence shifts by the same amount at once.
    const shift = 30 * 60_000;
    const target = store
      .getSnapshot()!
      .instances.find((i) => i.instanceKey === first!.instanceKey)!;
    void store.update({
      instance: target,
      scope: 'all',
      patch: {
        start: {
          instant: new Date(
            Date.parse((first!.start as { instant: string }).instant) + shift,
          ).toISOString(),
          timeZone: 'UTC',
        },
        end: {
          instant: new Date(
            Date.parse((first!.end as { instant: string }).instant) + shift,
          ).toISOString(),
          timeZone: 'UTC',
        },
      },
    });
    const shifted = store
      .getSnapshot()!
      .instances.filter(
        (i) =>
          seriesKey(i.instanceKey) === seriesKey(first!.instanceKey) &&
          i.instanceKey !== second!.instanceKey,
      );
    for (const row of shifted) {
      expect(new Date(Date.parse((row.start as { instant: string }).instant)).getUTCMinutes()).toBe(
        30,
      );
    }
  });

  it('undoes the newest command', async () => {
    const { store, calendar } = setup();
    store.setWindow(WEEK_FROM, WEEK_TO);
    await until(() => !store.getSnapshot()!.loading);
    const offsite = store.getSnapshot()!.instances.find((i) => i.summary === 'Offsite')!;
    await store.delete({ instance: offsite, scope: 'all' });
    expect(titles(store)).not.toContain('Offsite');
    expect(store.peekUndo()?.label).toBe('Event deleted');
    const undone = await store.undo();
    expect(undone?.result.undone).toBe(1);
    expect(calendar.event(offsite.eventId)).toBeDefined();
    await until(() => titles(store).includes('Offsite'));
    expect(store.peekUndo()).toBeUndefined();
  });

  it('keeps an undo that could not be sent', async () => {
    let offline = false;
    const { store } = setup({
      delayCommands: () => (offline ? Promise.reject(new Error('offline')) : Promise.resolve()),
    });
    store.setWindow(WEEK_FROM, WEEK_TO);
    await until(() => !store.getSnapshot()!.loading);
    const offsite = store.getSnapshot()!.instances.find((i) => i.summary === 'Offsite')!;
    await store.delete({ instance: offsite, scope: 'all' });
    offline = true;
    await expect(store.undo()).rejects.toThrow();
    expect(store.peekUndo()?.label).toBe('Event deleted');
    offline = false;
    expect((await store.undo())?.result.undone).toBe(1);
  });

  it('reports the calendar reason of a refusal', async () => {
    const { store } = setup();
    store.setWindow(WEEK_FROM, WEEK_TO);
    await until(() => !store.getSnapshot()!.loading);
    const standup = store.getSnapshot()!.instances.find((i) => i.summary === 'Standup')!;
    await expect(store.delete({ instance: standup, scope: 'following' })).rejects.toMatchObject({
      code: 'series_not_editable',
    });
    // The overlay hid the rest of the series for a moment; it is back.
    expect(titles(store).filter((t) => t === 'Standup').length).toBeGreaterThan(1);
  });

  it('keeps a command shown until its own window reflects it, not another window', async () => {
    const { store, primary, gmail } = setup();
    store.setWindow(WEEK_FROM, WEEK_TO);
    await until(() => !store.getSnapshot()!.loading);
    const created = await store.create({
      calendarId: primary.id,
      mailboxId: gmail.id,
      fields: {
        summary: 'Lunch',
        start: { instant: '2026-11-05T12:00:00.000Z', timeZone: 'UTC' },
        end: { instant: '2026-11-05T13:00:00.000Z', timeZone: 'UTC' },
      },
    });
    // Navigate away and back before this week is fetched again: still shown.
    store.setWindow(WEEK_TO, WEEK_TO + 7 * DAY);
    await until(() => !store.getSnapshot()!.loading);
    store.setWindow(WEEK_FROM, WEEK_TO);
    expect(store.getSnapshot()!.instances.map((i) => i.eventId)).toContain(created.eventId);
    await until(() => store.pendingCount() === 0);
    expect(
      store.getSnapshot()!.instances.filter((i) => i.eventId === created.eventId),
    ).toHaveLength(1);
  });
});

describe('applyOverlay', () => {
  const instance = (
    key: string,
    start: string,
    extra: Partial<CalendarInstance> = {},
  ): CalendarInstance => ({
    instanceKey: key,
    eventId: key.split(':')[0] as Id<'cev'>,
    calendarId: 'cal_00000000000000000000000000',
    mailboxId: 'mbx_00000000000000000000000000',
    eventType: 'default',
    status: 'confirmed',
    summary: key,
    location: null,
    start: { instant: start, timeZone: 'UTC' },
    end: { instant: new Date(Date.parse(start) + 3_600_000).toISOString(), timeZone: 'UTC' },
    originalStart: key.includes(':') ? { instant: start, timeZone: 'UTC' } : null,
    recurring: key.includes(':'),
    seriesEditable: true,
    organizer: null,
    selfResponse: null,
    attendeeCount: 0,
    conference: null,
    transparency: 'opaque',
    visibility: 'default',
    busyOnly: false,
    readThrough: false,
    canEdit: true,
    pendingFields: [],
    revision: 1,
    ...extra,
  });
  const master = 'cev_0000000000000000000000000m';
  const rows: CalendarInstancesResponse['instances'] = [
    instance(`${master}:2026-11-02T09:00:00.000Z`, '2026-11-02T09:00:00.000Z'),
    instance(`${master}:2026-11-03T09:00:00.000Z`, '2026-11-03T09:00:00.000Z'),
    instance(`${master}:2026-11-04T09:00:00.000Z`, '2026-11-04T09:00:00.000Z'),
    instance('cev_00000000000000000000000001', '2026-11-03T12:00:00.000Z'),
  ];

  it('deletes this and following occurrences only', () => {
    const out = applyOverlay(rows, [
      { change: { kind: 'delete', instanceKey: rows[1]!.instanceKey, scope: 'following' } },
    ]);
    expect(out.map((r) => r.instanceKey)).toEqual([rows[0]!.instanceKey, rows[3]!.instanceKey]);
  });

  it('deletes a whole series and leaves other events', () => {
    const out = applyOverlay(rows, [
      { change: { kind: 'delete', instanceKey: rows[2]!.instanceKey, scope: 'all' } },
    ]);
    expect(out.map((r) => r.instanceKey)).toEqual([rows[3]!.instanceKey]);
  });

  it('answers one occurrence or the whole series', () => {
    const one = applyOverlay(rows, [
      {
        change: {
          kind: 'respond',
          instanceKey: rows[0]!.instanceKey,
          scope: 'this',
          response: 'declined',
        },
      },
    ]);
    expect(one.filter((r) => r.selfResponse === 'declined')).toHaveLength(1);
    const all = applyOverlay(rows, [
      {
        change: {
          kind: 'respond',
          instanceKey: rows[0]!.instanceKey,
          scope: 'all',
          response: 'accepted',
        },
      },
    ]);
    expect(all.filter((r) => r.selfResponse === 'accepted')).toHaveLength(3);
  });

  it('resizes following occurrences to the new length', () => {
    const out = applyOverlay(rows, [
      {
        change: {
          kind: 'update',
          instanceKey: rows[1]!.instanceKey,
          scope: 'following',
          shiftMs: 0,
          durationMs: 30 * 60_000,
          end: { instant: '2026-11-03T09:30:00.000Z', timeZone: 'UTC' },
        },
      },
    ]);
    const ends = out.map((r) => (r.end as { instant: string }).instant);
    expect(ends).toEqual([
      '2026-11-02T10:00:00.000Z',
      '2026-11-03T09:30:00.000Z',
      '2026-11-03T13:00:00.000Z',
      '2026-11-04T09:30:00.000Z',
    ]);
  });
});
