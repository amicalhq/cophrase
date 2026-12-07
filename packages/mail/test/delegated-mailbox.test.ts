// SPDX-License-Identifier: AGPL-3.0-only

// Core mail on a delegated mailbox (one a module granted other members rights on): Done and
// archive are refused (the module decides), snooze stays personal with no provider change, and
// nothing else changes for mailboxes that aren't delegated.
import { MAIL_COMMANDS, type TriageResult } from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { eq, sql } from 'drizzle-orm';
import { drafts, mailboxes } from '../src/schema.ts';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { registerDelegatedMailboxes } from '../src/access-hooks.ts';
import { wakeSnoozes } from '../src/triage/snooze.ts';
import { platformNotifier } from '../src/writeback/notify.ts';
import { DRIVERS, createMailDatabase } from './helpers.ts';
import { drain, harness, opsOf, threadState, type Harness } from './writeback-helpers.ts';

const result = (response: { result?: unknown }) => response.result as TriageResult;

for (const driver of DRIVERS) {
  describe.runIf(driver.enabled)(`core mail on a delegated mailbox (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let unregister: () => void;
    const delegated = new Set<Id<'mbx'>>();

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
    });
    beforeEach(async () => {
      h = await harness(handle, 'labels');
      delegated.clear();
      unregister = registerDelegatedMailboxes({
        delegatedOf: (_db, _org, ids) =>
          Promise.resolve(new Set(ids.filter((id) => delegated.has(id)))),
      });
    });
    afterEach(async () => {
      unregister();
      await h.close();
    });

    it('refuses Done and archive on a delegated mailbox, and still archives elsewhere', async () => {
      const a = await h.seed();
      delegated.add(h.mailbox.id);
      const refused = await h.command(MAIL_COMMANDS.archive, {
        threadIds: [a.threadId],
        archived: true,
        done: true,
      });
      expect(result(refused)).toEqual({
        affected: 0,
        skipped: [{ id: a.threadId, reason: 'delegated_mailbox' }],
      });
      expect(await opsOf(h)).toEqual([]);
      delegated.clear();
      const applied = await h.command(MAIL_COMMANDS.archive, {
        threadIds: [a.threadId],
        archived: true,
      });
      expect(result(applied).affected).toBe(1);
    });

    it('keeps snooze personal on a delegated mailbox: the caller’s state, no provider change', async () => {
      const a = await h.seed();
      delegated.add(h.mailbox.id);
      const until = new Date(h.clock.now + 3_600_000).toISOString();
      const response = await h.command(MAIL_COMMANDS.snooze, { threadIds: [a.threadId], until });
      expect(response.status).toBe('applied');
      expect((await threadState(h, a.threadId))?.snoozedUntil?.toISOString()).toBe(until);
      await drain(h);
      expect(h.provider.calls).toEqual([]);
      // Waking it is personal too: the thread isn't moved at the provider.
      h.clock.now += 2 * 3_600_000;
      await wakeSnoozes(handle.db, h.identity.organizationId, {
        now: () => h.clock.now,
        notifier: platformNotifier,
      });
      expect((await threadState(h, a.threadId))?.snoozedUntil).toBeNull();
      await drain(h);
      expect(h.provider.calls).toEqual([]);
    });

    it('keeps drafts on a delegated mailbox off the provider’s Drafts folder', async () => {
      delegated.add(h.mailbox.id);
      await handle.db
        .update(mailboxes)
        .set({ capabilities: sql`${mailboxes.capabilities} || '{"draftSync":"provider"}'::jsonb` })
        .where(eq(mailboxes.id, h.mailbox.id));
      const id = newId('drf');
      const created = await h.command('mail.draft.create', {
        id,
        kind: 'new',
        mailboxId: h.mailbox.id,
      });
      expect(created.status).toBe('applied');
      const [row] = await handle.db.select().from(drafts).where(eq(drafts.id, id));
      expect(row?.providerSync).toBe('local_only');
    });
  });
}
