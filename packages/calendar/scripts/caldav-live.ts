// SPDX-License-Identifier: AGPL-3.0-only

// Live check of the CalDAV adapter against a real account (iCloud by default). Not a test: run by
// hand with the app-specific password in a 0600 file, never on the command line.
//
//   CALDAV_ADDRESS=name@icloud.com [CALDAV_USERNAME=apple-account@example.com] \
//   CALDAV_PASSWORD_FILE=/path/to/0600-file [CALDAV_URL=https://caldav.icloud.com/] \
//   node packages/calendar/scripts/caldav-live.ts
//
// Logs in, lists calendars, syncs the first writable one in full, polls with the sync token,
// then creates, renames and deletes one test event (named so it is safe to delete by hand).
import { readFileSync, statSync } from 'node:fs';
import { newId } from '@cophrase/ids';
import { createCalDavAdapter, ICLOUD_CALDAV_URL, verifyCalDavLogin } from '../src/caldav/index.ts';

const address = process.env.CALDAV_ADDRESS;
const passwordFile = process.env.CALDAV_PASSWORD_FILE;
if (!address || !passwordFile) throw new Error('Set CALDAV_ADDRESS and CALDAV_PASSWORD_FILE');
if ((statSync(passwordFile).mode & 0o077) !== 0) throw new Error('The password file must be 0600');
const password = readFileSync(passwordFile, 'utf8').trim();
const username = process.env.CALDAV_USERNAME || address;
const url = process.env.CALDAV_URL || ICLOUD_CALDAV_URL;

const step = (name: string, detail: unknown = '') => console.log(`✔ ${name}`, detail);

const login = await verifyCalDavLogin({ url, username, password, address, publicOnly: true });
if (login.status !== 'ok') throw new Error(`Login check: ${login.status}`);
step('login', `${login.calendars} calendars`);

const adapter = createCalDavAdapter({
  url,
  address,
  username,
  getPassword: () => Promise.resolve(password),
  timeoutMs: 30_000,
});
const account = await adapter.account();
step('discovery', {
  principal: new URL(account.principal).pathname,
  addresses: account.addresses.length,
});

const calendars = await adapter.listCalendars();
for (const c of calendars)
  step('calendar', { name: c.name, primary: c.isPrimary, role: c.accessRole });
const calendar = calendars.find((c) => c.accessRole === 'owner' || c.accessRole === 'writer');
if (!calendar) throw new Error('No writable calendar');

let cursor: string | null = null;
let events = 0;
let pages = 0;
const started = Date.now();
for (;;) {
  const page = await adapter.sync(calendar, cursor);
  pages += 1;
  events += page.upserts.length;
  cursor = page.cursor;
  if (!page.more) break;
}
step('full sync', { calendar: calendar.name, events, pages, ms: Date.now() - started });

const quiet = await adapter.sync(calendar, cursor);
step('poll with sync token', { upserts: quiet.upserts.length, deletes: quiet.deletes.length });
cursor = quiet.cursor;

const clientId = newId('cev');
const start = new Date(Date.now() + 7 * 86_400_000);
start.setUTCMinutes(0, 0, 0);
const created = await adapter.insert(
  calendar.providerId,
  {
    summary: 'CoPhrase CalDAV test (safe to delete)',
    start: { instant: start.toISOString(), zone: 'UTC' },
    end: { instant: new Date(start.getTime() + 1_800_000).toISOString(), zone: 'UTC' },
  },
  { clientId, sendUpdates: 'none' },
);
step('insert', { created: created.created, id: created.event.providerId });
try {
  const again = await adapter.findByClientId(calendar.providerId, clientId);
  step('findByClientId', { found: again?.providerId === created.event.providerId });

  const echo = await adapter.sync(calendar, cursor);
  step('poll sees the create', {
    upserts: echo.upserts.length,
    ours: echo.upserts.some((e) => e.providerId === created.event.providerId),
  });
  cursor = echo.cursor;

  const ref = { calendarProviderId: calendar.providerId, providerId: created.event.providerId };
  const patched = await adapter.patch(
    ref,
    { summary: 'CoPhrase CalDAV test, renamed (safe to delete)' },
    { ...(created.event.etag ? { ifMatch: created.event.etag } : {}), sendUpdates: 'none' },
  );
  step('patch', patched.status === 'ok' ? { summary: patched.event.summary } : patched);
} finally {
  const ref = { calendarProviderId: calendar.providerId, providerId: created.event.providerId };
  const deleted = await adapter.delete(ref, { sendUpdates: 'none' });
  step('delete', deleted);
}
const after = await adapter.sync(calendar, cursor);
step('poll sees the delete', {
  deletes: after.deletes.filter((d) => d.providerId === created.event.providerId).length,
});
await adapter.close();
