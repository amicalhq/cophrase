// SPDX-License-Identifier: AGPL-3.0-only

// Per-user settings: one `user_setting` feed entity per key (scope `user`, entity id = key) and
// the `settings.update` command. Unset keys have no row; clients fill in the contract defaults.
//
// Keys that belong to the person rather than a workspace (`HOME_SETTING_KEYS`: appearance,
// layout, notifications, ...) live in their home workspace (`personal_workspaces`): the command
// writes them there whatever workspace the request names, records the change in the home's feed
// and signals the home's clients; a workspace's feed serves them only in the home. The other
// keys stay per workspace. A person without a home (none made yet) keeps every key where the
// request is. `homeSettings` reads a home key for server code (mail registers it as its home
// settings reader at composition). Only a person (a browser or client session, the local
// identity) writes a home key from another workspace's request; a token or MCP grant there is
// refused (`forbidden` / `home_setting`), as is a suspended home. Writing and reading another workspace than the request's is
// by design, so this file is on the workspace scoping check's reviewed allow list.
import {
  HOME_SETTING_KEYS,
  SETTINGS_COMMANDS,
  SETTINGS_ENTITIES,
  UpdateUserSettingPayload,
  USER_SETTINGS,
  UserSetting,
  defaultUserSetting,
  isHomeSettingKey,
  type HomeSettingKey,
  type UserSettingKey,
  type UserSettingValue,
} from '@cophrase/contracts';
import {
  appendChanges,
  organizationScope,
  trustedScope,
  userSettings,
  type Executor,
  type ScopeOrganizationId,
  personalWorkspaceOf,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { asc, eq, gt, notInArray, sql } from 'drizzle-orm';
import { isPersonCaller, requirePersonCaller } from '../../api-scopes.ts';
import { ServerError } from '../../errors.ts';
import { assertWorkspaceUsable } from '../../workspace-policy.ts';
import {
  defineCommand,
  defineEntity,
  type CommandChange,
  type SnapshotPage,
} from '../../module.ts';

type SettingRow = typeof userSettings.$inferSelect;

export function toUserSetting(row: SettingRow): UserSetting {
  return {
    key: row.key as UserSettingKey,
    userId: row.userId,
    value: row.value,
    revision: row.revision,
  };
}

/** Rows with a key this build does not know (a key/value this build does not know) stay out of the feed. */
const isKnownKey = (key: string): key is UserSettingKey => key in USER_SETTINGS;

/** The person's home workspace, where their home-kept settings and views live; null without. */
export async function homeOf(db: Executor, userId: Id<'usr'>): Promise<ScopeOrganizationId | null> {
  const home = await personalWorkspaceOf(db, userId);
  // The server's own record of whose home a workspace is (never a request's value).
  return home ? trustedScope(home) : null;
}

/**
 * A person's value of a home key, read in their home with defaults filled in (an unreadable
 * stored value counts as unset; so does having no home).
 */
export async function homeSettings<K extends HomeSettingKey>(
  db: Executor,
  userId: Id<'usr'>,
  key: K,
): Promise<UserSettingValue<K>> {
  const home = await homeOf(db, userId);
  if (!home) return defaultUserSetting(key);
  const [row] = await db
    .select({ value: userSettings.value })
    .from(userSettings)
    .where(
      organizationScope(home).where(
        userSettings,
        eq(userSettings.userId, userId),
        eq(userSettings.key, key),
      ),
    );
  const parsed = USER_SETTINGS[key].safeParse(row?.value ?? {});
  return (parsed.success ? parsed.data : defaultUserSetting(key)) as UserSettingValue<K>;
}

/** What mail's `registerHomeSettings` takes: home keys and the home, read as above. */
export const homeSettingsReader = { setting: homeSettings, home: homeOf };

/** Clients of a workspace whose feed a command wrote outside the request's workspace. */
export type SettingsNotify = (organizationId: Id<'org'>, seq: string) => void;

/**
 * `settings.update {key, value}` replaces one key's whole value, validated by that key's
 * schema (defaults filled in). Last write wins per key. Writing the value a key already holds
 * changes nothing: no revision bump, no feed change. Home keys go to the person's home (above);
 * `notify` signals the home's clients after the commit when that is not the request's workspace.
 */
export function createUpdateUserSetting(notify: () => SettingsNotify | undefined) {
  const elsewhere = new WeakMap<object, { organizationId: Id<'org'>; seq: string }>();
  return defineCommand({
    type: SETTINGS_COMMANDS.update,
    apiScope: 'settings',
    payload: UpdateUserSettingPayload,
    async handle(ctx, payload, tx) {
      // AI settings decide the models mail goes to, the approval policy AI acts under and the
      // data-sharing acknowledgement: a person's choice, never a token's.
      if (payload.key === 'ai') requirePersonCaller(ctx);
      const home = isHomeSettingKey(payload.key) ? await homeOf(tx, ctx.userId) : null;
      const target: ScopeOrganizationId = home ?? ctx.organizationId;
      if (target !== ctx.organizationId) {
        // Writing the home from another workspace's request: only a person may (a personal
        // access token or an MCP grant acts in its own workspace only, whatever its scopes),
        // and only while the home itself is usable.
        if (!isPersonCaller(ctx)) {
          throw new ServerError('forbidden', 'This setting is kept in your home workspace', {
            reason: 'home_setting',
          });
        }
        await assertWorkspaceUsable(tx, target);
      }
      const [written] = await tx
        .insert(userSettings)
        .values(
          organizationScope(target).values({
            userId: ctx.userId,
            key: payload.key,
            value: payload.value,
            revision: 1,
          }),
        )
        .onConflictDoUpdate({
          target: [userSettings.organizationId, userSettings.userId, userSettings.key],
          set: {
            value: payload.value,
            revision: sql`${userSettings.revision} + 1`,
            updatedAt: sql`now()`,
          },
          setWhere: sql`${userSettings.value} is distinct from excluded.value`,
        })
        .returning();
      if (!written) {
        const [current] = await tx
          .select()
          .from(userSettings)
          .where(
            organizationScope(target).where(
              userSettings,
              eq(userSettings.userId, ctx.userId),
              eq(userSettings.key, payload.key),
            ),
          );
        return toUserSetting(current!);
      }
      const setting = toUserSetting(written);
      const change: CommandChange = {
        scopeType: 'user',
        scopeId: ctx.userId,
        entity: SETTINGS_ENTITIES.userSetting,
        entityId: setting.key,
        op: 'upsert',
        revision: setting.revision,
        data: setting,
      };
      if (target === ctx.organizationId) {
        ctx.recordChange(change);
        return setting;
      }
      // The home's feed, under this command's id.
      const [seq] = await appendChanges(tx, target, [
        { ...change, commandId: ctx.commandId, actor: ctx.actor },
      ]);
      const result = { ...setting };
      if (seq) elsewhere.set(result, { organizationId: target, seq });
      return result;
    },
    afterCommit(_ctx, _payload, result) {
      const written = result && typeof result === 'object' ? elsewhere.get(result) : undefined;
      if (written) notify()?.(written.organizationId, written.seq);
    },
  });
}

/** The command without home signalling (tests that compose it alone). */
export const updateUserSetting = createUpdateUserSetting(() => undefined);

export const userSettingEntity = defineEntity({
  name: SETTINGS_ENTITIES.userSetting,
  schema: UserSetting,
  async read(ctx, scope, cursor, limit, tx): Promise<SnapshotPage> {
    // Only the caller's own user scope holds settings.
    if (scope.type !== 'user' || scope.id !== ctx.userId) return { rows: [], hasMore: false };
    // Home keys are served only in the home's feed.
    const home = await homeOf(tx, ctx.userId);
    const elsewhere = home !== null && home !== ctx.organizationId;
    const rows = await tx
      .select()
      .from(userSettings)
      .where(
        organizationScope(ctx.organizationId).where(
          userSettings,
          eq(userSettings.userId, ctx.userId),
          cursor ? gt(userSettings.key, cursor) : undefined,
          elsewhere ? notInArray(userSettings.key, [...HOME_SETTING_KEYS]) : undefined,
        ),
      )
      .orderBy(asc(userSettings.key))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const kept = (hasMore ? rows.slice(0, limit) : rows).filter((row) => isKnownKey(row.key));
    return {
      rows: kept.map((row) => ({
        entityId: row.key,
        revision: row.revision,
        data: toUserSetting(row),
      })),
      ...(hasMore ? { cursor: rows[limit - 1]!.key } : {}),
      hasMore,
    };
  },
});
