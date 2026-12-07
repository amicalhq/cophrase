// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Small OKLCH helpers for theme authoring: read and write `oklch(L C H [/ A])` strings, mix two
 * colors, and convert the sRGB hex a native color picker returns. Lightness is 0–1, chroma is
 * unbounded (about 0–0.4 in sRGB) and hue is in degrees.
 */

export interface Oklch {
  l: number;
  c: number;
  h: number;
  /** 0–1; 1 when absent. */
  a: number;
}

const OKLCH =
  /^oklch\(\s*(\d*\.?\d+)(%?)\s+(\d*\.?\d+)\s+(\d*\.?\d+)(?:\s*\/\s*(\d*\.?\d+)(%?))?\s*\)$/i;

/** Chroma beyond this is outside every display gamut; larger values are refused, not clamped. */
export const MAX_CHROMA = 0.5;

function parse(color: string): Oklch | null {
  const match = OKLCH.exec(color.trim());
  if (!match) return null;
  const value = {
    l: Number(match[1]) / (match[2] ? 100 : 1),
    c: Number(match[3]),
    h: Number(match[4]),
    a: match[5] === undefined ? 1 : Number(match[5]) / (match[6] ? 100 : 1),
  };
  const inRange = value.l <= 1 && value.c <= MAX_CHROMA && value.h <= 360 && value.a <= 1;
  return inRange ? value : null;
}

/**
 * True for the `oklch()` form every theme color uses: no `none`, no negative numbers, and
 * lightness 0–1 (or 0–100%), chroma 0–0.5, hue 0–360 and alpha 0–1.
 */
export function isOklch(value: unknown): boolean {
  return typeof value === 'string' && parse(value) !== null;
}

export function readOklch(color: string): Oklch {
  const value = parse(color);
  if (!value) throw new Error(`Not an oklch() color: ${color}`);
  return value;
}

const round = (value: number, digits: number) => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};
const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

export function formatOklch({ l, c, h, a }: Oklch): string {
  const hue = round(((h % 360) + 360) % 360, 1);
  const base = `${round(clamp01(l), 3)} ${round(Math.min(MAX_CHROMA, Math.max(0, c)), 3)} ${hue}`;
  return a >= 1 ? `oklch(${base})` : `oklch(${base} / ${round(clamp01(a), 3)})`;
}

/** Interpolate from `from` toward `to` by `t` (0–1). Hue follows the color with more chroma. */
export function mixOklch(from: Oklch, to: Oklch, t: number): Oklch {
  return {
    l: from.l + (to.l - from.l) * t,
    c: from.c + (to.c - from.c) * t,
    h: from.c >= to.c ? from.h : to.h,
    a: 1,
  };
}

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

/** `#rgb` or `#rrggbb` as an opaque `oklch()` string, or null when it is not a hex color. */
export function hexToOklch(hex: string): string | null {
  const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) return null;
  const digits = match[1]!.length === 3 ? [...match[1]!].map((d) => d + d).join('') : match[1]!;
  const [r, g, b] = [0, 2, 4].map((i) => toLinear(parseInt(digits.slice(i, i + 2), 16) / 255)) as [
    number,
    number,
    number,
  ];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const C = Math.sqrt(A * A + B * B);
  const H = C < 1e-4 ? 0 : (Math.atan2(B, A) * 180) / Math.PI;
  return formatOklch({ l: L, c: C < 1e-4 ? 0 : C, h: H, a: 1 });
}
