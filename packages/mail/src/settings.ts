// SPDX-License-Identifier: AGPL-3.0-only

// User settings as mail reads them. Keys that belong to the person rather than a workspace
// (`HOME_SETTING_KEYS`: layout, notifications, home, ...) live in the person's home workspace,
// and so do their saved views. The server registers a reader that finds the home
// (`registerHomeSettings`, once per process, as with `registerIngestHandler`); mail then reads
// those keys, and the views `other` splits by, from the home whatever workspace a request or a
// sync batch is in. Without a registration every key is read in the caller's workspace (single
// mode, and servers that keep everything per workspace).
import {
  defaultUserSetting,
  isHomeSettingKey,
  USER_SETTINGS,
  type HomeSettingKey,
  type UserSettingKey,
  type UserSettingValue,
} from '@cophrase/contracts';
import {
  userSettings,
  type Executor,
  organizationScope,
  type ScopeOrganizationId,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { eq } from 'drizzle-orm';

type Ctx = { userId: Id<'usr'>; organizationId: ScopeOrganizationId };

/** Reads a person's home-kept settings (implemented by the server, which knows the home). */
export interface HomeSettingsReader {
  /** The person's value of a home key, defaults filled in (an unreadable value counts as unset). */
  setting<K extends HomeSettingKey>(
    db: Executor,
    userId: Id<'usr'>,
    key: K,
  ): Promise<UserSettingValue<K>>;
  /** The person's home workspace, where their views live; null without one (single mode). */
  home(db: Executor, userId: Id<'usr'>): Promise<ScopeOrganizationId | null>;
}

let reader: HomeSettingsReader | undefined;

/**
 * Installs the home settings reader for this process; returns a function that removes it (tests).
 * A later registration replaces an earlier one.
 */
export function registerHomeSettings(next: HomeSettingsReader): () => void {
  reader = next;
  return () => {
    if (reader === next) reader = undefined;
  };
}

/** A setting stored in `organizationId`, with defaults filled in. */
export async function readStoredSetting<K extends UserSettingKey>(
  db: Executor,
  ctx: Ctx,
  key: K,
): Promise<UserSettingValue<K>> {
  const [row] = await db
    .select({ value: userSettings.value })
    .from(userSettings)
    .where(
      organizationScope(ctx.organizationId).where(
        userSettings,
        eq(userSettings.userId, ctx.userId),
        eq(userSettings.key, key),
      ),
    );
  const parsed = USER_SETTINGS[key].safeParse(row?.value ?? {});
  return (parsed.success ? parsed.data : defaultUserSetting(key)) as UserSettingValue<K>;
}

/**
 * A user setting with defaults filled in (an unreadable stored value counts as unset). Home keys
 * come from the person's home when a reader is registered; other keys from `ctx`'s workspace.
 */
export async function readUserSetting<K extends UserSettingKey>(
  db: Executor,
  ctx: Ctx,
  key: K,
): Promise<UserSettingValue<K>> {
  if (reader && isHomeSettingKey(key)) {
    return reader.setting(db, ctx.userId, key);
  }
  return readStoredSetting(db, ctx, key);
}

/** The person's home as the registered reader knows it; null without a reader or a home. */
export async function homeWorkspace(
  db: Executor,
  userId: Id<'usr'>,
): Promise<ScopeOrganizationId | null> {
  return reader ? reader.home(db, userId) : null;
}

/** The workspace the person's views live in: their home, else `ctx`'s (no reader, or no home). */
export async function viewsWorkspace(db: Executor, ctx: Ctx): Promise<ScopeOrganizationId> {
  return (reader ? await reader.home(db, ctx.userId) : null) ?? ctx.organizationId;
}
