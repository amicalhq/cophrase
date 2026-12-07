// SPDX-License-Identifier: AGPL-3.0-only

// Brief kinds: `storeBrief` writes daily briefs as before (kind `daily`, no event) and meeting-prep
// notes with their event instance; the database refuses an event on a daily brief and a meeting
// prep without one; the `ai_brief` entity and notification serve both. On PGlite and Postgres.
import type { AiBrief } from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { storeBrief, type NewBrief } from '../src/briefs/store.ts';
import { createAiDatabase, createHarness, DRIVERS, rows, type Harness } from './helpers.ts';

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`brief kinds (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;

    const brief = (extra: Partial<NewBrief> = {}): NewBrief => ({
      organizationId: h.identity.organizationId,
      userId: h.identity.userId,
      runId: newId('run'),
      ruleId: null,
      periodStart: new Date(h.clock.now - 86_400_000),
      periodEnd: new Date(h.clock.now),
      content: 'Notes [m1]',
      citations: [],
      ...extra,
    });
    const store = (input: NewBrief) =>
      handle.db.transaction((tx) => storeBrief(tx, input, new Date(h.clock.now)));

    beforeAll(async () => {
      handle = await createAiDatabase(driver);
      h = await createHarness(handle);
    });
    afterAll(async () => {
      await h?.close();
      await handle?.close();
    });
    beforeEach(async () => {
      await handle.db.execute(sql`delete from ai.ai_briefs`);
      await handle.db.execute(sql`delete from public.notifications`);
    });

    it('stores daily briefs by default and meeting prep with its event', async () => {
      const daily = await store(brief());
      expect(daily.brief).toMatchObject({ kind: 'daily', eventRef: null });
      const eventRef = {
        eventId: newId('cev'),
        instanceKey: `${newId('cev')}:2026-11-06T15:00:00.000Z`,
        start: '2026-11-06T15:00:00.000Z',
      };
      const prep = await store(brief({ kind: 'meeting_prep', eventRef }));
      expect(prep.brief).toMatchObject({ kind: 'meeting_prep', eventRef });
      expect(prep.created).toBe(true);

      const snapshot = await h.app.inject({
        method: 'GET',
        url: `/v1/snapshot?entity=ai_brief&scopeType=user&scopeId=${h.identity.userId}`,
      });
      const listed = snapshot.json<{ rows: { data: AiBrief }[] }>().rows.map((r) => r.data);
      expect(listed.map((b) => b.kind).sort()).toEqual(['daily', 'meeting_prep']);
      const notices = rows<{ data: { kind: string; briefId: string } }>(
        await handle.db.execute(sql`select data from public.notifications`),
      ).map((row) => row.data);
      expect(notices.map((n) => n.briefId).sort()).toEqual([daily.brief.id, prep.brief.id].sort());
    });

    it('refuses an event on a daily brief and a meeting prep without one', async () => {
      const eventRef = {
        eventId: newId('cev'),
        instanceKey: newId('cev'),
        start: '2026-11-06T15:00:00.000Z',
      };
      await expect(store(brief({ eventRef }))).rejects.toThrow();
      await expect(store(brief({ kind: 'meeting_prep' }))).rejects.toThrow();
    });
  });
}
