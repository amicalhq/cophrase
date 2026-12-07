// SPDX-License-Identifier: AGPL-3.0-only

import { afterEach, describe, expect, it } from 'vitest';
import { createApiClient } from '../api.ts';
import { FakeServer } from '../testing/fake-server.ts';
import { DEFAULT_MAILBOXES } from '../testing/mail-dataset.ts';
import { createCalendarReadApi } from './collections.ts';
import { CalendarWorkspaceError, MergedCalendarStore } from './merged-store.ts';
import { CalendarStore } from './store.ts';

const NOW = Date.parse('2026-11-04T08:00:00Z');
const DAY = 86_400_000;
const WEEK_FROM = Date.parse('2026-11-01T00:00:00Z');
const WEEK_TO = WEEK_FROM + 7 * DAY;

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, timeout = 2000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error('Timed out');
    await tick();
  }
}

const disposers: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
});

function workspace(organizationId: string) {
  const server = new FakeServer({
    mail: { threads: 2, fixtures: false, mailboxes: [DEFAULT_MAILBOXES[0]!] },
    calendar: true,
  });
  server.clock = () => NOW;
  const api = createApiClient(server.transport());
  const store = new CalendarStore({
    api,
    read: createCalendarReadApi(api),
    debounceMs: 10,
    changes: () => () => {},
  });
  disposers.push(() => store.dispose());
  const calendar = server.calendar!;
  const mailbox = server.mail!.mailboxes[0]!;
  const primary = calendar.calendars.find((c) => c.mailboxId === mailbox.id)!;
  return { organizationId, server, store, calendar, mailbox, primary };
}

function setup() {
  const a = workspace('org_a');
  const b = workspace('org_b');
  const parts = [a, b];
  const listeners = new Set<() => void>();
  const merged = new MergedCalendarStore({
    parts: () => parts.map((p) => ({ organizationId: p.organizationId, store: p.store })),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ownerOfCalendar: (id) =>
      parts.find((p) => p.calendar.calendars.some((c) => c.id === id))?.organizationId,
  });
  disposers.push(() => merged.dispose());
  const changed = () => listeners.forEach((listener) => listener());
  return { a, b, parts, merged, changed };
}

const lunch = (calendarId: string, mailboxId: string, summary: string) => ({
  calendarId: calendarId as never,
  mailboxId: mailboxId as never,
  fields: {
    summary,
    start: { instant: '2026-11-05T12:00:00.000Z', timeZone: 'UTC' },
    end: { instant: '2026-11-05T13:00:00.000Z', timeZone: 'UTC' },
  },
});

describe('MergedCalendarStore', () => {
  it('shows every workspace’s instances in one window, by start', async () => {
    const { a, b, merged } = setup();
    merged.setWindow(WEEK_FROM, WEEK_TO);
    await until(() => merged.getSnapshot()?.loading === false);
    await until(() => !a.store.getSnapshot()!.loading && !b.store.getSnapshot()!.loading);
    const instances = merged.getSnapshot()!.instances;
    const own = (store: CalendarStore) => store.getSnapshot()!.instances.length;
    expect(instances).toHaveLength(own(a.store) + own(b.store));
    const starts = instances.map((i) =>
      'instant' in i.start ? Date.parse(i.start.instant) : Date.parse(`${i.start.date}T00:00:00Z`),
    );
    expect([...starts].sort((x, y) => x - y)).toEqual(starts);
  });

  it('sends a command to the calendar’s workspace, and undo follows it', async () => {
    const { a, b, merged } = setup();
    merged.setWindow(WEEK_FROM, WEEK_TO);
    await until(() => merged.getSnapshot()?.loading === false);

    await merged.create(lunch(b.primary.id, b.mailbox.id, 'Lunch in B'));
    await merged.create(lunch(a.primary.id, a.mailbox.id, 'Lunch in A'));
    const titles = (store: CalendarStore) => store.getSnapshot()!.instances.map((i) => i.summary);
    await until(() => titles(b.store).includes('Lunch in B'));
    await until(() => titles(a.store).includes('Lunch in A'));
    expect(titles(a.store)).not.toContain('Lunch in B');
    expect(titles(b.store)).not.toContain('Lunch in A');

    // Newest first: A's, then B's.
    expect(merged.peekUndo()?.label).toBe('Event created');
    await merged.undo();
    await until(() => !titles(a.store).includes('Lunch in A'));
    expect(titles(b.store)).toContain('Lunch in B');
    await merged.undo();
    await until(() => !titles(b.store).includes('Lunch in B'));
    expect(merged.peekUndo()).toBeUndefined();
  });

  it('refuses a calendar no workspace owns, and drops a workspace that leaves', async () => {
    const { a, b, parts, merged, changed } = setup();
    merged.setWindow(WEEK_FROM, WEEK_TO);
    await until(() => merged.getSnapshot()?.loading === false);
    await expect(merged.create(lunch('cal_unknown', a.mailbox.id, 'Nowhere'))).rejects.toThrow(
      CalendarWorkspaceError,
    );
    await until(() => !b.store.getSnapshot()!.loading);
    parts.splice(1, 1);
    changed();
    expect(merged.getSnapshot()!.instances).toHaveLength(a.store.getSnapshot()!.instances.length);
  });
});
