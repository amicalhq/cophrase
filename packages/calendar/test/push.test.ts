// SPDX-License-Identifier: AGPL-3.0-only

// Calendar push sync against the fakes: a Google Calendar channel or Graph subscription per live
// calendar; while one is live the calendar polls every 30 minutes, and a notification queues the
// calendar sync at once, which picks the change up. On PGlite and Postgres.
import type { DatabaseHandle } from '@cophrase/db';
import { CALENDAR_JOBS } from '@cophrase/mail';
import { providerSubscriptions } from '@cophrase/mail/schema';
import { and, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { events } from '../src/schema.ts';
import {
  DRIVERS,
  FIXED_NOW,
  createCalendarDatabase,
  createHarness,
  type Harness,
  type MailboxFixture,
} from './helpers.ts';

const MINUTE = 60_000;
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const log = { warn: () => {}, info: () => {} };

/** Hands a notification Request to the server in process. */
function injector(app: FastifyInstance) {
  return async (request: Request) => {
    const url = new URL(request.url);
    const body = Buffer.from(await request.arrayBuffer());
    const response = await app.inject({
      method: 'POST',
      url: `${url.pathname}${url.search}`,
      headers: Object.fromEntries(request.headers),
      ...(body.length > 0 ? { payload: body } : {}),
    });
    const empty = response.statusCode === 204 || response.rawPayload.length === 0;
    return new Response(empty ? null : new Uint8Array(response.rawPayload), {
      status: response.statusCode,
      headers: { 'content-type': String(response.headers['content-type'] ?? '') },
    });
  };
}

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`calendar push (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;

    beforeAll(async () => {
      handle = await createCalendarDatabase(driver);
    });
    afterAll(async () => {
      await handle?.close();
    });
    beforeEach(async () => {
      const fakes: { current?: Pick<Harness, 'google' | 'graph'> } = {};
      const fetch: typeof globalThis.fetch = (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        return url.includes('/calendar/v3/')
          ? fakes.current!.google.fetch(input, init)
          : fakes.current!.graph.fetch(input, init);
      };
      h = await createHarness(handle, {
        mailSync: {
          push: {
            publicUrl: 'https://mail.example.test',
            fetch,
            baseUrls: { graph: 'https://graph.fake.test/v1.0' },
            debounceMs: 50,
          },
        },
      });
      fakes.current = h;
      h.google.push.deliver = injector(h.app);
      h.graph.subscriptions.deliver = injector(h.app);
    });
    afterEach(async () => {
      await h.close();
    });

    async function calendarJob(mailbox: MailboxFixture) {
      const result: unknown = await handle.db.execute(
        sql`select run_at from public.jobs where kind = ${CALENDAR_JOBS.sync} and status = 'queued'
          and payload->>'mailboxId' = ${mailbox.id}`,
      );
      const row = (result as { rows: Array<{ run_at: Date | string }> }).rows[0];
      return row ? new Date(row.run_at).getTime() : null;
    }

    for (const provider of ['gmail', 'microsoft'] as const) {
      it(`${provider}: subscribes per calendar, polls slowly, syncs at once on a notification`, async () => {
        const mailbox = await h.addMailbox(provider);
        await h.syncUntilIdle(mailbox);
        // Before push: the normal 2-minute poll.
        expect(await calendarJob(mailbox)).toBe(FIXED_NOW + 2 * MINUTE);

        await h.sync.push!.reconcile(handle.db, mailbox.id, { log });
        const rows = await handle.db
          .select()
          .from(providerSubscriptions)
          .where(
            and(
              eq(providerSubscriptions.mailboxId, mailbox.id),
              eq(providerSubscriptions.resource, 'calendar'),
            ),
          );
        const calendarId = provider === 'gmail' ? h.google.address : h.graph.primaryCalendarId;
        expect(rows.map((row) => [row.target, row.status, row.kind])).toEqual([
          [calendarId, 'active', provider === 'gmail' ? 'google_channel' : 'graph'],
        ]);

        // Live but nothing delivered yet: still the normal poll.
        await h.runSync(mailbox);
        expect(await calendarJob(mailbox)).toBe(FIXED_NOW + 2 * MINUTE);

        if (provider === 'gmail') {
          h.google.addEvent(calendarId, {
            summary: 'Pushed',
            start: { dateTime: iso(FIXED_NOW + DAY), timeZone: 'UTC' },
            end: { dateTime: iso(FIXED_NOW + DAY + 3_600_000), timeZone: 'UTC' },
          });
          expect(await h.google.push.emit(calendarId)).toEqual([200]);
        } else {
          h.graph.addEvent(calendarId, {
            subject: 'Pushed',
            start: { dateTime: iso(FIXED_NOW + DAY).slice(0, 19), timeZone: 'UTC' },
            end: { dateTime: iso(FIXED_NOW + DAY + 3_600_000).slice(0, 19), timeZone: 'UTC' },
          });
          expect(await h.graph.subscriptions.emit(`me/calendars/${calendarId}/events`)).toEqual([
            202,
          ]);
        }
        expect(await calendarJob(mailbox)).toBe(FIXED_NOW + 50);
        await h.runSync(mailbox);
        const stored = await handle.db
          .select({ title: events.summary })
          .from(events)
          .where(eq(events.mailboxId, mailbox.id));
        expect(stored.map((row) => row.title)).toContain('Pushed');
        // Delivered: the poll slows down while the subscription stays live.
        expect(await calendarJob(mailbox)).toBe(FIXED_NOW + 30 * MINUTE);
      });
    }
  });
}
