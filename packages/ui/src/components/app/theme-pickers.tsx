// SPDX-License-Identifier: AGPL-3.0-only

import {
  hexToOklch,
  isOklch,
  oklchToHex,
  readOklch,
  type Theme,
  type ThemeMode,
} from '@cophrase/theme';
import * as React from 'react';
import { cn } from '../../lib/utils.ts';

/**
 * A theme's swatch: its background with "Aa" in its accent, as theme pickers show it. Colors
 * come from the theme itself, so it renders the same whichever theme the app is in.
 */
export function ThemeChip({
  theme,
  mode,
  className,
}: {
  theme: Theme;
  mode: ThemeMode;
  className?: string;
}) {
  const colors = theme.colors[mode];
  return (
    <span
      aria-hidden
      data-slot="theme-chip"
      className={cn(
        'inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-2xs font-semibold ring-1 ring-border',
        className,
      )}
      style={{ background: colors.surfaceApp, color: colors.accent }}
    >
      Aa
    </span>
  );
}

/**
 * A tiny drawing of the app in a theme: the sidebar base, the inset frame with a few lines of
 * text and an accent button. Used for mode tiles and theme cards.
 */
export function ThemePreview({
  theme,
  mode,
  className,
}: {
  theme: Theme;
  mode: ThemeMode;
  className?: string;
}) {
  const c = theme.colors[mode];
  return (
    <span
      aria-hidden
      data-slot="theme-preview"
      className={cn('flex h-full w-full gap-1 p-1', className)}
      style={{ background: c.surfaceSidebar }}
    >
      <span className="flex w-1/5 shrink-0 flex-col gap-1 pt-0.5">
        <span className="h-0.5 w-full rounded-full" style={{ background: c.textFaint }} />
        <span className="h-0.5 w-2/3 rounded-full" style={{ background: c.textFaint }} />
        <span className="h-0.5 w-full rounded-full" style={{ background: c.textFaint }} />
      </span>
      <span
        className="flex min-w-0 flex-1 flex-col gap-1 rounded-sm p-1"
        style={{ background: c.surfaceApp, boxShadow: `0 0 0 1px ${c.border}` }}
      >
        <span className="h-0.5 w-3/4 rounded-full" style={{ background: c.textPrimary }} />
        <span className="h-0.5 w-1/2 rounded-full" style={{ background: c.textTertiary }} />
        <span className="h-0.5 w-2/3 rounded-full" style={{ background: c.textFaint }} />
        <span
          className="mt-auto h-1 w-1/3 self-end rounded-full"
          style={{ background: c.accent }}
        />
      </span>
    </span>
  );
}

/** A typed color as `oklch()`: oklch is kept, `#hex` is converted, anything else is null. */
export function normalizeColorInput(input: string): string | null {
  const value = input.trim();
  if (isOklch(value)) return value.replace(/\s+/g, ' ');
  return hexToOklch(value);
}

/**
 * The text a color field shows: `#RRGGBB` when the color is opaque and sRGB hex stands for it
 * (converting back lands on the same color), else the `oklch()` string itself.
 */
export function displayColor(value: string): string {
  try {
    const color = readOklch(value);
    if (color.a < 1) return value;
    const hex = oklchToHex(value);
    const back = hexToOklch(hex);
    if (!back) return value;
    const round = readOklch(back);
    const close =
      Math.abs(round.l - color.l) < 0.01 &&
      Math.abs(round.c - color.c) < 0.01 &&
      (color.c < 0.02 || Math.abs(round.h - color.h) < 2 || Math.abs(round.h - color.h) > 358);
    return close ? hex.toUpperCase() : value;
  } catch {
    return value;
  }
}

export interface ColorFieldProps {
  /** An `oklch()` color. */
  value: string;
  /**
   * Called with a valid `oklch()` value when the user commits a change. Return `false` when
   * the change is not applied (yet): the field goes back to showing `value`.
   */
  onCommit: (value: string) => boolean | void;
  /** Accessible name, e.g. "Accent". */
  label: string;
  disabled?: boolean;
  className?: string;
  'data-testid'?: string;
}

/**
 * A color control: a swatch that opens the system color picker, and the color as editable
 * text, `#HEX` when hex stands for it and `oklch()` otherwise (either can be typed). Commits on Enter, blur or picker change; Escape
 * reverts; an unreadable value is marked invalid and not committed.
 */
export function ColorField({
  value,
  onCommit,
  label,
  disabled,
  className,
  'data-testid': testId,
}: ColorFieldProps) {
  const [draft, setDraft] = React.useState(() => displayColor(value));
  const [invalid, setInvalid] = React.useState(false);
  React.useEffect(() => {
    setDraft(displayColor(value));
    setInvalid(false);
  }, [value]);

  const commit = (text: string) => {
    // Unedited display text of the current value: nothing to commit (hex rounds slightly).
    if (text.trim().toUpperCase() === displayColor(value).toUpperCase()) {
      setInvalid(false);
      return setDraft(displayColor(value));
    }
    const next = normalizeColorInput(text);
    if (!next) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    if (next === value) return setDraft(displayColor(value));
    setDraft(displayColor(onCommit(next) === false ? value : next));
  };

  // The system picker fires `input` on every move while dragging; only its `change` (the
  // picker closing, or a final pick) commits, so a drag is one edit, not dozens.
  const pickerRef = React.useRef<HTMLInputElement>(null);
  const commitRef = React.useRef(commit);
  commitRef.current = commit;
  React.useEffect(() => {
    const picker = pickerRef.current;
    if (!picker) return;
    const onChange = () => commitRef.current(picker.value);
    picker.addEventListener('change', onChange);
    return () => picker.removeEventListener('change', onChange);
  }, []);

  let hex = '#000000';
  try {
    hex = oklchToHex(value);
  } catch {
    // An unreadable stored value shows black; typing a new one fixes it.
  }
  React.useEffect(() => {
    if (pickerRef.current) pickerRef.current.value = hex;
  }, [hex]);

  return (
    <span
      data-slot="color-field"
      data-testid={testId}
      className={cn(
        'inline-flex h-7 items-center gap-2 rounded-md border border-transparent pr-1 pl-1.5 transition-colors duration-(--cp-duration-fast) focus-within:border-border-strong hover:bg-hover has-focus-visible:ring-2 has-focus-visible:ring-ring',
        invalid && 'border-destructive',
        disabled && 'pointer-events-none opacity-60',
        className,
      )}
    >
      <span className="relative inline-flex size-4 shrink-0">
        <span
          aria-hidden
          className="size-4 rounded-full ring-1 ring-border-strong"
          style={{ background: value }}
        />
        <input
          type="color"
          aria-label={`${label}: pick a color`}
          disabled={disabled}
          ref={pickerRef}
          defaultValue={hex}
          onChange={(event) => {
            const picked = normalizeColorInput(event.target.value);
            setDraft(picked ? displayColor(picked) : draft);
            setInvalid(false);
          }}
          className="absolute inset-0 size-full cursor-pointer opacity-0"
        />
      </span>
      <input
        type="text"
        aria-label={label}
        aria-invalid={invalid || undefined}
        spellCheck={false}
        disabled={disabled}
        value={draft}
        onChange={(event) => {
          setDraft(event.target.value);
          setInvalid(false);
        }}
        onBlur={() => commit(draft)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            commit(draft);
          } else if (event.key === 'Escape' && draft !== displayColor(value)) {
            event.preventDefault();
            event.stopPropagation();
            setDraft(displayColor(value));
            setInvalid(false);
          }
        }}
        className="w-52 bg-transparent font-mono text-xs text-fg-secondary outline-none placeholder:text-fg-faint focus:text-fg"
      />
    </span>
  );
}
