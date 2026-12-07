// SPDX-License-Identifier: AGPL-3.0-only

import { IconAlertTriangle } from '@tabler/icons-react';
import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import { Button } from '../ui/button.tsx';
import { Skeleton } from '../ui/skeleton.tsx';

export interface NoticeProps extends Omit<React.ComponentProps<'div'>, 'title'> {
  title: React.ReactNode;
  /** A muted icon above the title (decorative). */
  icon?: React.ReactNode;
}

/** A calm, centered message for empty, offline or unavailable states. */
export function Notice({ title, icon, children, className, ...props }: NoticeProps) {
  return (
    <div
      data-slot="notice"
      className={cn('flex flex-1 items-center justify-center px-gutter py-24', className)}
      {...props}
    >
      <div className="flex max-w-sm flex-col items-center gap-1.5 text-center">
        {icon ? (
          <span aria-hidden className="mb-1.5 text-fg-faint [&_svg]:size-7">
            {icon}
          </span>
        ) : null}
        <p className="text-sm font-medium text-fg">{title}</p>
        {children ? <div className="text-ui text-pretty text-fg-tertiary">{children}</div> : null}
      </div>
    </div>
  );
}

export interface ErrorStateProps extends Omit<NoticeProps, 'icon' | 'children'> {
  /** Why it failed, in plain words (from the app's error message table). */
  message?: React.ReactNode;
  onRetry?: (() => void) | undefined;
  retryLabel?: string;
  /** Extra actions beside Try again. */
  actions?: React.ReactNode;
}

/** A screen or list that couldn't load: what failed, why, and a way to try again. */
export function ErrorState({
  message,
  onRetry,
  retryLabel = 'Try again',
  actions,
  ...props
}: ErrorStateProps) {
  return (
    <Notice data-state="error" icon={<IconAlertTriangle stroke={1.5} />} {...props}>
      {message ? <p role="alert">{message}</p> : null}
      {onRetry || actions ? (
        <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
          {onRetry ? (
            <Button variant="outline" size="sm" onClick={onRetry}>
              {retryLabel}
            </Button>
          ) : null}
          {actions}
        </div>
      ) : null}
    </Notice>
  );
}

/** Placeholder rows shaped like `ListRow`, for first loads. */
export function SkeletonRows({
  count = 4,
  className,
  ...props
}: React.ComponentProps<'div'> & { count?: number }) {
  return (
    <div
      aria-hidden
      data-slot="skeleton-rows"
      className={cn('flex flex-col px-gutter', className)}
      {...props}
    >
      {Array.from({ length: count }, (_, i) => (
        // The same geometry as a thread row (list-row.tsx): 28px avatar, a sender column of the
        // row's width, the subject after it, and the date at the end.
        <div key={i} className="flex h-row items-center gap-3 px-2">
          <Skeleton className="size-7 shrink-0 rounded-full" />
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <div className="w-28 shrink-0 sm:w-44">
              <Skeleton className="h-2.5 w-24" />
            </div>
            <Skeleton className="h-2.5 flex-1" style={{ maxWidth: `${50 - (i % 4) * 8}%` }} />
          </div>
          <Skeleton className="h-2.5 w-10 shrink-0" />
        </div>
      ))}
    </div>
  );
}

export interface SyncStatusLineProps extends React.ComponentProps<'div'> {
  label: string;
  /** `ok` shows the accent dot; `muted` a faint one (connecting, offline). */
  tone: 'ok' | 'muted';
}

/** A one-line connection/sync status, for the sidebar footer. */
export function SyncStatusLine({ label, tone, className, ...props }: SyncStatusLineProps) {
  return (
    <div
      data-slot="sync-status"
      className={cn('flex items-center gap-2 px-2 py-1 text-xs text-fg-tertiary', className)}
      {...props}
    >
      <span
        aria-hidden
        className={cn('size-1.5 rounded-full', tone === 'ok' ? 'bg-primary' : 'bg-fg-faint')}
      />
      <span role="status">{label}</span>
    </div>
  );
}
