// SPDX-License-Identifier: AGPL-3.0-only

import { Button as ButtonPrimitive } from '@base-ui/react/button';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '../../lib/utils.ts';

/**
 * Buttons: `default` is the one accent action on a surface, `outline` and `secondary` are quiet
 * alternatives, `ghost` is for toolbars and icon buttons. A trailing `<Kbd>` inside a button
 * renders as a small key hint that matches the variant (`Send ⌘↵`).
 */
const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center rounded-md border border-transparent bg-clip-padding text-ui font-medium whitespace-nowrap transition-[color,background-color,border-color,box-shadow,opacity] outline-none select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default:
          'bg-primary text-primary-foreground hover:bg-primary/90 active:bg-primary/80 disabled:bg-accent-soft disabled:text-fg-tertiary disabled:opacity-100',
        outline:
          'border-border bg-panel text-fg hover:bg-hover active:bg-selected aria-expanded:bg-hover dark:border-border-strong dark:bg-hover dark:hover:bg-selected',
        secondary:
          'bg-hover text-fg hover:bg-selected active:bg-selected aria-expanded:bg-selected',
        ghost:
          'text-fg-secondary hover:bg-hover hover:text-fg active:bg-selected aria-expanded:bg-hover aria-expanded:text-fg',
        destructive:
          'bg-destructive/10 text-destructive hover:bg-destructive/15 active:bg-destructive/20 focus-visible:ring-destructive/40 dark:bg-destructive/15 dark:hover:bg-destructive/25',
        /** Something to fix now, such as signing in again: a quiet warning tone. */
        warning:
          'border-warning/30 bg-warning-soft text-warning-text hover:bg-warning-soft/70 active:bg-warning-soft/60 focus-visible:ring-warning/40',
        link: 'text-accent-text underline-offset-4 hover:underline',
      },
      size: {
        default:
          'h-8 gap-1.5 px-3 has-data-[icon=inline-end]:pr-2.5 has-data-[icon=inline-start]:pl-2.5',
        xs: "h-6 gap-1 rounded-sm px-2 text-xs has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        sm: "h-7 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 [&_svg:not([class*='size-'])]:size-4",
        lg: 'h-9 gap-2 px-3.5 text-sm has-data-[icon=inline-end]:pr-3 has-data-[icon=inline-start]:pl-3',
        icon: 'size-8',
        'icon-xs': "size-6 rounded-sm [&_svg:not([class*='size-'])]:size-3.5",
        'icon-sm': 'size-7',
        'icon-lg': 'size-9',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
);

function Button({
  className,
  variant = 'default',
  size = 'default',
  ...props
}: ButtonPrimitive.Props & VariantProps<typeof buttonVariants>) {
  return (
    <ButtonPrimitive
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}

export { Button, buttonVariants };
