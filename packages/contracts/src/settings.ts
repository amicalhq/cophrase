// SPDX-License-Identifier: Apache-2.0

// Per-user settings (`user_settings`, one row and one `user_setting` entity per key, scope
// `user`), validated per key.
import { idSchema } from '@cophrase/ids';
import { z } from 'zod';
import { AiSettings } from './ai.ts';
import { DEFAULT_WORKING_HOURS, IanaTimeZone, WorkingHours } from './calendar.ts';
import { CheckInTime, WallpaperRef } from './home.ts';
import {
  SHORTCUT_ACTION_IDS,
  ShortcutActionId,
  ShortcutBinding,
  ShortcutPreset,
} from './shortcuts.ts';

export const SETTINGS_ENTITIES = { userSetting: 'user_setting' } as const;
export const SETTINGS_COMMANDS = { update: 'settings.update' } as const;

/** The built-in theme's id; a `themeId` that names no known theme resolves to it. */
export const DEFAULT_THEME_ID = 'default';

const OKLCH =
  /^oklch\(\s*(\d*\.?\d+)(%?)\s+(\d*\.?\d+)\s+(\d*\.?\d+)(?:\s*\/\s*(\d*\.?\d+)(%?))?\s*\)$/i;

/** Lightness 0–1 (or 0–100%), chroma 0–0.5, hue 0–360, alpha 0–1: the theme package's range. */
function oklchInRange(value: string): boolean {
  const m = OKLCH.exec(value.trim());
  if (!m) return false;
  const l = Number(m[1]) / (m[2] ? 100 : 1);
  const a = m[5] === undefined ? 1 : Number(m[5]) / (m[6] ? 100 : 1);
  return l <= 1 && Number(m[3]) <= 0.5 && Number(m[4]) <= 360 && a <= 1;
}

/** An `oklch(L C H)` color (the only form the theme's contrast checks can read). */
export const OklchColor = z.string().max(64).refine(oklchInRange, 'Expected an oklch() color');

/** Corner radius scale; `default` keeps the theme's own radius. */
export const APPEARANCE_RADII = ['none', 'small', 'default', 'large'] as const;
/** Bundled font families (both CSPs load fonts from `'self'` and `data:` only). */
export const APPEARANCE_FONTS = ['inter', 'system'] as const;

/**
 * `appearance` is replaced whole on every update. Every field but `themeMode` falls back to its
 * default on its own (`catch`), so one value this build does not know (a font this build
 * has no entry for) does not reset the rest of the key.
 */
export const AppearanceSetting = z.object({
  themeMode: z.enum(['light', 'dark', 'system']).default('system'),
  density: z.enum(['compact', 'default']).catch('default'),
  /** A built-in or custom theme id; the default theme when the id is gone. */
  themeId: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9_-]*$/)
    .catch(DEFAULT_THEME_ID),
  /** Accent override; null uses the theme's accent. */
  accent: OklchColor.nullable().catch(null),
  radius: z.enum(APPEARANCE_RADII).catch('default'),
  font: z.enum(APPEARANCE_FONTS).catch('inter'),
  /** Frosted (translucent, blurred) surfaces; off by default. */
  glass: z.boolean().catch(false),
});

/** Most custom themes one user keeps. */
export const MAX_CUSTOM_THEMES = 20;

/**
 * A custom theme as stored: the theme file format, checked here for its envelope and for
 * `oklch()` colors only. Clients read each entry through the theme package's `parseTheme` and
 * skip what it rejects, so a theme this build cannot read never breaks the rest.
 */
export const CustomThemeEntry = z
  .looseObject({
    version: z.literal(1),
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    name: z.string().min(1).max(80),
    colors: z.object({
      light: z.record(z.string().max(40), OklchColor),
      dark: z.record(z.string().max(40), OklchColor),
    }),
  })
  .refine((theme) => JSON.stringify(theme).length <= 16_000, 'Theme is too large');

/** What `settings.update` accepts for `themes`: at most 20 valid entries with unique ids. */
export const CustomThemeList = z
  .array(CustomThemeEntry)
  .max(MAX_CUSTOM_THEMES)
  .refine(
    (themes) => new Set(themes.map((theme) => theme.id)).size === themes.length,
    'Duplicate theme id',
  );

/**
 * The user's custom themes, synced. Their own key because `appearance` is replaced whole on
 * every update; `appearance.themeId` points into this list or at a built-in theme. Reading is
 * lenient (entries stay raw, so one this build cannot read never empties the list); writes go
 * through `CustomThemeList`, and clients refuse to write while a stored entry fails it.
 */
export const ThemesSetting = z.object({
  custom: z.array(z.unknown()).max(200).catch([]).default([]),
});
const ThemesSettingWrite = z.object({ custom: CustomThemeList.default([]) });

/** Per action: replacement bindings, or null to unbind. Absent actions use the preset. */
const ShortcutOverrides = z.partialRecord(
  ShortcutActionId,
  z.array(ShortcutBinding).max(4).nullable(),
);
const ACTION_IDS = new Set<string>(SHORTCUT_ACTION_IDS);

/**
 * Reading drops overrides of actions that no longer exist (a removed shortcut must not reset the
 * rest); writes go through `ShortcutsSettingWrite`, which refuses unknown actions.
 */
export const ShortcutsSetting = z.object({
  preset: ShortcutPreset.default('cophrase'),
  overrides: z
    .preprocess(
      (value) =>
        value !== null && typeof value === 'object' && !Array.isArray(value)
          ? Object.fromEntries(Object.entries(value).filter(([id]) => ACTION_IDS.has(id)))
          : value,
      ShortcutOverrides,
    )
    .default({}),
});
const ShortcutsSettingWrite = z.object({
  preset: ShortcutPreset.default('cophrase'),
  overrides: ShortcutOverrides.default({}),
});

export const HomeSetting = z.object({
  showOnLaunch: z.boolean().default(true),
  wallpaper: WallpaperRef.default({ kind: 'generated', id: 'dawn' }),
  clock: z.enum(['system', '12h', '24h']).default('system'),
  checkIns: z
    .object({
      /** Off at first run. */
      enabled: z.boolean().default(false),
      times: z.array(CheckInTime).max(12).default(['09:00', '18:00']),
      /** IANA time zone; the device's zone when the schedule was saved. */
      timeZone: z.string().min(1).max(64).default('UTC'),
    })
    .default({ enabled: false, times: ['09:00', '18:00'], timeZone: 'UTC' }),
  manualCheckInAt: z.iso.datetime({ offset: true }).nullable().default(null),
  /** Home's waiting-mail preview: all held mail, people only, VIP senders only, or hidden. */
  preview: z.enum(['all', 'people', 'vip', 'off']).default('all'),
  /** Show Home after this many idle minutes; null turns it off. */
  inactivityMinutes: z.number().int().min(1).max(480).nullable().default(15),
});

export const LayoutSetting = z.object({
  /** Split inbox tabs, in order. */
  splits: z.array(idSchema('vw')).max(12).default([]),
  /** Show the "Other" tab (Inbox minus every split). */
  showOther: z.boolean().default(true),
  /** Sidebar order of views; views not listed follow in their own position order. */
  sidebar: z.array(idSchema('vw')).max(200).default([]),
});

/**
 * A sidebar entry: a fixed destination (`inbox`, `drafts`, `calendar`), a saved view
 * (`view-<presetKey or vw id>`) or a mailbox (`mbx_…`).
 */
export const SidebarItemId = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[a-z0-9][a-z0-9_.:-]*$/);
export type SidebarItemId = z.infer<typeof SidebarItemId>;

/**
 * Sidebar order and hidden items (Customize sidebar), synced. Items not in `order` follow in
 * their built-in position, so the default (both empty) is the built-in sidebar.
 */
export const SidebarSetting = z.object({
  order: z.array(SidebarItemId).max(200).catch([]),
  hidden: z.array(SidebarItemId).max(200).catch([]),
});

/**
 * A mail view as the reader remembers it: a built-in view (`inbox`, `starred`), a saved view
 * (`vw_…`) or a label (`lbl_…` in one workspace; `label:<name>` across workspaces, the name
 * lowercased with spaces as dashes and other characters percent-encoded in lowercase).
 */
export const ReaderViewKey = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[a-z0-9][a-z0-9_.:%-]*$/);

/** Reader layout per view. A view not in `split` opens threads in full view. */
export const ReaderSetting = z.object({
  split: z
    .record(ReaderViewKey, z.boolean())
    .refine((map) => Object.keys(map).length <= 200, 'Too many views')
    .catch({}),
});

/** First-run setup, in order: link mail, choose the look, optional AI, a few shortcuts. */
export const ONBOARDING_STEPS = ['account', 'look', 'ai', 'tips'] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

/**
 * First-run setup state, synced so it resumes where it stopped (after quitting, or on another
 * device). `startedAt` is set when setup first opens; `completedAt` when it is finished or
 * skipped. Users who had mail linked before setup existed have neither and never see it.
 */
export const OnboardingSetting = z.object({
  step: z.enum(ONBOARDING_STEPS).catch('account'),
  startedAt: z.iso.datetime({ offset: true }).nullable().catch(null),
  completedAt: z.iso.datetime({ offset: true }).nullable().catch(null),
});

export const NotificationPolicy = z.enum(['all', 'vip', 'none']);
export const NotificationsSetting = z.object({
  enabled: z.boolean().default(true),
  /** Show sender and subject in notifications (lock screens follow the OS setting). */
  showContent: z.boolean().default(true),
  quietHours: z
    .object({ start: CheckInTime, end: CheckInTime, timeZone: z.string().min(1).max(64) })
    .nullable()
    .default(null),
  /** Per mailbox; absent mailboxes use `all`. */
  mailboxes: z.record(idSchema('mbx'), NotificationPolicy).default({}),
});

export const ScreenerSetting = z.object({
  /** Off by default; mail from unknown senders after this time is screened. */
  enabledAt: z.iso.datetime({ offset: true }).nullable().default(null),
});

/** Undo-send delays offered (seconds); 0 sends at once. */
export const UNDO_SEND_SECONDS = [0, 5, 10, 20, 30] as const;

export const ComposeSetting = z.object({
  undoSendSeconds: z.literal(UNDO_SEND_SECONDS).default(10),
  /** What `r` and Reply in the reader do by default. */
  defaultReply: z.enum(['reply', 'reply_all']).default('reply'),
});

/** Most "Use initials" overrides kept per list (senders, domains). */
export const AVATAR_OVERRIDES_MAX = 1000;

const AvatarAddressOverride = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(320)
  .regex(/^[^\s@]+@[^\s@]+$/);
const AvatarDomainOverride = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(253)
  .regex(/^[^\s@]+$/);

const AvatarsPrivacy = z.object({
  /** Your own and your Google or Microsoft contacts' and directory photos. */
  accountPhotos: z.boolean().default(true),
  /** Gravatar, through the lookup service. */
  gravatar: z.boolean().default(true),
  /** Company logos (BIMI, website icons) for authenticated senders. */
  companyLogos: z.boolean().default(true),
  /**
   * Where public lookups go in the desktop app: `service` (the configured lookup service) or
   * `local` (from this computer). A server on a network ignores it.
   */
  upstream: z.enum(['service', 'local']).default('service'),
  /** "Use initials" for these exact addresses and exact From domains. */
  initials: z
    .object({
      senders: z.array(AvatarAddressOverride).max(AVATAR_OVERRIDES_MAX).default([]),
      domains: z.array(AvatarDomainOverride).max(AVATAR_OVERRIDES_MAX).default([]),
    })
    .default({ senders: [], domains: [] }),
});

/**
 * A second supported stored form, two flags `{ gravatar, brandLogos }` (both off by default, so a
 * stored `false` can't be told from the default): every source starts on, and `brandLogos: true`
 * becomes `companyLogos`. Recognized by the missing `companyLogos` key.
 */
function expandAvatarFlags(value: unknown): unknown {
  if (!value || typeof value !== 'object' || 'companyLogos' in value) return value;
  const { gravatar: _gravatar, brandLogos, ...rest } = value as Record<string, unknown>;
  return { ...rest, ...(brandLogos === true ? { companyLogos: true } : {}) };
}

export const PrivacySetting = z.object({
  /** Avatar sources; all on by default. Lookups run at delivery, never on open. */
  avatars: z.preprocess(expandAvatarFlags, AvatarsPrivacy).default({
    accountPhotos: true,
    gravatar: true,
    companyLogos: true,
    upstream: 'service',
    initials: { senders: [], domains: [] },
  }),
});
export type AvatarsPrivacy = z.infer<typeof AvatarsPrivacy>;

export const GeneralSetting = z.object({
  /**
   * The user's IANA time zone for dates the server writes (quote attributions, scheduled-send
   * and reminder times); null uses the host's zone.
   */
  timeZone: z.string().min(1).max(64).nullable().default(null),
});

export const CalendarSetting = z.object({
  /** `system` follows the device; otherwise an IANA zone. */
  timeZone: z.union([z.literal('system'), IanaTimeZone]).default('system'),
  /** Optional second zone column. */
  secondaryTimeZone: IanaTimeZone.nullable().default(null),
  workingHours: WorkingHours.default(DEFAULT_WORKING_HOURS),
  weekStart: z.enum(['locale', 'saturday', 'sunday', 'monday']).default('locale'),
  defaultView: z.enum(['day', 'week', 'work_week', 'month', 'agenda']).default('week'),
  defaultDurationMinutes: z.number().int().min(5).max(480).default(30),
  showDeclined: z.boolean().default(false),
  showWeekends: z.boolean().default(true),
  /** Google `workingLocation` events are hidden unless this is on. */
  showWorkingLocation: z.boolean().default(false),
  /** Calendar for new events; null: the first writable primary calendar. */
  defaultCalendarId: idSchema('cal').nullable().default(null),
  /** Event reminders still notify during quiet hours (which otherwise apply to mail). */
  remindDuringQuietHours: z.boolean().default(true),
});

export const USER_SETTINGS = {
  general: GeneralSetting,
  appearance: AppearanceSetting,
  themes: ThemesSetting,
  onboarding: OnboardingSetting,
  shortcuts: ShortcutsSetting,
  home: HomeSetting,
  layout: LayoutSetting,
  sidebar: SidebarSetting,
  reader: ReaderSetting,
  notifications: NotificationsSetting,
  screener: ScreenerSetting,
  compose: ComposeSetting,
  privacy: PrivacySetting,
  calendar: CalendarSetting,
  ai: AiSettings,
} as const;
export type UserSettingKey = keyof typeof USER_SETTINGS;
export type UserSettingValue<K extends UserSettingKey> = z.infer<(typeof USER_SETTINGS)[K]>;
export const UserSettingKey = z.enum(
  Object.keys(USER_SETTINGS) as [UserSettingKey, ...UserSettingKey[]],
);

/**
 * Keys that belong to the person rather than a workspace: read from and written to their home
 * workspace whatever workspace a request names, and synced only in the home's feed. The other
 * keys (`general`, `screener`, `compose`, `privacy`, `calendar`, `ai`) stay per workspace.
 */
export const HOME_SETTING_KEYS = [
  'appearance',
  'themes',
  'layout',
  'sidebar',
  'reader',
  'shortcuts',
  'notifications',
  'home',
  'onboarding',
] as const satisfies readonly UserSettingKey[];
export type HomeSettingKey = (typeof HOME_SETTING_KEYS)[number];

/** Whether `key` is kept in the home workspace (`HOME_SETTING_KEYS`). */
export function isHomeSettingKey(key: UserSettingKey): key is HomeSettingKey {
  return (HOME_SETTING_KEYS as readonly UserSettingKey[]).includes(key);
}

/** A key's value with every default filled in (what a user without a stored row gets). */
export function defaultUserSetting<K extends UserSettingKey>(key: K): UserSettingValue<K> {
  return USER_SETTINGS[key].parse({}) as UserSettingValue<K>;
}

/** The `user_setting` entity; its entity id is the key. */
export const UserSetting = z.object({
  key: UserSettingKey,
  userId: idSchema('usr'),
  value: z.unknown(),
  revision: z.number().int().nonnegative(),
});
export type UserSetting = z.infer<typeof UserSetting>;

/** `settings.update`: replaces one key's whole value, validated by that key's schema. */
export const UpdateUserSettingPayload = z.discriminatedUnion('key', [
  z.strictObject({ key: z.literal('general'), value: GeneralSetting }),
  z.strictObject({ key: z.literal('appearance'), value: AppearanceSetting }),
  z.strictObject({ key: z.literal('themes'), value: ThemesSettingWrite }),
  z.strictObject({ key: z.literal('onboarding'), value: OnboardingSetting }),
  z.strictObject({ key: z.literal('shortcuts'), value: ShortcutsSettingWrite }),
  z.strictObject({ key: z.literal('home'), value: HomeSetting }),
  z.strictObject({ key: z.literal('layout'), value: LayoutSetting }),
  z.strictObject({ key: z.literal('sidebar'), value: SidebarSetting }),
  z.strictObject({ key: z.literal('reader'), value: ReaderSetting }),
  z.strictObject({ key: z.literal('notifications'), value: NotificationsSetting }),
  z.strictObject({ key: z.literal('screener'), value: ScreenerSetting }),
  z.strictObject({ key: z.literal('compose'), value: ComposeSetting }),
  z.strictObject({ key: z.literal('privacy'), value: PrivacySetting }),
  z.strictObject({ key: z.literal('calendar'), value: CalendarSetting }),
  z.strictObject({ key: z.literal('ai'), value: AiSettings }),
]);
export type UpdateUserSettingPayload = z.infer<typeof UpdateUserSettingPayload>;
