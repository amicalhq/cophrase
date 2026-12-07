// SPDX-License-Identifier: AGPL-3.0-only

import * as React from 'react';
import { cn } from '../../lib/utils.ts';

function Card({
  className,
  size = 'default',
  ...props
}: React.ComponentProps<'div'> & { size?: 'default' | 'sm' }) {
  return (
    <div
      data-slot="card"
      data-size={size}
      className={cn(
        'group/card flex flex-col gap-(--card-spacing) overflow-hidden rounded-lg bg-card py-(--card-spacing) text-ui text-card-foreground ring-1 ring-border [--card-spacing:--spacing(4)] has-data-[slot=card-footer]:pb-0 has-[>img:first-child]:pt-0 has-[>[data-slot=card-row]]:gap-0 has-[>[data-slot=card-row]:first-child]:pt-0 has-[>[data-slot=card-row]:last-child]:pb-0 data-[size=sm]:[--card-spacing:--spacing(3)] data-[size=sm]:has-data-[slot=card-footer]:pb-0 *:[img:first-child]:rounded-t-lg *:[img:last-child]:rounded-b-lg',
        className,
      )}
      {...props}
    />
  );
}

function CardHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="card-header"
      className={cn(
        'group/card-header @container/card-header grid auto-rows-min items-start gap-0.5 rounded-t-lg px-(--card-spacing) has-data-[slot=card-action]:grid-cols-[1fr_auto] has-data-[slot=card-description]:grid-rows-[auto_auto] [.border-b]:pb-(--card-spacing)',
        className,
      )}
      {...props}
    />
  );
}

function CardTitle({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="card-title"
      className={cn('text-sm leading-5 font-medium text-fg', className)}
      {...props}
    />
  );
}

function CardDescription({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="card-description"
      className={cn('text-ui text-fg-tertiary', className)}
      {...props}
    />
  );
}

function CardAction({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="card-action"
      className={cn('col-start-2 row-span-2 row-start-1 self-start justify-self-end', className)}
      {...props}
    />
  );
}

function CardContent({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div data-slot="card-content" className={cn('px-(--card-spacing)', className)} {...props} />
  );
}

function CardFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="card-footer"
      className={cn(
        'flex items-center rounded-b-lg border-t border-border px-(--card-spacing) py-2.5',
        className,
      )}
      {...props}
    />
  );
}

/**
 * One setting inside a card: label and description on the left, the control on the right.
 * Rows sit flush to the card's edges, separated by hairlines; a card that holds only rows
 * drops its own vertical padding.
 */
function CardRow({
  label,
  description,
  htmlFor,
  children,
  className,
  ...props
}: Omit<React.ComponentProps<'div'>, 'children'> & {
  label: React.ReactNode;
  description?: React.ReactNode;
  /** Id of the control, so the label is clickable and names it. */
  htmlFor?: string;
  children?: React.ReactNode;
}) {
  return (
    <div
      data-slot="card-row"
      className={cn(
        'flex min-h-setting-row items-center justify-between gap-6 px-(--card-spacing) py-2.5 not-last:border-b not-last:border-border',
        className,
      )}
      {...props}
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        {htmlFor ? (
          <label htmlFor={htmlFor} className="text-ui font-medium text-fg">
            {label}
          </label>
        ) : (
          <div className="text-ui font-medium text-fg">{label}</div>
        )}
        {description ? <div className="text-xs text-fg-tertiary">{description}</div> : null}
      </div>
      {children !== undefined ? (
        <div className="flex shrink-0 items-center gap-2">{children}</div>
      ) : null}
    </div>
  );
}

export {
  Card,
  CardHeader,
  CardFooter,
  CardTitle,
  CardAction,
  CardDescription,
  CardContent,
  CardRow,
};
