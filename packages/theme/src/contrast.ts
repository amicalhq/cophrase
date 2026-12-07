// SPDX-License-Identifier: AGPL-3.0-only

/**
 * WCAG 2 contrast for theme colors written in `oklch(L C H [/ A])`, used to keep text
 * tokens readable (AA 4.5:1) on every surface. Translucent colors are composited over
 * their backdrop in gamma-encoded sRGB, as browsers do.
 */

type Rgba = [r: number, g: number, b: number, a: number];

const OKLCH =
  /^oklch\(\s*(\d*\.?\d+)(%?)\s+(\d*\.?\d+)\s+(\d*\.?\d+)(?:\s*\/\s*(\d*\.?\d+)(%?))?\s*\)$/i;

const toGamma = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const clamp = (c: number) => Math.min(1, Math.max(0, c));

/** Parse an `oklch()` color into gamma-encoded sRGB (0–1) plus alpha. */
export function parseOklch(color: string): Rgba {
  const match = OKLCH.exec(color.trim());
  if (!match) throw new Error(`Not an oklch() color: ${color}`);
  const lightness = Number(match[1]) / (match[2] ? 100 : 1);
  const chroma = Number(match[3]);
  const hue = (Number(match[4]) * Math.PI) / 180;
  const alpha = match[5] === undefined ? 1 : Number(match[5]) / (match[6] ? 100 : 1);
  const a = chroma * Math.cos(hue);
  const b = chroma * Math.sin(hue);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const linear = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  const [r, g, bl] = linear.map((c) => toGamma(clamp(c)));
  return [r!, g!, bl!, alpha];
}

/** Composite `top` over an opaque `bottom`. */
function over(top: Rgba, bottom: Rgba): Rgba {
  const a = top[3];
  return [
    top[0] * a + bottom[0] * (1 - a),
    top[1] * a + bottom[1] * (1 - a),
    top[2] * a + bottom[2] * (1 - a),
    1,
  ];
}

function luminance([r, g, b]: Rgba): number {
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/**
 * Contrast ratio of `foreground` on a stack of `backgrounds`, listed from the bottom
 * (opaque) layer up; translucent layers are composited in order.
 */
export function contrastRatio(foreground: string, ...backgrounds: string[]): number {
  const [base, ...layers] = backgrounds.map(parseOklch);
  if (!base) throw new Error('At least one background is required');
  const backdrop = layers.reduce((acc, layer) => over(layer, acc), [
    base[0],
    base[1],
    base[2],
    1,
  ] as Rgba);
  const fg = over(parseOklch(foreground), backdrop);
  const [hi, lo] = [luminance(fg), luminance(backdrop)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}
