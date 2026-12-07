// SPDX-License-Identifier: AGPL-3.0-only

// The notification hook seam: without a module implementing it nothing is queued; with one,
// `created` runs only after the creating transaction committed (never for a rolled-back row),
// `claimed` carries the claim's `active`, a dismissal is `cleared`, and ending a session is
// `sessionEnded`. A thread read or archived clears every notification whose data carries its
// `threadId`, of a built-in kind or of a kind a module adds.
import { NOTIFICATION_COMMANDS } from '@cophrase/contracts';
import { jobs, type DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createJobRunner } from '../src/jobs.ts';
import { defineModule } from '../src/module.ts';
import {
  NOTIFICATION_HOOKS_JOB,
  notificationHooksInstalled,
  type NotificationClaimEvent,
  type NotificationHook,
  queueThreadNotificationsCleared,
} from '../src/notification-hooks.ts';
import {
  createNotification,
  createNotificationIn,
  platformModule,
} from '../src/modules/platform/index.ts';
import {
  DEMO_MODULES,
  DRIVERS,
  createTestApp,
  createIdentity,
  createTestDatabase,
  sendCommand,
} from './helpers.ts';

const newMail = () =>
  ({
    kind: 'new_mail',
    mailboxId: newId('mbx'),
    threadId: newId('thr'),
    senderName: 'Ada',
    subject: 'Hello',
  }) as const;

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`notification hooks on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    const heard = {
      created: [] as string[],
      claimed: [] as NotificationClaimEvent[],
      cleared: [] as string[],
      sessionEnded: [] as string[],
    };
    let failCreated = false;
    const hook: NotificationHook = {
      created: (rows) => {
        if (failCreated) {
          failCreated = false;
          return Promise.reject(new Error('created failed'));
        }
        heard.created.push(...rows.map((row) => row.id));
        return Promise.resolve();
      },
      claimed: (event) => {
        heard.claimed.push(event);
        return Promise.resolve();
      },
      cleared: (rows) => {
        heard.cleared.push(...rows.map((row) => row.id));
        return Promise.resolve();
      },
      sessionEnded: (sessionId) => {
        heard.sessionEnded.push(sessionId);
        return Promise.reject(new Error('a failing hook never fails the caller'));
      },
    };
    const listener = defineModule({ id: 'hook-listener', notificationHook: hook });
    const hookJobs = () =>
      handle.db.select().from(jobs).where(eq(jobs.kind, NOTIFICATION_HOOKS_JOB));

    beforeAll(async () => {
      handle = await createTestDatabase(driver);
    });
    afterAll(async () => {
      await handle?.close();
    });
    beforeEach(async () => {
      await handle.db.delete(jobs);
      for (const list of Object.values(heard)) list.length = 0;
    });

    it('queues nothing without a hook', async () => {
      const { app, identity } = await createTestApp(handle);
      expect(notificationHooksInstalled()).toBe(false);
      await createNotification(handle.db, {
        organizationId: identity.organizationId,
        userId: identity.userId,
        data: newMail(),
      });
      expect(await hookJobs()).toEqual([]);
      await app.close();
    });

    it('tells the hook after commit, with the claim’s activity, dismissals and ended sessions', async () => {
      const { app, identity } = await createTestApp(handle, {
        modules: [...DEMO_MODULES, listener],
      });
      const runner = createJobRunner({ db: handle.db, jobs: { ...platformModule.jobs } });
      const input = {
        organizationId: identity.organizationId,
        userId: identity.userId,
        data: newMail(),
      };
      await expect(
        handle.db.transaction(async (tx) => {
          await createNotificationIn(tx, input);
          throw new Error('rolled back');
        }),
      ).rejects.toThrow('rolled back');
      const { notification } = await createNotification(handle.db, input);
      expect(heard.created).toEqual([]);
      await runner.drain();
      expect(heard.created).toEqual([notification.id]);

      const claimed = await sendCommand(app, NOTIFICATION_COMMANDS.claim, {
        ids: [notification.id],
        deviceId: 'desktop-device-1',
        active: true,
      });
      expect(claimed.body.status).toBe('applied');
      await vi.waitFor(() =>
        expect(heard.claimed).toEqual([
          {
            notificationId: notification.id,
            userId: identity.userId,
            deviceId: 'desktop-device-1',
            active: true,
          },
        ]),
      );
      await sendCommand(app, NOTIFICATION_COMMANDS.dismiss, { ids: [notification.id] });
      await vi.waitFor(() => expect(heard.cleared).toEqual([notification.id]));

      // A hook failing in the job makes the job retry (it is not marked done).
      failCreated = true;
      await createNotification(handle.db, input);
      await runner.drain();
      const [retried] = (await hookJobs()).filter((job) => job.status !== 'succeeded');
      expect(retried).toMatchObject({ status: 'queued', attempts: 1 });

      const sessionId = newId('ses');
      app.cophrase.closeSessionStreams([sessionId]);
      await vi.waitFor(() => expect(heard.sessionEnded).toEqual([sessionId]));
      await app.close();
      expect(notificationHooksInstalled()).toBe(false);
    });

    it('clears the notifications of a thread by the thread id in their data, whatever the kind', async () => {
      const { app, identity } = await createTestApp(handle, {
        modules: [...DEMO_MODULES, listener],
      });
      const runner = createJobRunner({ db: handle.db, jobs: { ...platformModule.jobs } });
      const threadId = newId('thr');
      const create = (data: Parameters<typeof createNotification>[1]['data']) =>
        createNotification(handle.db, {
          organizationId: identity.organizationId,
          userId: identity.userId,
          data,
        });
      const mail = await create({ ...newMail(), threadId });
      const added = await create({ kind: 'reports.ready', threadId, reportId: 'r1' });
      await create({ kind: 'reports.ready', threadId: newId('thr'), reportId: 'r2' });
      await create({ kind: 'reports.done', reportId: 'r3' });
      await create({ kind: 'check_in', count: 1, checkpoint: 'c1' });
      await create({ kind: 'reports.ready', threadId: null, reportId: 'r4' });
      // Another workspace's row naming the same thread is not this workspace's to clear.
      const other = await createIdentity(handle);
      await createNotification(handle.db, {
        organizationId: other.organizationId,
        userId: other.userId,
        data: { kind: 'reports.ready', threadId, reportId: 'r5' },
      });
      await runner.drain();

      await handle.db.transaction((tx) =>
        queueThreadNotificationsCleared(tx, identity.organizationId, [threadId]),
      );
      await runner.drain();
      expect(heard.cleared.sort()).toEqual([mail.notification.id, added.notification.id].sort());
      await app.close();
    });
  });
}
