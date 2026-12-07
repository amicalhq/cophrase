// SPDX-License-Identifier: AGPL-3.0-only

// Seams in the mail package that the calendar module composes against: the
// package exports, mailbox purge hooks (ordering and resumption) and mailbox services.
import { type DatabaseHandle, type LocalIdentity } from '@cophrase/db';
import type { ProviderCalendarPart, ProviderMessage } from '@cophrase/mail-providers';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as mail from '../src/index.ts';
import { noCredentials } from '../src/credentials.ts';
import { registerIngestHandler, type IngestEvent, type IngestHandler } from '../src/hooks.ts';
import { afterMessagesStored } from '../src/senders/ingest.ts';
import type { ServicesChange, ServicesHook } from '../src/linking/services.ts';
import {
  setMailboxServices,
  setMailboxStatus,
  upsertMessages,
  type MailboxRef,
} from '../src/repository.ts';
import { mailboxes, messages } from '../src/schema.ts';
import {
  purgeMailbox,
  registerMailboxPurgeHook,
  type MailboxPurgeContext,
} from '../src/sync/purge.ts';
import {
  DRIVERS,
  addMailbox,
  attachment,
  changesSince,
  createMailApp,
  createMailDatabase,
  getJson,
  latestCursor,
  message,
} from './helpers.ts';

describe('@cophrase/mail exports for the calendar module', () => {
  it('exports the credential source, buckets, keyed jobs, purge hooks and services', () => {
    expect(typeof mail.credentialSource).toBe('function');
    expect(typeof mail.SyncEngine.prototype.bucket).toBe('function');
    expect(typeof mail.ensureKeyedJobTx).toBe('function');
    expect(typeof mail.registerMailboxPurgeHook).toBe('function');
    expect(typeof mail.setMailboxServices).toBe('function');
    expect(typeof mail.isolateServicesHook).toBe('function');
    expect(typeof mail.registerIngestHandler).toBe('function');
  });
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`mailbox seams on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let identity: LocalIdentity;
    const cleanups: Array<() => void> = [];

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
      const created = await createMailApp(handle);
      identity = created.identity;
      await created.app.close();
    });
    afterEach(() => {
      for (const cleanup of cleanups.splice(0)) cleanup();
    });
    afterAll(async () => {
      await handle?.close();
    });

    const servicesOf = async (mailbox: MailboxRef) =>
      (
        await handle.db
          .select({ services: mailboxes.services })
          .from(mailboxes)
          .where(eq(mailboxes.id, mailbox.id))
      )[0]?.services;

    it('sets services, keeps mail, bumps the mailbox and calls hooks in the transaction', async () => {
      const mailbox = await addMailbox(handle, identity);
      expect(await servicesOf(mailbox)).toEqual(['mail']);
      const seen: ServicesChange[] = [];
      // The linking services hook, the one hook every services change goes through.
      const onServicesChanged: ServicesHook = async (tx, change) => {
        seen.push(change);
        // Inside the same transaction: the new value is visible.
        const [row] = await tx
          .select({ services: mailboxes.services })
          .from(mailboxes)
          .where(eq(mailboxes.id, change.mailbox.id));
        expect(row?.services).toEqual([...change.after]);
      };
      const cursor = await latestCursor(handle, identity.organizationId);
      const stored = await handle.db.transaction((tx) =>
        setMailboxServices(tx, mailbox, ['calendar', 'calendar'], {
          actor: 'user:test',
          onServicesChanged,
        }),
      );
      expect(stored).toEqual(['mail', 'calendar']);
      expect(await servicesOf(mailbox)).toEqual(['mail', 'calendar']);
      expect(seen).toEqual([
        { mailbox, before: ['mail'], after: ['mail', 'calendar'], reason: 'user' },
      ]);
      const after = await changesSince(handle, identity.organizationId, cursor, [
        { type: 'mailbox', id: mailbox.id },
      ]);
      expect(after.changes.some((c) => c.entity === 'mailbox' && c.entityId === mailbox.id)).toBe(
        true,
      );

      // Unchanged: nothing written, no hook.
      const again = await handle.db.transaction((tx) =>
        setMailboxServices(tx, mailbox, ['mail', 'calendar'], { onServicesChanged }),
      );
      expect(again).toEqual(['mail', 'calendar']);
      expect(seen).toHaveLength(1);

      // Off again, with the caller's reason.
      await handle.db.transaction((tx) =>
        setMailboxServices(tx, mailbox, ['mail'], {
          onServicesChanged,
          reason: 'scope_missing',
        }),
      );
      expect(await servicesOf(mailbox)).toEqual(['mail']);
      expect(seen[1]).toMatchObject({
        before: ['mail', 'calendar'],
        after: ['mail'],
        reason: 'scope_missing',
      });
    });

    it('answers null for a mailbox of another organization', async () => {
      const mailbox = await addMailbox(handle, identity);
      const other = { ...mailbox, organizationId: 'org_01h00000000000000000000zzz' as never };
      const stored = await handle.db.transaction((tx) =>
        setMailboxServices(tx, other, ['mail', 'calendar']),
      );
      expect(stored).toBeNull();
      expect(await servicesOf(mailbox)).toEqual(['mail']);
    });

    it('runs purge hooks after mail rows, resumes them, then deletes the mailbox', async () => {
      const mailbox = await addMailbox(handle, identity);
      await handle.db.transaction((tx) =>
        upsertMessages(tx, mailbox, [message({ providerMessageId: 'purge-1' })]),
      );
      await handle.db.transaction((tx) => setMailboxStatus(tx, mailbox, 'removing'));
      const calls: Array<{ messages: number; mailbox: boolean }> = [];
      let remaining = 2;
      cleanups.push(
        registerMailboxPurgeHook(async (context: MailboxPurgeContext) => {
          expect(context.mailbox).toEqual(mailbox);
          expect(context.batchSize).toBe(100);
          const rows = await context.db
            .select({ id: messages.id })
            .from(messages)
            .where(eq(messages.mailboxId, mailbox.id));
          const box = await context.db
            .select({ id: mailboxes.id })
            .from(mailboxes)
            .where(eq(mailboxes.id, mailbox.id));
          calls.push({ messages: rows.length, mailbox: box.length === 1 });
          remaining -= 1;
          return remaining <= 0;
        }),
      );
      const purge = () => purgeMailbox(handle.db, mailbox.id, { credentials: noCredentials });

      // First run: mail's rows go first; the hook is not done, so the mailbox stays.
      expect(await purge()).toBe(false);
      expect(calls).toEqual([{ messages: 0, mailbox: true }]);
      expect(
        await handle.db.select().from(messages).where(eq(messages.mailboxId, mailbox.id)),
      ).toHaveLength(0);
      expect(await servicesOf(mailbox)).toEqual(['mail']);

      // Second run: the hook finishes, then the mailbox goes.
      expect(await purge()).toBe(true);
      expect(calls).toEqual([
        { messages: 0, mailbox: true },
        { messages: 0, mailbox: true },
      ]);
      expect(await servicesOf(mailbox)).toBeUndefined();
    });

    it('logs a throwing purge hook and still deletes mail and the mailbox', async () => {
      const mailbox = await addMailbox(handle, identity);
      await handle.db.transaction((tx) =>
        upsertMessages(tx, mailbox, [message({ providerMessageId: 'purge-throw' })]),
      );
      await handle.db.transaction((tx) => setMailboxStatus(tx, mailbox, 'removing'));
      let after = 0;
      cleanups.push(
        registerMailboxPurgeHook(() => Promise.reject(new TypeError('calendar bug'))),
        registerMailboxPurgeHook(() => {
          after += 1;
          return Promise.resolve(true);
        }),
      );
      const warnings: object[] = [];
      expect(
        await purgeMailbox(handle.db, mailbox.id, {
          credentials: noCredentials,
          log: { warn: (obj) => warnings.push(obj) },
        }),
      ).toBe(true);
      expect(warnings).toEqual([{ mailboxId: mailbox.id, error: 'TypeError' }]);
      // Later hooks still run.
      expect(after).toBe(1);
      expect(
        await handle.db.select().from(messages).where(eq(messages.mailboxId, mailbox.id)),
      ).toHaveLength(0);
      expect(await servicesOf(mailbox)).toBeUndefined();
    });

    /** Stores a batch as the sync engine does: upsert, then the ingest hooks. */
    async function deliver(mailbox: MailboxRef, batch: ProviderMessage[]) {
      await handle.db.transaction(async (tx) => {
        const result = await upsertMessages(tx, mailbox, batch, { incremental: true });
        await afterMessagesStored(tx, mailbox, {
          messages: batch,
          messageIds: result.messageIds,
          insertedIds: result.insertedIds,
          incremental: true,
        });
      });
    }

    const methodOf = async (mailbox: MailboxRef, providerMessageId: string) =>
      (
        await handle.db
          .select({ calendarMethod: messages.calendarMethod })
          .from(messages)
          .where(
            and(
              eq(messages.mailboxId, mailbox.id),
              eq(messages.providerMessageId, providerMessageId),
            ),
          )
      )[0]?.calendarMethod;

    it('stores calendar_method at ingest; an adapter without capture keeps it', async () => {
      const mailbox = await addMailbox(handle, identity, { address: 'me@example.com' });
      const part: ProviderCalendarPart = {
        kind: 'part',
        attachment: attachment({ filename: '', mimeType: 'text/calendar', providerRef: 'p-1' }),
      };
      const invite = message({ providerMessageId: 'inv-1', calendarMethod: 'REQUEST' });
      await deliver(mailbox, [{ ...invite, calendarPart: part }]);
      expect(await methodOf(mailbox, 'inv-1')).toBe('REQUEST');
      // Re-synced by an adapter that does not capture invitations: kept.
      const { calendarMethod: _omit, ...uncaptured } = invite;
      await deliver(mailbox, [{ ...uncaptured, unread: true }]);
      expect(await methodOf(mailbox, 'inv-1')).toBe('REQUEST');
      // A capturing adapter that finds an update to CANCEL, then none.
      await deliver(mailbox, [{ ...invite, calendarMethod: 'CANCEL' }]);
      expect(await methodOf(mailbox, 'inv-1')).toBe('CANCEL');
      await deliver(mailbox, [{ ...invite, calendarMethod: null }]);
      expect(await methodOf(mailbox, 'inv-1')).toBeNull();
      // Plain mail: null.
      await deliver(mailbox, [message({ providerMessageId: 'plain-1' })]);
      expect(await methodOf(mailbox, 'plain-1')).toBeNull();
    });

    it('serves calendarMethod on thread messages', async () => {
      const app = (await createMailApp(handle)).app;
      try {
        const mailbox = await addMailbox(handle, identity, { address: 'me@example.com' });
        await deliver(mailbox, [
          message({
            providerMessageId: 'inv-2',
            providerThreadId: 't-inv-2',
            calendarMethod: 'REQUEST',
          }),
        ]);
        const [row] = await handle.db
          .select({ threadId: messages.threadId })
          .from(messages)
          .where(and(eq(messages.mailboxId, mailbox.id), eq(messages.providerMessageId, 'inv-2')));
        const response = await getJson<{ messages: Array<{ calendarMethod?: string | null }> }>(
          app,
          `/v1/mail/threads/${row!.threadId}`,
        );
        expect(response.status).toBe(200);
        expect(response.body.messages[0]?.calendarMethod).toBe('REQUEST');
      } finally {
        await app.close();
      }
    });

    it('calls registered ingest handlers after mail, with the invitation fields', async () => {
      const mailbox = await addMailbox(handle, identity, { address: 'me@example.com' });
      const inbound: IngestEvent[] = [];
      const sent: IngestEvent[] = [];
      const handler: IngestHandler = (_tx, event) => {
        inbound.push(event);
        return Promise.resolve();
      };
      const errors: unknown[] = [];
      const onError = (error: unknown) => {
        errors.push(error);
      };
      cleanups.push(registerIngestHandler('inbound', handler, { onError }));
      // The same function twice is one handler.
      cleanups.push(registerIngestHandler('inbound', handler, { onError }));
      cleanups.push(
        registerIngestHandler(
          'syncedSent',
          (_tx, event) => {
            sent.push(event);
            return Promise.resolve();
          },
          { onError },
        ),
      );
      const part: ProviderCalendarPart = {
        kind: 'graph_event_message',
        meetingMessageType: 'meetingRequest',
      };
      await deliver(mailbox, [
        {
          ...message({ providerMessageId: 'inv-3', calendarMethod: 'REQUEST' }),
          calendarPart: part,
        },
        message({ providerMessageId: 'plain-3' }),
      ]);
      expect(inbound).toHaveLength(1);
      expect(sent).toHaveLength(0);
      expect(inbound[0]!.mailbox).toEqual(mailbox);
      const byId = new Map(inbound[0]!.messages.map((m) => [m.providerMessageId, m]));
      expect(byId.get('inv-3')).toMatchObject({ calendarMethod: 'REQUEST', calendarPart: part });
      expect(byId.get('plain-3')).toMatchObject({ calendarMethod: null, calendarPart: null });

      // An already stored message is not ingested again; nor is an empty event delivered.
      await deliver(mailbox, [message({ providerMessageId: 'inv-3', calendarMethod: 'REQUEST' })]);
      expect(inbound).toHaveLength(1);

      expect(errors).toEqual([]);

      // A failing handler rolls back only its own writes and is reported; mail's batch commits
      // and the other handlers still run.
      cleanups.push(
        registerIngestHandler(
          'inbound',
          async (tx, event) => {
            await tx
              .update(messages)
              .set({ subject: 'written by a broken handler' })
              .where(eq(messages.id, event.messages[0]!.messageId));
            throw new Error('handler failed');
          },
          { onError },
        ),
      );
      await deliver(mailbox, [message({ providerMessageId: 'inv-4', calendarMethod: 'CANCEL' })]);
      expect(errors).toHaveLength(1);
      expect((errors[0] as Error).message).toBe('handler failed');
      expect(inbound).toHaveLength(2);
      expect(await methodOf(mailbox, 'inv-4')).toBe('CANCEL');
      const [stored] = await handle.db
        .select({ subject: messages.subject })
        .from(messages)
        .where(and(eq(messages.mailboxId, mailbox.id), eq(messages.providerMessageId, 'inv-4')));
      expect(stored?.subject).toBe('Subject inv-4');
    });

    it('stops before a hook when the run is out of time, and unregisters', async () => {
      const mailbox = await addMailbox(handle, identity);
      await handle.db.transaction((tx) => setMailboxStatus(tx, mailbox, 'removing'));
      let calls = 0;
      const unregister = registerMailboxPurgeHook(() => {
        calls += 1;
        return Promise.resolve(true);
      });
      cleanups.push(unregister);
      expect(
        await purgeMailbox(handle.db, mailbox.id, { credentials: noCredentials, deadline: 0 }),
      ).toBe(false);
      expect(calls).toBe(0);
      unregister();
      expect(await purgeMailbox(handle.db, mailbox.id, { credentials: noCredentials })).toBe(true);
      expect(calls).toBe(0);
    });
  });
}
