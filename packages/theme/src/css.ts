// SPDX-License-Identifier: AGPL-3.0-only

import { avatarColorVariables } from './avatar-colors.ts';
import { eventColorVariables } from './event-colors.ts';
import type { DensityName, Theme, ThemeColors, ThemeMode } from './schema.ts';

export type CssVariables = Record<`--${string}`, string>;

/** Our semantic variables, one per token. Tailwind utilities in `@cophrase/ui` read these. */
const SEMANTIC_COLOR_VARS: Record<keyof ThemeColors, `--${string}`> = {
  surfaceApp: '--cp-surface-app',
  surfaceSidebar: '--cp-surface-sidebar',
  surfacePanel: '--cp-surface-panel',
  surfaceOverlay: '--cp-surface-overlay',
  surfaceHover: '--cp-surface-hover',
  surfaceSelected: '--cp-surface-selected',
  textPrimary: '--cp-text-primary',
  textSecondary: '--cp-text-secondary',
  textTertiary: '--cp-text-tertiary',
  textFaint: '--cp-text-faint',
  border: '--cp-border',
  borderStrong: '--cp-border-strong',
  accent: '--cp-accent',
  accentForeground: '--cp-accent-foreground',
  accentSoft: '--cp-accent-soft',
  focus: '--cp-focus',
  danger: '--cp-danger',
  dangerForeground: '--cp-danger-foreground',
};

/**
 * How semantic tokens land on shadcn's variable names, so stock components pick up
 * the theme without edits. Note that shadcn's `accent` is its hover/highlight surface,
 * not a brand color; our accent maps to `primary`.
 */
export const SHADCN_MAPPING: Record<string, keyof ThemeColors> = {
  '--background': 'surfaceApp',
  '--foreground': 'textPrimary',
  '--card': 'surfacePanel',
  '--card-foreground': 'textPrimary',
  '--popover': 'surfaceOverlay',
  '--popover-foreground': 'textPrimary',
  '--primary': 'accent',
  '--primary-foreground': 'accentForeground',
  '--secondary': 'surfaceHover',
  '--secondary-foreground': 'textPrimary',
  '--muted': 'surfaceSelected',
  '--muted-foreground': 'textSecondary',
  '--accent': 'surfaceHover',
  '--accent-foreground': 'textPrimary',
  '--destructive': 'danger',
  '--destructive-foreground': 'dangerForeground',
  '--border': 'border',
  '--input': 'borderStrong',
  '--ring': 'focus',
  '--sidebar': 'surfaceSidebar',
  '--sidebar-foreground': 'textSecondary',
  '--sidebar-primary': 'accent',
  '--sidebar-primary-foreground': 'accentForeground',
  '--sidebar-accent': 'surfaceHover',
  '--sidebar-accent-foreground': 'textPrimary',
  '--sidebar-border': 'border',
  '--sidebar-ring': 'focus',
};

export interface CssVariableOptions {
  density?: DensityName;
}

/** All CSS variables for one mode: semantic `--cp-*` tokens plus shadcn's names. */
export function themeCssVariables(
  theme: Theme,
  mode: ThemeMode,
  options: CssVariableOptions = {},
): CssVariables {
  const colors = theme.colors[mode];
  const density = theme.density[options.density ?? 'default'];
  const vars: CssVariables = {};

  for (const [token, name] of Object.entries(SEMANTIC_COLOR_VARS) as [
    keyof ThemeColors,
    `--${string}`,
  ][]) {
    vars[name] = colors[token];
  }
  for (const [name, token] of Object.entries(SHADCN_MAPPING)) {
    vars[name as `--${string}`] = colors[token];
  }

  vars['--radius'] = theme.radius;
  vars['--cp-row-height'] = density.rowHeight;
  vars['--cp-sidebar-item-height'] = density.sidebarItemHeight;
  vars['--cp-control-height'] = density.controlHeight;
  vars['--cp-gutter'] = density.gutter;
  vars['--cp-stack-gap'] = density.stackGap;
  vars['--cp-message-gap'] = density.messageGap;
  vars['--cp-message-padding'] = density.messagePadding;
  vars['--cp-setting-row-height'] = density.settingRowHeight;
  vars['--cp-hour-height'] = density.hourHeight;
  vars['--cp-font-sans'] = theme.font.sans;
  vars['--cp-font-mono'] = theme.font.mono;
  vars['--cp-font-size'] = theme.font.size;
  vars['--cp-font-features'] = theme.font.features ?? 'normal';
  vars['--cp-duration-fast'] = theme.motion.durationFast;
  vars['--cp-duration-base'] = theme.motion.durationBase;
  vars['--cp-duration-slow'] = theme.motion.durationSlow;
  vars['--cp-ease'] = theme.motion.easing;
  // Event colors are a fixed palette (not part of theme JSON); custom themes keep them.
  Object.assign(vars, eventColorVariables(mode));
  // So are the avatar tones and the logo plate.
  Object.assign(vars, avatarColorVariables(mode));
  return vars;
}

/** Last line of defence for values that skipped `parseTheme`: never emit markup or comments. */
const UNSAFE_OUTPUT = /<\/|\/\*|\*\/|[;{}<>\\]/;

function block(selector: string, vars: CssVariables, colorScheme: ThemeMode): string {
  const lines = Object.entries(vars).map(([name, value]) => {
    if (UNSAFE_OUTPUT.test(value)) throw new Error(`Unsafe CSS value for ${name}`);
    return `  ${name}: ${value};`;
  });
  return `${selector} {\n  color-scheme: ${colorScheme};\n${lines.join('\n')}\n}`;
}

export interface ThemeCssOptions extends CssVariableOptions {
  /** Selector for light values. Default `:root`. */
  lightSelector?: string;
  /** Selector for dark values. Default `.dark` (shadcn's convention). */
  darkSelector?: string;
}

/**
 * A stylesheet with both modes, for injecting at startup (no flash) or exporting.
 * Values are emitted verbatim, so pass themes through `parseTheme` first when they come
 * from users.
 */
export function themeToCss(theme: Theme, options: ThemeCssOptions = {}): string {
  const light = block(
    options.lightSelector ?? ':root',
    themeCssVariables(theme, 'light', options),
    'light',
  );
  const dark = block(
    options.darkSelector ?? '.dark',
    themeCssVariables(theme, 'dark', options),
    'dark',
  );
  return `${light}\n\n${dark}\n`;
}
