// SPDX-License-Identifier: AGPL-3.0-only

import { IconDots } from '@tabler/icons-react';
import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import { Button } from '../ui/button.tsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '../ui/dropdown-menu.tsx';

/**
 * One group on a settings page: a small heading (with an optional line of help and an action
 * on the right), then its card of rows.
 */
export function SettingsSection({
  title,
  description,
  action,
  children,
  className,
  ...props
}: Omit<React.ComponentProps<'section'>, 'title'> & {
  title?: React.ReactNode;
  description?: React.ReactNode;
  /** A small control beside the heading, such as "New template". */
  action?: React.ReactNode;
}) {
  const headingId = React.useId();
  const heading = title !== undefined || action !== undefined;
  return (
    <section
      data-slot="settings-section"
      aria-labelledby={title !== undefined ? headingId : undefined}
      className={cn('flex flex-col gap-2.5 not-first:mt-3', className)}
      {...props}
    >
      {heading ? (
        <div className="flex min-h-7 items-start justify-between gap-4">
          <div className="flex min-w-0 flex-col gap-0.5">
            {title !== undefined ? (
              <h3 id={headingId} className="text-sm leading-7 font-medium text-fg">
                {title}
              </h3>
            ) : null}
            {description ? <p className="-mt-1 text-ui text-fg-tertiary">{description}</p> : null}
          </div>
          {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

/**
 * One item in a settings list (an account, a template, a calendar): optional leading mark,
 * title and one line of meta, then trailing controls. Sits in a `Card` like `CardRow`.
 */
export function SettingsListRow({
  leading,
  title,
  meta,
  children,
  className,
  ...props
}: Omit<React.ComponentProps<'div'>, 'title'> & {
  leading?: React.ReactNode;
  title: React.ReactNode;
  meta?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <div
      data-slot="card-row"
      className={cn(
        'flex min-h-13 items-center gap-3 px-(--card-spacing) py-2.5 not-last:border-b not-last:border-border',
        className,
      )}
      {...props}
    >
      {leading !== undefined ? (
        <div className="flex shrink-0 items-center text-fg-tertiary">{leading}</div>
      ) : null}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex min-w-0 items-center gap-2 text-ui font-medium text-fg">{title}</div>
        {meta ? <div className="truncate text-xs text-fg-tertiary">{meta}</div> : null}
      </div>
      {children !== undefined ? (
        <div className="flex shrink-0 items-center gap-1.5">{children}</div>
      ) : null}
    </div>
  );
}

/** A quiet message inside a settings card, such as an empty list, with an optional action. */
export function SettingsEmpty({
  children,
  action,
  icon,
  title,
  className,
  ...props
}: Omit<React.ComponentProps<'div'>, 'title'> & {
  action?: React.ReactNode;
  /** With `title`, switches to the compact centered empty state: faint icon above the title. */
  icon?: React.ReactNode;
  title?: React.ReactNode;
}) {
  if (title !== undefined) {
    return (
      <div
        data-slot="card-row"
        className={cn(
          'flex flex-col items-center gap-1 px-(--card-spacing) py-6 text-center not-last:border-b not-last:border-border',
          className,
        )}
        {...props}
      >
        {icon ? (
          <span aria-hidden className="mb-1 text-fg-faint [&_svg]:size-6">
            {icon}
          </span>
        ) : null}
        <p className="text-sm font-medium text-fg">{title}</p>
        {children ? <div className="text-ui text-pretty text-fg-tertiary">{children}</div> : null}
        {action ? <div className="mt-2 flex items-center gap-2">{action}</div> : null}
      </div>
    );
  }
  return (
    <div
      data-slot="card-row"
      className={cn(
        'flex min-h-13 items-center justify-between gap-4 px-(--card-spacing) py-3 text-ui text-fg-tertiary not-last:border-b not-last:border-border',
        className,
      )}
      {...props}
    >
      <div className="min-w-0">{children}</div>
      {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
    </div>
  );
}

/** The trailing "…" menu of a settings list row. Children are `DropdownMenuItem`s. */
export function SettingsRowMenu({
  label,
  disabled,
  children,
  ...props
}: Omit<React.ComponentProps<'button'>, 'children'> & {
  /** Accessible name, e.g. "Actions for sam@example.com". */
  label: string;
  children: React.ReactNode;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={label}
            disabled={disabled}
            className="text-fg-tertiary hover:text-fg"
            {...props}
          />
        }
      >
        <IconDots stroke={1.75} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-40">
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
