// SPDX-License-Identifier: AGPL-3.0-only

import { mergeProps } from '@base-ui/react/merge-props';
import { useRender } from '@base-ui/react/use-render';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '../../lib/utils.ts';

/** Badges stay quiet: tinted or neutral fills, never a loud solid color. */
const badgeVariants = cva(
  'group/badge inline-flex h-5 w-fit shrink-0 items-center justify-center gap-1 overflow-hidden rounded-md border border-transparent px-1.5 text-xs font-medium whitespace-nowrap tabular-nums transition-colors focus-visible:ring-2 focus-visible:ring-ring has-data-[icon=inline-end]:pr-1 has-data-[icon=inline-start]:pl-1 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 [&>svg]:pointer-events-none [&>svg]:size-3!',
  {
    variants: {
      variant: {
        default: 'bg-accent-soft text-accent-text [a]:hover:bg-accent-soft/80',
        secondary: 'bg-selected text-fg-secondary [a]:hover:bg-hover',
        destructive:
          'bg-destructive/10 text-destructive dark:bg-destructive/15 [a]:hover:bg-destructive/20',
        outline:
          'border-border text-fg-secondary dark:border-border-strong [a]:hover:bg-hover [a]:hover:text-fg',
        ghost: 'text-fg-secondary hover:bg-hover hover:text-fg',
        link: 'text-accent-text underline-offset-4 hover:underline',
        success: 'bg-event-green-soft text-event-green-text',
        warning: 'bg-event-amber/12 text-event-amber-text',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
);

function Badge({
  className,
  variant = 'default',
  render,
  ...props
}: useRender.ComponentProps<'span'> & VariantProps<typeof badgeVariants>) {
  return useRender({
    defaultTagName: 'span',
    props: mergeProps<'span'>(
      {
        className: cn(badgeVariants({ variant }), className),
      },
      props,
    ),
    render,
    state: {
      slot: 'badge',
      variant,
    },
  });
}

export { Badge, badgeVariants };
