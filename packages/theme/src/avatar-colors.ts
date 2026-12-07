// SPDX-License-Identifier: AGPL-3.0-only

// Avatar colors: twelve muted monogram tones (a background and a text color each, light and
// dark) and the plate brand logos sit on. The tone for a sender comes from a fixed hash of its
// address (`avatarTone` in `@cophrase/contracts`), so one sender has one color on every device,
// theme and surface. Like the event palette, these are fixed: custom themes keep them.
import type { ThemeMode } from './schema.ts';

/** Number of monogram tones; tone `n` is the token `avatar-n` (1-based). */
export const AVATAR_TONES = 12;

export interface AvatarToneValue {
  /** The monogram's background. */
  background: string;
  /** Its initials. */
  text: string;
}

/** OKLCH hue per tone, spread around the wheel so neighbours differ. */
const HUES = [25, 55, 85, 120, 150, 180, 210, 240, 270, 300, 330, 0] as const;

function toneValue(index: number, mode: ThemeMode): AvatarToneValue {
  const h = HUES[index]!;
  // The last tone is a neutral gray, for variety among the hues.
  const c = index === HUES.length - 1 ? 0.012 : 1;
  return mode === 'light'
    ? { background: `oklch(0.9 ${0.045 * c} ${h})`, text: `oklch(0.4 ${0.09 * c} ${h})` }
    : { background: `oklch(0.37 ${0.05 * c} ${h})`, text: `oklch(0.9 ${0.05 * c} ${h})` };
}

/** Light and dark values per tone, index 0 being tone 1. */
export const AVATAR_PALETTE: readonly Readonly<Record<ThemeMode, AvatarToneValue>>[] = HUES.map(
  (_, index) => ({ light: toneValue(index, 'light'), dark: toneValue(index, 'dark') }),
);

/** The plate behind brand logos: light in both modes, so logos drawn for white stay legible. */
export const AVATAR_PLATE: Readonly<Record<ThemeMode, string>> = {
  light: 'oklch(0.985 0.002 260)',
  dark: 'oklch(0.94 0.004 260)',
};

/** CSS variables for one mode: `--cp-avatar-<n>`, `--cp-avatar-<n>-text` and the plate. */
export function avatarColorVariables(mode: ThemeMode): Record<`--${string}`, string> {
  const vars: Record<`--${string}`, string> = {};
  AVATAR_PALETTE.forEach((tone, index) => {
    vars[`--cp-avatar-${index + 1}`] = tone[mode].background;
    vars[`--cp-avatar-${index + 1}-text`] = tone[mode].text;
  });
  vars['--cp-avatar-plate'] = AVATAR_PLATE[mode];
  return vars;
}
