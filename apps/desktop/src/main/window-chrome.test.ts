// SPDX-License-Identifier: AGPL-3.0-only

import { defaultTheme, oklchToHex } from '@cophrase/theme';
import { describe, expect, it } from 'vitest';
import { desktopRootFlags } from '../shared/root-flags.ts';
import {
  HEADER_CENTER_Y,
  TITLEBAR_HEIGHT,
  windowBackground,
  windowChromeOptions,
} from './window-chrome.ts';

describe('window chrome', () => {
  it('paints the sidebar base before the page, in light and dark', () => {
    expect(windowBackground(false)).toBe(oklchToHex(defaultTheme.colors.light.surfaceSidebar));
    expect(windowBackground(true)).toBe(oklchToHex(defaultTheme.colors.dark.surfaceSidebar));
    expect(windowBackground(false)).not.toBe(windowBackground(true));
    expect(windowBackground(false)).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('integrates the title bar on macOS with the traffic lights on the frame header line', () => {
    const options = windowChromeOptions('darwin', false);
    expect(options.titleBarStyle).toBe('hidden');
    const position = options.trafficLightPosition!;
    expect(position.x).toBeGreaterThan(0);
    expect(position.y + 7).toBe(HEADER_CENTER_Y);
    expect(position.y + 14).toBeLessThan(TITLEBAR_HEIGHT);
  });

  it('keeps the native frame on Windows and Linux', () => {
    for (const platform of ['win32', 'linux'] as const) {
      const options = windowChromeOptions(platform, true);
      expect(options).toEqual({ backgroundColor: windowBackground(true) });
    }
  });

  it('flags the page per platform', () => {
    expect(desktopRootFlags('darwin')).toEqual({ desktop: 'macos', titlebar: 'integrated' });
    expect(desktopRootFlags('win32')).toEqual({ desktop: 'windows', titlebar: 'native' });
    expect(desktopRootFlags('linux')).toEqual({ desktop: 'linux', titlebar: 'native' });
  });
});
