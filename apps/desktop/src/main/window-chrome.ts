// SPDX-License-Identifier: AGPL-3.0-only

// Window chrome: the integrated macOS title bar, the pre-paint background and the dev icon.
import { defaultTheme, oklchToHex } from '@cophrase/theme';
import type { BrowserWindowConstructorOptions } from 'electron';

/**
 * Height of the title bar band at the top of the sidebar, in CSS px. The page keeps it free
 * (`h-titlebar` / `pt-titlebar` in `@cophrase/ui`); the traffic lights sit inside it.
 */
export const TITLEBAR_HEIGHT = 46;
/**
 * The centre line of a content frame header, in CSS px from the top of the window: the frame's
 * 8px margin, its 1px border and half of the 44px header. The traffic lights sit on this line,
 * so they line up with the header's icons and title when the sidebar is closed.
 */
export const HEADER_CENTER_Y = 31;
/** The macOS traffic-light group is about 14px tall; it starts this far from the left edge. */
const TRAFFIC_LIGHTS = { x: 16, height: 14 };

/**
 * The window background before the page paints (and while resizing): the theme's sidebar
 * base, so a new window shows no white flash. The main process cannot read the page's stored
 * light/dark choice, so it follows the system appearance, which is also the page's default.
 */
export function windowBackground(dark: boolean): string {
  const colors = dark ? defaultTheme.colors.dark : defaultTheme.colors.light;
  return oklchToHex(colors.surfaceSidebar);
}

/**
 * Frame options per platform. macOS hides the title bar and draws the traffic lights over the
 * page, at the top-left of the sidebar; Windows and Linux keep the native frame.
 */
export function windowChromeOptions(
  platform: NodeJS.Platform,
  dark: boolean,
): BrowserWindowConstructorOptions {
  const backgroundColor = windowBackground(dark);
  if (platform !== 'darwin') return { backgroundColor };
  return {
    backgroundColor,
    titleBarStyle: 'hidden',
    trafficLightPosition: {
      x: TRAFFIC_LIGHTS.x,
      y: Math.round(HEADER_CENTER_Y - TRAFFIC_LIGHTS.height / 2),
    },
  };
}
