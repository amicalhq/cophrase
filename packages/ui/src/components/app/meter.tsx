// SPDX-License-Identifier: AGPL-3.0-only

// A horizontal meter: how much of something is used (storage, a daily limit), 0–100. Turns the
// destructive color when full. Labelled for assistive technology; the caption is the caller's.
import type * as React from 'react';
import { cn } from '../../lib/utils.ts';

export interface MeterProps extends Omit<React.ComponentProps<'div'>, 'children'> {
  /** Percent used, 0–100 (clamped). */
  value: number;
  /** What the meter measures, for assistive technology. */
  label: string;
}

export function Meter({ value, label, className, ...props }: MeterProps) {
  const percent = Math.max(0, Math.min(100, Math.round(value)));
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuenow={percent}
      aria-valuemin={0}
      aria-valuemax={100}
      data-full={percent >= 100 ? '' : undefined}
      className={cn('h-1.5 w-full overflow-hidden rounded-full bg-selected', className)}
      {...props}
    >
      <div
        className={cn(
          'h-full rounded-full transition-[width] duration-(--cp-duration-fast)',
          percent >= 100 ? 'bg-destructive' : 'bg-brand',
        )}
        style={{ width: `${percent}%` }}
      />
    </div>
  );
}
