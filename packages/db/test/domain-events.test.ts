// SPDX-License-Identifier: AGPL-3.0-only

// The core `domain_events` outbox and `commands.origin`, on every driver.
import { newId } from '@cophrase/ids';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DatabaseHandle } from '../src/database.ts';
import { commands, domainEvents } from '../src/schema/platform.ts';
import { DRIVERS } from './drivers.ts';

const rows = <T>(result: unknown) => (result as { rows: T[] }).rows;

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`domain events and command origin on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    const organizationId = newId('org');
    beforeAll(async () => {
      handle = await driver.create();
    });
    afterAll(async () => {
      await handle?.close();
    });

    const refused = async (work: Promise<unknown>) => {
      const outcome = await work.then(
        () => 'applied',
        () => 'refused',
      );
      expect(outcome).toBe('refused');
    };

    it('stores pending events with a subject and defaults', async () => {
      const subject = { messageId: newId('msg'), threadId: newId('thr') };
      const [row] = await handle.db
        .insert(domainEvents)
        .values({ organizationId, type: 'mail.received', key: `mailbox:${newId('mbx')}`, subject })
        .returning();
      expect(row).toMatchObject({ state: 'pending', attempts: 0, subject });
      expect(row!.id).toMatch(/^evt_/);
    });

    it('refuses bad states, types and ids', async () => {
      const base = { organizationId, key: 'mailbox:x', subject: {} };
      await refused(
        handle.db
          .insert(domainEvents)
          .values({ ...base, type: 'mail.sent', state: 'lost' as never }),
      );
      await refused(handle.db.insert(domainEvents).values({ ...base, type: 'Mail Received' }));
      await refused(handle.db.insert(domainEvents).values({ ...base, type: 'received' }));
      await refused(
        handle.db
          .insert(domainEvents)
          .values({ ...base, type: 'mail.sent', id: 'evt_bad' as never }),
      );
    });

    it('indexes the drain partition', async () => {
      const indexes = rows<{ indexname: string }>(
        await handle.db.execute(
          sql`select indexname from pg_indexes where tablename = 'domain_events' order by indexname`,
        ),
      ).map((r) => r.indexname);
      expect(indexes).toEqual(
        expect.arrayContaining(['domain_events_key_state_idx', 'domain_events_settled_idx']),
      );
    });

    it('accepts run and automation origins only', async () => {
      const command = (origin: string | null) => ({
        id: newId('cmd'),
        organizationId,
        actor: `user:${newId('usr')}`,
        type: 'mail.thread.archive',
        payloadHash: 'h',
        status: 'applied' as const,
        origin,
      });
      await handle.db.insert(commands).values(command(null));
      await handle.db.insert(commands).values(command(`run:${newId('run')}`));
      await handle.db.insert(commands).values(command(`automation:${newId('rul')}`));
      await refused(handle.db.insert(commands).values(command(`run:${newId('rul')}`)));
      await refused(handle.db.insert(commands).values(command('user:me')));
    });
  });
}
