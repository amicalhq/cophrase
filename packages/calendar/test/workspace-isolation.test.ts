// SPDX-License-Identifier: AGPL-3.0-only

// Several workspaces per server: one person in two workspaces. Their calendar in workspace A
// never shows while a request acts in workspace B (the context the `X-CoPhrase-Workspace` header
// resolves to): not the event, the instances in a window, busy times, invites or the feed.
import type { Change } from '@cophrase/contracts';
import { type DatabaseHandle, members, organizations } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { events } from '../src/schema.ts';
import {
  DRIVERS,
  FIXED_NOW,
  createCalendarDatabase,
  createHarness,
  type Harness,
  type MailboxFixture,
} from './helpers.ts';

const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`calendar across workspaces on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let inA: Harness;
    let inB: Harness;
    let mailbox: MailboxFixture;

    beforeAll(async () => {
      handle = await createCalendarDatabase(driver);
      inA = await createHarness(handle);
      const team = newId('org');
      await handle.db
        .insert(organizations)
        .values({ id: team, name: 'Team', slug: team, createdAt: new Date() });
      await handle.db.insert(members).values({
        id: newId('mem'),
        organizationId: team,
        userId: inA.identity.userId,
        role: 'member',
        createdAt: new Date(),
      });
      inB = await createHarness(handle, {
        identity: { userId: inA.identity.userId, organizationId: team },
      });
      mailbox = await inA.addMailbox('gmail');
      inA.google.addEvent(inA.google.address, {
        summary: 'Board meeting',
        start: { dateTime: iso(FIXED_NOW + 2 * HOUR), timeZone: 'UTC' },
        end: { dateTime: iso(FIXED_NOW + 3 * HOUR), timeZone: 'UTC' },
      });
      await inA.syncUntilIdle(mailbox);
    });
    afterAll(async () => {
      await inA?.close();
      await inB?.close();
      await handle?.close();
    });

    const window = `from=${iso(FIXED_NOW)}&to=${iso(FIXED_NOW + 24 * HOUR)}`;

    it('shows the event in its own workspace', async () => {
      const instances = await inA.get<{ instances: unknown[] }>(`/v1/calendar/instances?${window}`);
      expect(JSON.stringify(instances.body)).toContain('Board meeting');
    });

    it('shows none of it in the other workspace, by any read', async () => {
      const [row] = await handle.db.select().from(events).where(eq(events.mailboxId, mailbox.id));
      expect(row).toBeDefined();
      expect((await inB.get(`/v1/calendar/events/${row!.id}`)).status).toBe(404);
      const instances = await inB.get<{ instances: unknown[] }>(`/v1/calendar/instances?${window}`);
      expect(instances.body.instances).toEqual([]);
      const busy = await inB.get<{ busy: unknown[] }>(`/v1/calendar/availability?${window}`);
      expect(busy.body.busy ?? []).toEqual([]);
      expect((await inB.get<{ count: number }>('/v1/calendar/pending')).body.count).toBe(0);
      const feed = await inB.get<{ changes: Change[] }>('/v1/changes?limit=1000');
      expect(feed.body.changes.filter((change) => change.scopeId === mailbox.id)).toEqual([]);
      expect(JSON.stringify(feed.body)).not.toContain('Board meeting');
    });
  });
}
