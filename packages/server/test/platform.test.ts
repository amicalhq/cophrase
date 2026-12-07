// SPDX-License-Identifier: AGPL-3.0-only

// Platform module: user settings and notifications over the real server, on PGlite and
// Postgres (when TEST_DATABASE_URL is set).
import {
  NOTIFICATION_COMMANDS,
  NOTIFICATION_ENTITIES,
  SETTINGS_COMMANDS,
  SETTINGS_ENTITIES,
  USER_SETTINGS,
  defaultUserSetting,
  type ChangesResponse,
  type SnapshotResponse,
} from '@cophrase/contracts';
import { notifications, type DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  NOTIFICATION_MAX_PER_USER,
  createNotification,
  pruneNotifications,
} from '../src/modules/platform/index.ts';
import {
  DRIVERS,
  createIdentity,
  createTestApp,
  createTestDatabase,
  getJson,
  sendCommand,
  type TestApp,
} from './helpers.ts';

interface LooseResponse {
  status?: string;
  result?: unknown;
  seq?: string;
  code?: string;
}

/** `sendCommand` with the response typed loosely, so tests can read `result` and `seq`. */
async function cmd(...args: Parameters<typeof sendCommand>) {
  const { status, body } = await sendCommand(...args);
  return { status, body: body as LooseResponse };
}

const newMail = (subject = 'Hello') =>
  ({
    kind: 'new_mail',
    mailboxId: newId('mbx'),
    threadId: newId('thr'),
    senderName: 'Ada',
    subject,
  }) as const;

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`platform module on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let alice: TestApp;
    let bob: TestApp;

    beforeAll(async () => {
      handle = await createTestDatabase(driver);
      alice = await createTestApp(handle);
      const other = await createIdentity(handle, { organizationId: alice.identity.organizationId });
      bob = await createTestApp(handle, { identity: other });
    });
    afterAll(async () => {
      await alice?.app.close();
      await bob?.app.close();
      await handle?.close();
    });

    const snapshot = async (t: TestApp, entity: string, scopeId = t.identity.userId) =>
      getJson<SnapshotResponse>(
        t.app,
        `/v1/snapshot?entity=${entity}&scopeType=user&scopeId=${scopeId}`,
      );
    const feed = async (t: TestApp, entity: string) =>
      (await getJson<ChangesResponse>(t.app, `/v1/changes?cursor=0&limit=1000&entity=${entity}`))
        .body.changes;

    describe('user settings', () => {
      it('validates each key against its contract schema', async () => {
        const bad = await cmd(alice.app, SETTINGS_COMMANDS.update, {
          key: 'appearance',
          value: { themeMode: 'purple' },
        });
        expect(bad.status).toBe(400);
        const unknown = await cmd(alice.app, SETTINGS_COMMANDS.update, {
          key: 'nope',
          value: {},
        });
        expect(unknown.status).toBe(400);
        const extra = await cmd(alice.app, SETTINGS_COMMANDS.update, {
          key: 'screener',
          value: { enabledAt: null },
          other: 1,
        });
        expect(extra.status).toBe(400);
        // Shortcut overrides must use known actions and valid bindings.
        const shortcut = await cmd(alice.app, SETTINGS_COMMANDS.update, {
          key: 'shortcuts',
          value: { preset: 'cophrase', overrides: { not_an_action: ['x'] } },
        });
        expect(shortcut.status).toBe(400);
      });

      it('stores values with defaults filled in and merges unset keys from the contract', async () => {
        const result = await cmd(alice.app, SETTINGS_COMMANDS.update, {
          key: 'appearance',
          value: { themeMode: 'dark' },
        });
        expect(result.body).toMatchObject({
          status: 'applied',
          result: {
            key: 'appearance',
            revision: 1,
            value: { themeMode: 'dark', density: 'default' },
          },
        });
        const { body } = await snapshot(alice, SETTINGS_ENTITIES.userSetting);
        expect(body.rows.map((row) => row.entityId)).toEqual(['appearance']);
        // Keys never written have no row; the client resolves them to defaults.
        for (const key of Object.keys(USER_SETTINGS) as (keyof typeof USER_SETTINGS)[]) {
          if (key === 'appearance') continue;
          expect(body.rows.find((row) => row.entityId === key)).toBeUndefined();
          expect(defaultUserSetting(key)).toBeDefined();
        }
      });

      it('is last-write-wins per key and ignores a repeat of the stored value', async () => {
        const first = await cmd(alice.app, SETTINGS_COMMANDS.update, {
          key: 'layout',
          value: { showOther: false },
        });
        expect(first.body).toMatchObject({ result: { revision: 1 } });
        const second = await cmd(alice.app, SETTINGS_COMMANDS.update, {
          key: 'layout',
          value: { showOther: true },
        });
        expect(second.body).toMatchObject({ result: { revision: 2, value: { showOther: true } } });
        // The same value again (new command id): no revision bump, no feed change.
        const again = await cmd(alice.app, SETTINGS_COMMANDS.update, {
          key: 'layout',
          value: { showOther: true },
        });
        expect(again.body).toMatchObject({ status: 'applied', result: { revision: 2 } });
        expect(again.body.seq).toBeUndefined();
        const layout = (await feed(alice, SETTINGS_ENTITIES.userSetting)).filter(
          (change) => change.entityId === 'layout',
        );
        expect(layout.map((change) => change.revision)).toEqual([1, 2]);
      });

      it('replays a repeated command id without writing again', async () => {
        const id = newId('cmd');
        const payload = { key: 'screener', value: { enabledAt: '2026-11-03T10:00:00.000Z' } };
        const first = await cmd(alice.app, SETTINGS_COMMANDS.update, payload, { id });
        const replay = await cmd(alice.app, SETTINGS_COMMANDS.update, payload, { id });
        expect(replay.body).toEqual(first.body);
        const changes = (await feed(alice, SETTINGS_ENTITIES.userSetting)).filter(
          (change) => change.entityId === 'screener',
        );
        expect(changes).toHaveLength(1);
      });

      it('serializes concurrent writes to one key to a single winner', async () => {
        await Promise.all(
          ['light', 'dark', 'system', 'light', 'dark', 'system'].map((themeMode) =>
            cmd(alice.app, SETTINGS_COMMANDS.update, {
              key: 'appearance',
              value: { themeMode },
            }),
          ),
        );
        const { body } = await snapshot(alice, SETTINGS_ENTITIES.userSetting);
        const row = body.rows.find((r) => r.entityId === 'appearance')!;
        const changes = (await feed(alice, SETTINGS_ENTITIES.userSetting)).filter(
          (c) => c.entityId === 'appearance',
        );
        expect(changes.at(-1)!.revision).toBe(row.revision);
        expect((changes.at(-1)!.data as { value: unknown }).value).toEqual(
          (row.data as { value: unknown }).value,
        );
      });

      it('delivers only to the owner', async () => {
        expect((await feed(bob, SETTINGS_ENTITIES.userSetting)).length).toBe(0);
        expect((await snapshot(bob, SETTINGS_ENTITIES.userSetting)).body.rows).toEqual([]);
        // Another user's scope is not readable at all.
        const foreign = await snapshot(bob, SETTINGS_ENTITIES.userSetting, alice.identity.userId);
        expect(foreign.status).toBe(403);
        // Bob's own write does not appear for alice.
        await cmd(bob.app, SETTINGS_COMMANDS.update, {
          key: 'appearance',
          value: { themeMode: 'light' },
        });
        const aliceRows = (await snapshot(alice, SETTINGS_ENTITIES.userSetting)).body.rows;
        expect(
          (aliceRows.find((r) => r.entityId === 'appearance')!.data as { userId: string }).userId,
        ).toBe(alice.identity.userId);
        expect(
          (await feed(alice, SETTINGS_ENTITIES.userSetting)).every(
            (c) => (c.data as { userId?: string }).userId === alice.identity.userId,
          ),
        ).toBe(true);
      });
    });

    describe('notifications', () => {
      const create = (t: TestApp, data = newMail(), id?: Id<'ntf'>) =>
        createNotification(handle.db, {
          organizationId: t.identity.organizationId,
          userId: t.identity.userId,
          data,
          ...(id ? { id } : {}),
        });

      it('creates a row that reaches the owner through snapshot and feed only', async () => {
        const { notification, seq, created } = await create(alice);
        expect(created).toBe(true);
        expect(seq).toBeDefined();
        const snap = await snapshot(alice, NOTIFICATION_ENTITIES.notification);
        expect(snap.body.rows.map((r) => r.entityId)).toContain(notification.id);
        const changes = await feed(alice, NOTIFICATION_ENTITIES.notification);
        expect(changes.find((c) => c.entityId === notification.id)).toMatchObject({
          scopeType: 'user',
          scopeId: alice.identity.userId,
          actor: 'system:notifications',
        });
        expect((await snapshot(bob, NOTIFICATION_ENTITIES.notification)).body.rows).toEqual([]);
        expect(
          (await feed(bob, NOTIFICATION_ENTITIES.notification)).find(
            (c) => c.entityId === notification.id,
          ),
        ).toBeUndefined();
      });

      it('is idempotent by caller-chosen id and validates content', async () => {
        const id = newId('ntf');
        const first = await create(alice, newMail('once'), id);
        const second = await create(alice, newMail('twice'), id);
        expect(second.created).toBe(false);
        expect(second.notification).toEqual(first.notification);
        await expect(
          createNotification(handle.db, {
            organizationId: alice.identity.organizationId,
            userId: alice.identity.userId,
            data: { kind: 'new_mail' } as never,
          }),
        ).rejects.toThrow();
      });

      it('lets exactly one of two racing devices claim a row', async () => {
        const { notification } = await create(alice);
        const claim = (deviceId: string) =>
          cmd(alice.app, NOTIFICATION_COMMANDS.claim, { ids: [notification.id], deviceId });
        const [a, b] = await Promise.all([claim('device-web-0001'), claim('device-desktop-1')]);
        const claimed = [a, b].map(
          (r) => (r.body as { result?: { claimed: string[] } }).result?.claimed ?? [],
        );
        expect(claimed.flat()).toEqual([notification.id]);
        const [row] = await handle.db
          .select()
          .from(notifications)
          .where(eq(notifications.id, notification.id));
        expect(row!.revision).toBe(2);
        const winner =
          a.body.result && (a.body.result as { claimed: string[] }).claimed.length
            ? 'device-web-0001'
            : 'device-desktop-1';
        expect(row!.claimedBy).toBe(winner);
        // The same device retrying (new command id) still holds it; the other never does.
        const retry = await claim(winner);
        expect(retry.body).toMatchObject({ result: { claimed: [notification.id] } });
        const loser = await claim(
          winner === 'device-web-0001' ? 'device-desktop-1' : 'device-web-0001',
        );
        expect(loser.body).toMatchObject({ result: { claimed: [] } });
      });

      it('claims many rows at once and skips others and unknown ids', async () => {
        const mine = await create(alice);
        const theirs = await create(bob);
        const result = await cmd(alice.app, NOTIFICATION_COMMANDS.claim, {
          ids: [mine.notification.id, theirs.notification.id, newId('ntf')],
          deviceId: 'device-web-0001',
        });
        expect(result.body).toMatchObject({ result: { claimed: [mine.notification.id] } });
        const [row] = await handle.db
          .select()
          .from(notifications)
          .where(eq(notifications.id, theirs.notification.id));
        expect(row!.claimedBy).toBeNull();
      });

      it('rejects a malformed device id', async () => {
        const { notification } = await create(alice);
        const bad = await cmd(alice.app, NOTIFICATION_COMMANDS.claim, {
          ids: [notification.id],
          deviceId: 'x',
        });
        expect(bad.status).toBe(400);
      });

      it('dismisses, and a dismissed row can no longer be claimed', async () => {
        const { notification } = await create(alice);
        const dismissed = await cmd(alice.app, NOTIFICATION_COMMANDS.dismiss, {
          ids: [notification.id],
        });
        expect(dismissed.body).toMatchObject({ result: { dismissed: [notification.id] } });
        const claim = await cmd(alice.app, NOTIFICATION_COMMANDS.claim, {
          ids: [notification.id],
          deviceId: 'device-web-0001',
        });
        expect(claim.body).toMatchObject({ result: { claimed: [] } });
        const again = await cmd(alice.app, NOTIFICATION_COMMANDS.dismiss, {
          ids: [notification.id],
        });
        expect(again.body).toMatchObject({ result: { dismissed: [] } });
        const last = (await feed(alice, NOTIFICATION_ENTITIES.notification))
          .filter((c) => c.entityId === notification.id)
          .at(-1)!;
        expect((last.data as { dismissedAt: string | null }).dismissedAt).not.toBeNull();
      });

      it("cannot dismiss another user's notification", async () => {
        const { notification } = await create(bob);
        const result = await cmd(alice.app, NOTIFICATION_COMMANDS.dismiss, {
          ids: [notification.id],
        });
        expect(result.body).toMatchObject({ result: { dismissed: [] } });
      });
    });

    describe('pruning', () => {
      it('deletes rows past the age limit and beyond the per-user cap, with feed deletes', async () => {
        const carol = await createIdentity(handle, {
          organizationId: alice.identity.organizationId,
        });
        const carolApp = await createTestApp(handle, { identity: carol });
        try {
          const ids: Id<'ntf'>[] = [];
          for (let i = 0; i < 5; i += 1) {
            const { notification } = await createNotification(handle.db, {
              organizationId: carol.organizationId,
              userId: carol.userId,
              data: newMail(`m${i}`),
            });
            ids.push(notification.id);
          }
          // Age the two oldest past retention.
          await handle.db
            .update(notifications)
            .set({ createdAt: sql`now() - interval '8 days'` })
            .where(
              sql`${notifications.id} in (${sql.join(
                ids.slice(0, 2).map((id) => sql`${id}`),
                sql`, `,
              )})`,
            );
          const aged = await pruneNotifications(handle.db, { batchSize: 1 });
          expect(aged.deleted).toBeGreaterThanOrEqual(2);
          // Cap of 2 keeps the newest two of the remaining three.
          const capped = await pruneNotifications(handle.db, { maxPerUser: 2 });
          expect(capped.deleted).toBeGreaterThanOrEqual(1);
          const left = await snapshot(carolApp, NOTIFICATION_ENTITIES.notification);
          expect(left.body.rows.map((r) => r.entityId)).toEqual(ids.slice(3));
          const deletes = (await feed(carolApp, NOTIFICATION_ENTITIES.notification))
            .filter((c) => c.op === 'delete')
            .map((c) => c.entityId);
          expect(deletes.sort()).toEqual(ids.slice(0, 3));
          expect(NOTIFICATION_MAX_PER_USER).toBe(200);
        } finally {
          await carolApp.app.close();
        }
      });
    });
  });
}
