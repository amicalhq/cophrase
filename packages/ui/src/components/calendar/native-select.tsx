// SPDX-License-Identifier: AGPL-3.0-only

// A native <select> styled like our inputs: keyboard and screen-reader behaviour for free,
// for the calendar's small pickers (calendar, repeat, ends). `quiet` drops the box until hover
// or focus, for property rows.
import { IconSelector } from '@tabler/icons-react';
import * as React from 'react';
import { cn } from '../../lib/utils.ts';

export interface NativeSelectProps extends React.ComponentProps<'select'> {
  variant?: 'default' | 'quiet';
}

export const NativeSelect = React.forwardRef<HTMLSelectElement, NativeSelectProps>(
  function NativeSelect({ className, children, variant = 'default', ...props }, ref) {
    return (
      <span className={cn('group/select relative inline-flex min-w-0', className)}>
        <select
          ref={ref}
          className={cn(
            'h-control w-full min-w-0 appearance-none rounded-md border ps-2.5 pe-7 text-ui text-fg transition-[color,background-color,border-color,box-shadow] outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/15 disabled:opacity-60',
            variant === 'quiet'
              ? 'border-transparent bg-transparent ps-2 hover:bg-hover disabled:hover:bg-transparent'
              : 'border-border-strong bg-panel hover:border-input dark:border-border-strong/80 dark:bg-hover',
          )}
          {...props}
        >
          {children}
        </select>
        <IconSelector
          aria-hidden
          stroke={1.75}
          className={cn(
            'pointer-events-none absolute end-2 top-1/2 size-3.5 -translate-y-1/2 text-fg-tertiary',
            variant === 'quiet' &&
              'opacity-0 group-focus-within/select:opacity-100 group-hover/select:opacity-100',
          )}
        />
      </span>
    );
  },
);
