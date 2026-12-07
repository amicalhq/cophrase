// SPDX-License-Identifier: AGPL-3.0-only

// A person in a workspace other than their home: home-kept settings and views are written to and
// read from the home whatever workspace the request names, and the home's clients are signalled.
import {
  MAIL_COMMANDS,
  SETTINGS_COMMANDS,
  type CommandResponse,
  type ServerEvent,
} from '@cophrase/contracts';
import {
  personalWorkspaces,
  userSettings,
  type DatabaseHandle,
  members,
  organizations,
  type LocalIdentity,
} from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { homeSettings, homeSettingsReader } from '@cophrase/server';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { views } from '../src/schema.ts';
import { readUserSetting, registerHomeSettings } from '../src/settings.ts';
import { DRIVERS, createMailApp, createMailDatabase } from './helpers.ts';

type App = { app: FastifyInstance; identity: LocalIdentity };

const quietHours = { start: '22:00', end: '07:00', timeZone: 'Europe/Berlin' };

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(
    `writes and reads from another workspace on ${driver.name}`,
    () => {
      let handle: DatabaseHandle;
      let inHome: App;
      let inTeam: App;
      let userId: Id<'usr'>;
      let home: Id<'org'>;
      const team = newId('org');
      let unregister: () => void;

      async function command(app: FastifyInstance, type: string, payload: object) {
        const response = await app.inject({
          method: 'POST',
          url: '/v1/commands',
          payload: { id: newId('cmd'), type, payload },
        });
        return response.json<CommandResponse>();
      }

      const rowsOf = async (organizationId: Id<'org'>) =>
        new Map(
          (
            await handle.db
              .select()
              .from(userSettings)
              .where(
                and(
                  eq(userSettings.organizationId, organizationId),
                  eq(userSettings.userId, userId),
                ),
              )
          ).map((row) => [row.key, row]),
        );

      beforeAll(async () => {
        handle = await createMailDatabase(driver);
        inHome = await createMailApp(handle);
        userId = inHome.identity.userId;
        home = inHome.identity.organizationId;
        await handle.db.insert(personalWorkspaces).values({ userId, organizationId: home });
        await handle.db
          .insert(organizations)
          .values({ id: team, name: 'Team', slug: team, createdAt: new Date() });
        await handle.db.insert(members).values({
          id: newId('mem'),
          organizationId: team,
          userId,
          role: 'member',
          createdAt: new Date(),
        });
        inTeam = await createMailApp(handle, {}, { userId, organizationId: team });
        unregister = registerHomeSettings(homeSettingsReader);
      });

      afterAll(async () => {
        unregister?.();
        await inHome?.app.close();
        await inTeam?.app.close();
        await handle?.close();
      });

      it('keeps a home key written from another workspace in the home, and signals it', async () => {
        const events: ServerEvent[] = [];
        const stop = inTeam.app.cophrase.events.subscribe(home, (event) => events.push(event), {
          userId,
        });
        try {
          const written = await command(inTeam.app, SETTINGS_COMMANDS.update, {
            key: 'notifications',
            value: { enabled: false, showContent: true, quietHours, mailboxes: {} },
          });
          expect(written.status, JSON.stringify(written)).toBe('applied');
          expect((await rowsOf(home)).get('notifications')!.value).toMatchObject({
            enabled: false,
            quietHours,
          });
          expect([...(await rowsOf(team)).keys()]).toEqual([]);
          expect(events.some((event) => event.type === 'changes')).toBe(true);
        } finally {
          stop();
        }
        expect((await homeSettings(handle.db, userId, 'notifications')).quietHours).toEqual(
          quietHours,
        );
        expect(
          (await readUserSetting(handle.db, { userId, organizationId: team }, 'notifications'))
            .quietHours,
        ).toEqual(quietHours);
        const response = await inHome.app.inject({
          method: 'GET',
          url: `/v1/snapshot?entity=user_setting&scopeType=user&scopeId=${userId}`,
        });
        expect(response.statusCode, response.body).toBe(200);
        const rows = response.json<{ rows: { entityId: string }[] }>().rows;
        expect(rows.map((row) => row.entityId)).toEqual(['notifications']);
      });

      it('reads a home key in the home only', async () => {
        await handle.db.insert(userSettings).values({
          organizationId: team,
          userId,
          key: 'appearance',
          value: { themeMode: 'dark' },
        });
        expect(await homeSettings(handle.db, userId, 'appearance')).toEqual(
          await homeSettings(handle.db, newId('usr'), 'appearance'),
        );
        for (const app of [inHome.app, inTeam.app]) {
          const response = await app.inject({
            method: 'GET',
            url: `/v1/snapshot?entity=user_setting&scopeType=user&scopeId=${userId}`,
          });
          const rows = response.json<{ rows: { entityId: string }[] }>().rows;
          expect(rows.map((row) => row.entityId)).not.toContain('appearance');
        }
      });

      it('keeps a view written from another workspace in the home, and signals it', async () => {
        const events: ServerEvent[] = [];
        const stop = inTeam.app.cophrase.events.subscribe(home, (event) => events.push(event), {
          userId,
        });
        try {
          const id = newId('vw');
          const created = await command(inTeam.app, MAIL_COMMANDS.createView, {
            id,
            name: 'Made in the team',
            query: { raw: '', clauses: [] },
          });
          expect(created.status, JSON.stringify(created)).toBe('applied');
          const [row] = await handle.db.select().from(views).where(eq(views.id, id));
          expect(row).toMatchObject({ organizationId: home, name: 'Made in the team' });
          expect(events.some((event) => event.type === 'changes')).toBe(true);
          events.length = 0;
          const renamed = await command(inTeam.app, MAIL_COMMANDS.updateView, {
            id,
            name: 'Renamed',
          });
          expect(renamed.status, JSON.stringify(renamed)).toBe('applied');
          expect(events.some((event) => event.type === 'changes')).toBe(true);
        } finally {
          stop();
        }
      });
    },
  );
}
