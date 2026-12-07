// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import {
  MAX_CUSTOM_THEMES,
  USER_SETTINGS,
  UpdateUserSettingPayload,
  defaultUserSetting,
  parseBinding,
  ShortcutBinding,
} from './index.ts';

describe('settings contracts', () => {
  it('fills defaults: hold and screener off, CoPhrase preset', () => {
    expect(defaultUserSetting('home').checkIns.enabled).toBe(false);
    expect(defaultUserSetting('screener').enabledAt).toBeNull();
    expect(defaultUserSetting('shortcuts')).toEqual({ preset: 'cophrase', overrides: {} });
  });

  it('validates the value for its key', () => {
    expect(
      UpdateUserSettingPayload.safeParse({
        key: 'shortcuts',
        value: { preset: 'gmail', overrides: { 'thread.done': ['e'], 'thread.snooze': null } },
      }).success,
    ).toBe(true);
    expect(
      UpdateUserSettingPayload.safeParse({
        key: 'shortcuts',
        value: { preset: 'gmail', overrides: { 'thread.explode': ['e'] } },
      }).success,
    ).toBe(false);
    expect(
      UpdateUserSettingPayload.safeParse({ key: 'home', value: { checkIns: { times: ['25:00'] } } })
        .success,
    ).toBe(false);
  });

  it('reads stored shortcuts that name a removed action, dropping only that override', () => {
    expect(
      USER_SETTINGS.shortcuts.parse({
        preset: 'gmail',
        overrides: { 'today.toggle': ['shift+t'], 'thread.done': ['e'] },
      }),
    ).toEqual({ preset: 'gmail', overrides: { 'thread.done': ['e'] } });
  });

  it('parses shortcut bindings', () => {
    expect(parseBinding('g i')).toHaveLength(2);
    expect(parseBinding('mod+k')?.[0]).toMatchObject({ mod: true, key: 'k' });
    expect(parseBinding('shift+i')?.[0]).toMatchObject({ shift: true, key: 'i' });
    expect(parseBinding('#')?.[0]?.key).toBe('#');
    expect(parseBinding('escape')?.[0]?.key).toBe('escape');
    for (const bad of ['E', 'mod+ctrl+k', 'shift+shift+a', 'a b c', '', 'hyper+a', 'enterr']) {
      expect(ShortcutBinding.safeParse(bad).success, bad).toBe(false);
    }
  });

  it('parses appearance with only theme mode and density, filling the other fields', () => {
    expect(USER_SETTINGS.appearance.parse({ themeMode: 'dark', density: 'compact' })).toEqual({
      themeMode: 'dark',
      density: 'compact',
      themeId: 'default',
      accent: null,
      radius: 'default',
      font: 'inter',
      glass: false,
    });
    expect(defaultUserSetting('appearance')).toMatchObject({ themeId: 'default', glass: false });
  });

  it('stores custom themes with oklch() colors only, capped and unique', () => {
    const theme = (id: string, accent = 'oklch(0.5 0.2 30)') => ({
      version: 1,
      id,
      name: 'Mine',
      colors: { light: { accent }, dark: { accent } },
      radius: '0.5rem',
    });
    expect(defaultUserSetting('themes')).toEqual({ custom: [] });
    const write = (custom: unknown[]) =>
      UpdateUserSettingPayload.safeParse({ key: 'themes', value: { custom } }).success;
    expect(write([theme('custom-a')])).toBe(true);
    expect(write([theme('custom-a', '#ff0000')])).toBe(false);
    expect(write([theme('custom-a', 'oklch(0.5 1000000000000000000000 20)')])).toBe(false);
    expect(write([theme('custom-a', 'oklch(1.5 0.1 20)')])).toBe(false);
    expect(write([theme('custom-a'), theme('custom-a')])).toBe(false);
    expect(
      write(Array.from({ length: MAX_CUSTOM_THEMES + 1 }, (_, i) => theme(`custom-${i}`))),
    ).toBe(false);
    // Reading keeps entries raw: one this build cannot read does not empty the list.
    const stored = USER_SETTINGS.themes.parse({ custom: [theme('custom-a'), { version: 2 }] });
    expect(stored.custom).toHaveLength(2);
  });

  it('starts onboarding at the first step and keeps what it can of a bad value', () => {
    expect(defaultUserSetting('onboarding')).toEqual({
      step: 'account',
      startedAt: null,
      completedAt: null,
    });
    expect(
      USER_SETTINGS.onboarding.parse({
        step: 'later-step',
        startedAt: '2026-11-07T10:00:00.000Z',
        completedAt: 'yesterday',
      }),
    ).toEqual({ step: 'account', startedAt: '2026-11-07T10:00:00.000Z', completedAt: null });
  });

  it('reads a density this build does not know as the default', () => {
    expect(USER_SETTINGS.appearance.parse({ density: 'comfortable' }).density).toBe('default');
    expect(USER_SETTINGS.appearance.parse({ density: 'compact' }).density).toBe('compact');
  });

  it('keeps the rest of appearance when one new field is unknown', () => {
    const parsed = USER_SETTINGS.appearance.parse({
      themeMode: 'light',
      themeId: 'Not An Id!',
      accent: '#ff0000',
      radius: 'huge',
      font: 'comic-sans',
      glass: 'yes',
    });
    expect(parsed).toEqual({
      themeMode: 'light',
      density: 'default',
      themeId: 'default',
      accent: null,
      radius: 'default',
      font: 'inter',
      glass: false,
    });
    expect(
      USER_SETTINGS.appearance.parse({ themeId: 'midnight', accent: 'oklch(0.62 0.19 264)' }),
    ).toMatchObject({ themeId: 'midnight', accent: 'oklch(0.62 0.19 264)' });
  });

  it('defaults the sidebar and reader layouts, and drops bad stored values', () => {
    expect(defaultUserSetting('sidebar')).toEqual({ order: [], hidden: [] });
    expect(defaultUserSetting('reader')).toEqual({ split: {} });
    expect(
      USER_SETTINGS.sidebar.parse({ order: ['inbox', 'view-done', 'calendar'], hidden: ['spam'] }),
    ).toEqual({ order: ['inbox', 'view-done', 'calendar'], hidden: ['spam'] });
    expect(USER_SETTINGS.sidebar.parse({ order: 'inbox', hidden: ['spam'] })).toEqual({
      order: [],
      hidden: ['spam'],
    });
    expect(USER_SETTINGS.reader.parse({ split: { inbox: true, starred: false } })).toEqual({
      split: { inbox: true, starred: false },
    });
    expect(USER_SETTINGS.reader.parse({ split: { inbox: 'yes' } })).toEqual({ split: {} });
  });

  it('accepts the new keys in settings.update', () => {
    for (const payload of [
      { key: 'sidebar', value: { order: ['drafts', 'inbox'], hidden: ['spam'] } },
      { key: 'reader', value: { split: { inbox: true } } },
      {
        key: 'appearance',
        value: { themeMode: 'system', density: 'default', themeId: 'default', glass: true },
      },
    ]) {
      expect(UpdateUserSettingPayload.safeParse(payload).success, payload.key).toBe(true);
    }
  });
});
