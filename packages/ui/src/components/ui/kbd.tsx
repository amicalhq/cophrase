// SPDX-License-Identifier: AGPL-3.0-only

import { cn } from '../../lib/utils.ts';

/**
 * A key cap. It adapts to where it sits: inside a tooltip it reads on the dark tooltip, inside a
 * button it becomes a small trailing hint in the button's own color (`Send ⌘↵`).
 */
function Kbd({ className, ...props }: React.ComponentProps<'kbd'>) {
  return (
    <kbd
      data-slot="kbd"
      className={cn(
        "pointer-events-none inline-flex h-5 w-fit min-w-5 items-center justify-center gap-0.5 rounded-sm border border-border bg-hover px-1 font-sans text-2xs font-medium text-fg-secondary tabular-nums select-none dark:border-border-strong/60 [&_svg:not([class*='size-'])]:size-3",
        'in-data-[slot=tooltip-content]:border-transparent in-data-[slot=tooltip-content]:bg-tooltip-foreground/15 in-data-[slot=tooltip-content]:text-tooltip-foreground dark:in-data-[slot=tooltip-content]:bg-hover',
        'in-data-[slot=button]:ms-0.5 in-data-[slot=button]:-me-1 in-data-[slot=button]:h-4.5 in-data-[slot=button]:min-w-4.5 in-data-[slot=button]:border-transparent in-data-[slot=button]:bg-fg/6 in-data-[slot=button]:text-current in-data-[slot=button]:opacity-80',
        'group-data-[variant=default]/button:bg-primary-foreground/18 group-data-[variant=default]/button:text-primary-foreground group-data-[variant=default]/button:opacity-90',
        className,
      )}
      {...props}
    />
  );
}

function KbdGroup({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <kbd
      data-slot="kbd-group"
      className={cn('inline-flex items-center gap-1', className)}
      {...props}
    />
  );
}

export { Kbd, KbdGroup };
