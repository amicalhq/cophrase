// SPDX-License-Identifier: AGPL-3.0-only

'use client';

import { Toggle as TogglePrimitive } from '@base-ui/react/toggle';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '../../lib/utils.ts';

/**
 * `default` and `outline` are standalone toggles; `segmented` is an option inside a
 * `ToggleGroup` drawn as a segmented control (the pressed option lifts onto the surface).
 */
const toggleVariants = cva(
  "group/toggle inline-flex items-center justify-center gap-1.5 rounded-md text-ui font-medium whitespace-nowrap text-fg-secondary transition-[color,background-color,box-shadow] outline-none hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 aria-pressed:bg-selected aria-pressed:text-fg data-[state=on]:bg-selected data-[state=on]:text-fg data-pressed:bg-selected data-pressed:text-fg dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: 'bg-transparent',
        outline: 'border border-border bg-transparent hover:bg-hover dark:border-border-strong',
        segmented:
          'h-6 rounded-sm bg-transparent px-2 hover:bg-transparent aria-pressed:bg-panel aria-pressed:shadow-xs aria-pressed:ring-1 aria-pressed:ring-border data-pressed:bg-panel data-pressed:shadow-xs data-pressed:ring-1 data-pressed:ring-border dark:aria-pressed:bg-selected dark:aria-pressed:shadow-none dark:aria-pressed:ring-0 dark:data-pressed:bg-selected dark:data-pressed:shadow-none dark:data-pressed:ring-0',
      },
      size: {
        default:
          'h-8 min-w-8 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2',
        sm: 'h-7 min-w-7 px-2 has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5',
        lg: 'h-9 min-w-9 px-3 text-sm has-data-[icon=inline-end]:pr-2.5 has-data-[icon=inline-start]:pl-2.5',
      },
    },
    compoundVariants: [
      // Inside the group's 2px inset, so the whole control matches buttons of the same size.
      { variant: 'segmented', size: 'sm', className: 'h-6 min-w-6 px-2' },
      { variant: 'segmented', size: 'default', className: 'h-7 min-w-7 px-2.5' },
      { variant: 'segmented', size: 'lg', className: 'h-8 min-w-8 px-3' },
    ],
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
);

function Toggle({
  className,
  variant = 'default',
  size = 'default',
  ...props
}: TogglePrimitive.Props & VariantProps<typeof toggleVariants>) {
  return (
    <TogglePrimitive
      data-slot="toggle"
      className={cn(toggleVariants({ variant, size, className }))}
      {...props}
    />
  );
}

export { Toggle, toggleVariants };
