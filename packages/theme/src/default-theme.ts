// SPDX-License-Identifier: AGPL-3.0-only

import type { Theme } from './schema.ts';

/**
 * The default theme, built from Tailwind's own palette for a calm, neutral look: pure neutral
 * grays (no tint), the sidebar and tray on the gray base and content in a lighter inset frame; dark is near-black with the frame one step up.
 * Hover and selection are translucent ink, so they read the same on every surface. Tailwind
 * indigo-500 is the accent, used sparingly (primary actions, focus, selection marks). Text
 * levels are the lightest Tailwind neutrals that keep AA (4.5:1) on every surface.
 */
const NEUTRAL = {
  50: 'oklch(0.985 0 0)',
  100: 'oklch(0.97 0 0)',
  200: 'oklch(0.922 0 0)',
  300: 'oklch(0.87 0 0)',
  400: 'oklch(0.708 0 0)',
  600: 'oklch(0.439 0 0)',
  700: 'oklch(0.371 0 0)',
  800: 'oklch(0.269 0 0)',
  900: 'oklch(0.205 0 0)',
  950: 'oklch(0.145 0 0)',
} as const;
const INDIGO_400 = 'oklch(0.673 0.182 276.935)';
const INDIGO_500 = 'oklch(0.585 0.233 277.117)';
const INDIGO_600 = 'oklch(0.511 0.262 276.966)';

export const defaultTheme: Theme = {
  version: 1,
  id: 'default',
  name: 'Default',
  colors: {
    light: {
      surfaceApp: NEUTRAL[50],
      surfaceSidebar: NEUTRAL[100],
      surfacePanel: 'oklch(1 0 0)',
      surfaceOverlay: 'oklch(1 0 0)',
      surfaceHover: 'oklch(0.145 0 0 / 0.04)',
      surfaceSelected: 'oklch(0.145 0 0 / 0.065)',

      textPrimary: NEUTRAL[900],
      textSecondary: NEUTRAL[700],
      textTertiary: NEUTRAL[600],
      textFaint: NEUTRAL[400],

      border: NEUTRAL[200],
      borderStrong: NEUTRAL[300],

      accent: INDIGO_500,
      accentForeground: 'oklch(1 0 0)',
      accentSoft: 'oklch(0.585 0.233 277.117 / 0.1)',

      // One step darker than the accent, so it also serves as link text on light surfaces.
      focus: INDIGO_600,

      // red-700: red-600 as text falls just under AA on the gray sidebar.
      danger: 'oklch(0.505 0.213 27.518)',
      dangerForeground: 'oklch(1 0 0)',
    },
    dark: {
      // A near-black base with a faint cool cast; the frame and cards each sit one step up.
      surfaceApp: 'oklch(0.183 0.004 286)',
      surfaceSidebar: 'oklch(0.141 0.004 285.8)',
      surfacePanel: 'oklch(0.219 0.004 286.1)',
      surfaceOverlay: 'oklch(0.219 0.004 286.1)',
      surfaceHover: 'oklch(1 0 0 / 0.05)',
      surfaceSelected: 'oklch(1 0 0 / 0.1)',

      textPrimary: NEUTRAL[100],
      textSecondary: NEUTRAL[300],
      textTertiary: NEUTRAL[400],
      textFaint: NEUTRAL[600],

      border: NEUTRAL[800],
      borderStrong: NEUTRAL[700],

      accent: INDIGO_500,
      accentForeground: 'oklch(1 0 0)',
      accentSoft: 'oklch(0.673 0.182 276.935 / 0.16)',

      focus: INDIGO_400,

      danger: 'oklch(0.637 0.237 25.331)',
      dangerForeground: NEUTRAL[950],
    },
  },
  radius: '0.5rem',
  density: {
    compact: {
      rowHeight: '36px',
      sidebarItemHeight: '28px',
      controlHeight: '32px',
      gutter: '16px',
      stackGap: '24px',
      messageGap: '8px',
      messagePadding: '16px',
      settingRowHeight: '52px',
      hourHeight: '48px',
    },
    default: {
      rowHeight: '40px',
      sidebarItemHeight: '30px',
      controlHeight: '32px',
      gutter: '18px',
      stackGap: '28px',
      messageGap: '10px',
      messagePadding: '18px',
      settingRowHeight: '56px',
      hourHeight: '52px',
    },
  },
  font: {
    sans: '"Inter Variable", "Inter", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
    mono: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace',
    size: '14px',
    features: '"cv11", "ss03"',
  },
  motion: {
    durationFast: '100ms',
    durationBase: '160ms',
    durationSlow: '240ms',
    easing: 'cubic-bezier(0.2, 0, 0, 1)',
  },
};
