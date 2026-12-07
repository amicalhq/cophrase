// SPDX-License-Identifier: AGPL-3.0-only

// The calendar settings the read path needs (`user_settings.calendar`, `general.timeZone`).
import { CalendarSetting, GeneralSetting } from '@cophrase/contracts';
import {
  userSettings,
  type Executor,
  organizationScope,
  type ScopeOrganizationId,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { eq, inArray } from 'drizzle-orm';
import { isValidTimeZone } from '../time/index.ts';
import type { z } from 'zod';

export type CalendarSettings = z.infer<typeof CalendarSetting>;

export async function calendarSettings(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
): Promise<{ calendar: CalendarSettings; generalTimeZone: string | null }> {
  const rows = await db
    .select({ key: userSettings.key, value: userSettings.value })
    .from(userSettings)
    .where(
      organizationScope(ctx.organizationId).where(
        userSettings,
        eq(userSettings.userId, ctx.userId),
        inArray(userSettings.key, ['calendar', 'general']),
      ),
    );
  const byKey = new Map(rows.map((row) => [row.key, row.value]));
  const calendar = CalendarSetting.safeParse(byKey.get('calendar') ?? {});
  const general = GeneralSetting.safeParse(byKey.get('general') ?? {});
  return {
    calendar: calendar.success ? calendar.data : CalendarSetting.parse({}),
    generalTimeZone: general.success ? general.data.timeZone : null,
  };
}

/** The host's IANA zone (`system`), UTC when unknown. */
export function systemTimeZone(): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return zone && isValidTimeZone(zone) ? zone : 'UTC';
}

/** The user's calendar zone as an IANA name: the setting, else the general zone, else the host's. */
export function calendarTimeZone(settings: {
  calendar: CalendarSettings;
  generalTimeZone: string | null;
}): string {
  const chosen = settings.calendar.timeZone;
  if (chosen !== 'system' && isValidTimeZone(chosen)) return chosen;
  if (settings.generalTimeZone && isValidTimeZone(settings.generalTimeZone)) {
    return settings.generalTimeZone;
  }
  return systemTimeZone();
}
