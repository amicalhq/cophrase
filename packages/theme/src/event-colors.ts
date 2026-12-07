// SPDX-License-Identifier: AGPL-3.0-only

// Event colors: a fixed palette of tinted event tokens (light and dark). Provider colors
// (Google `backgroundColor`, Graph `hexColor`) are stored as given and shown through the
// nearest palette key, so app screens never render a raw provider color.
import type { ThemeMode } from './schema.ts';

/** Same keys as `EVENT_COLOR_KEYS` in `@cophrase/contracts` (kept in sync by a test). */
export const EVENT_COLOR_NAMES = [
  'red',
  'orange',
  'amber',
  'yellow',
  'lime',
  'green',
  'teal',
  'cyan',
  'blue',
  'indigo',
  'violet',
  'pink',
  'gray',
] as const;
export type EventColorName = (typeof EVENT_COLOR_NAMES)[number];

export interface EventColorValue {
  /** The leading stripe and solid marks (calendar list swatches, month dots). */
  solid: string;
  /** The event's tinted background. */
  soft: string;
  /** Text on the tint. */
  text: string;
}

/** OKLCH hue per key, and the HSL hue a provider color is matched against. */
const HUES: Record<Exclude<EventColorName, 'gray'>, { oklch: number; hsl: number }> = {
  red: { oklch: 25, hsl: 0 },
  orange: { oklch: 50, hsl: 24 },
  amber: { oklch: 72, hsl: 40 },
  yellow: { oklch: 95, hsl: 54 },
  lime: { oklch: 125, hsl: 80 },
  green: { oklch: 150, hsl: 140 },
  teal: { oklch: 182, hsl: 175 },
  cyan: { oklch: 215, hsl: 190 },
  blue: { oklch: 250, hsl: 214 },
  indigo: { oklch: 272, hsl: 236 },
  violet: { oklch: 300, hsl: 270 },
  pink: { oklch: 350, hsl: 330 },
};

function valueFor(name: EventColorName, mode: ThemeMode): EventColorValue {
  if (name === 'gray') {
    return mode === 'light'
      ? {
          solid: 'oklch(0.6 0.012 260)',
          soft: 'oklch(0.6 0.012 260 / 0.14)',
          text: 'oklch(0.36 0.01 260)',
        }
      : {
          solid: 'oklch(0.68 0.012 260)',
          soft: 'oklch(0.68 0.012 260 / 0.2)',
          text: 'oklch(0.88 0.008 260)',
        };
  }
  const h = HUES[name].oklch;
  // Yellows and limes read darker at the same lightness; lift their stripe a little.
  const light = name === 'yellow' || name === 'lime' || name === 'amber' ? 0.7 : 0.6;
  return mode === 'light'
    ? {
        solid: `oklch(${light} 0.15 ${h})`,
        soft: `oklch(${light} 0.15 ${h} / 0.14)`,
        text: `oklch(0.37 0.09 ${h})`,
      }
    : {
        solid: `oklch(0.72 0.13 ${h})`,
        soft: `oklch(0.72 0.13 ${h} / 0.2)`,
        text: `oklch(0.9 0.05 ${h})`,
      };
}

/** Light and dark values per palette key. */
export const EVENT_PALETTE: Readonly<
  Record<EventColorName, Readonly<Record<ThemeMode, EventColorValue>>>
> = Object.fromEntries(
  EVENT_COLOR_NAMES.map((name) => [
    name,
    { light: valueFor(name, 'light'), dark: valueFor(name, 'dark') },
  ]),
) as Record<EventColorName, Record<ThemeMode, EventColorValue>>;

/** CSS variables for one mode: `--cp-event-<key>`, `-soft` and `-text`. */
export function eventColorVariables(mode: ThemeMode): Record<`--${string}`, string> {
  const vars: Record<`--${string}`, string> = {};
  for (const name of EVENT_COLOR_NAMES) {
    const value = EVENT_PALETTE[name][mode];
    vars[`--cp-event-${name}`] = value.solid;
    vars[`--cp-event-${name}-soft`] = value.soft;
    vars[`--cp-event-${name}-text`] = value.text;
  }
  return vars;
}

function hexToHsl(hex: string): { h: number; s: number; l: number } | null {
  const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) return null;
  let digits = match[1]!;
  if (digits.length === 3) digits = [...digits].map((c) => c + c).join('');
  const [r, g, b] = [0, 2, 4].map((i) => Number.parseInt(digits.slice(i, i + 2), 16) / 255) as [
    number,
    number,
    number,
  ];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return { h: 0, s: 0, l };
  const s = d / (1 - Math.abs(2 * l - 1));
  let h: number;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return { h: (h * 60 + 360) % 360, s, l };
}

/**
 * The palette key nearest a provider color (`#rgb` or `#rrggbb`): low-saturation and
 * near-black/white colors map to gray, everything else to the closest hue. Unknown input → blue.
 */
export function nearestEventColor(providerColor: string | null | undefined): EventColorName {
  if (!providerColor) return 'blue';
  const hsl = hexToHsl(providerColor);
  if (!hsl) return 'blue';
  if (hsl.s < 0.15 || hsl.l < 0.12 || hsl.l > 0.94) return 'gray';
  let best: EventColorName = 'blue';
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const [name, hue] of Object.entries(HUES) as [EventColorName, { hsl: number }][]) {
    const raw = Math.abs(hue.hsl - hsl.h);
    const distance = Math.min(raw, 360 - raw);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = name;
    }
  }
  return best;
}
