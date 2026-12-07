// SPDX-License-Identifier: AGPL-3.0-only

import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import {
  SenderAvatar,
  type SenderAvatarImage,
  type SenderAvatarProps,
  type SenderAvatarSize,
} from './sender-avatar.tsx';

export interface ListRowProps extends Omit<React.ComponentProps<'div'>, 'children'> {
  /** Sender or author; drives the avatar's initials. */
  primary: React.ReactNode;
  /** Name for the avatar initials when `primary` is not plain text. */
  avatarName?: string;
  /** The sender's address: the monogram's tone (and initials without a name). */
  avatarEmail?: string;
  /** A photo or logo over the monogram. */
  avatarImage?: SenderAvatarImage | null;
  /** Avatar size (default 20). */
  avatarSize?: SenderAvatarSize;
  /** A mailbox-color ring around the avatar. */
  avatarRing?: SenderAvatarProps['ring'];
  /** Replaces the avatar entirely. */
  leading?: React.ReactNode;
  subject?: React.ReactNode;
  preview?: React.ReactNode;
  time?: React.ReactNode;
  /** `dateTime` for the `<time>` element. */
  timeISO?: string;
  unread?: boolean;
  selected?: boolean;
  /** Small muted markers before the time (attachment, star, mailbox color). */
  indicators?: React.ReactNode;
  /**
   * Buttons shown on hover and keyboard focus. They take the place of the markers and the
   * time, in space the row keeps for them, so they never cover the preview.
   */
  actions?: React.ReactNode;
  /** Opening the row (click, Enter). Without it the row is static. */
  onOpen?: () => void;
  /** Accessible label for the open button. Defaults to the primary and subject text. */
  openLabel?: string;
  /**
   * Read after the primary and subject in the open button's default label, for context only
   * shown visually (e.g. the mailbox a ring's color stands for).
   */
  labelSuffix?: string | undefined;
  /**
   * `fixed` (default) gives the primary a fixed width so subjects line up across rows, as in an
   * inbox. `auto` sizes it to its content (up to 11rem) for lists where the primary is short or
   * repeated.
   */
  primaryWidth?: 'fixed' | 'auto';
  /**
   * `line` (default): everything on one line. `stacked`: two lines (primary and time, then
   * subject and preview), for narrow lists such as the one beside an open thread.
   */
  layout?: 'line' | 'stacked';
}

/**
 * List row: avatar, primary, subject, muted preview, markers and time, hover actions. Unread
 * rows use text weight, not color; rows have no dividers. The open action is a full-row button
 * behind the content so hover actions stay separate, valid interactive elements.
 */
export function ListRow({
  primary,
  avatarName,
  avatarEmail,
  avatarImage,
  avatarSize = 20,
  avatarRing,
  leading,
  subject,
  preview,
  time,
  timeISO,
  unread = false,
  selected = false,
  indicators,
  actions,
  onOpen,
  openLabel,
  labelSuffix,
  primaryWidth = 'fixed',
  layout = 'line',
  className,
  ...props
}: ListRowProps) {
  const name = avatarName ?? (typeof primary === 'string' ? primary : '');
  // Without an explicit label, the open button is named by the primary and subject text.
  const id = React.useId();
  const primaryId = `${id}-primary`;
  const subjectId = `${id}-subject`;
  const suffixId = `${id}-suffix`;
  const labelledBy = [primaryId, subject !== undefined && subjectId, labelSuffix && suffixId]
    .filter(Boolean)
    .join(' ');
  const stacked = layout === 'stacked';
  const weight = unread ? 'font-semibold' : 'font-normal';

  const avatar = (
    <div
      className={cn(
        'pointer-events-none relative flex shrink-0 items-center',
        stacked && 'self-start pt-0.5',
      )}
    >
      {leading ?? (
        <SenderAvatar
          email={avatarEmail ?? name}
          name={name}
          size={avatarSize}
          image={avatarImage}
          ring={avatarRing}
        />
      )}
    </div>
  );
  const primaryEl = (
    <span
      id={primaryId}
      className={cn(
        'truncate text-fg',
        stacked
          ? 'min-w-0 flex-1'
          : primaryWidth === 'fixed'
            ? 'w-28 shrink-0 sm:w-44'
            : 'max-w-44 shrink-0',
        weight,
      )}
    >
      {primary}
    </span>
  );
  const subjectEl =
    subject !== undefined ? (
      <span id={subjectId} className={cn('max-w-full shrink-0 truncate text-fg', weight)}>
        {subject}
      </span>
    ) : null;
  const previewEl =
    preview !== undefined ? (
      <span className="min-w-0 flex-1 truncate text-fg-tertiary">{preview}</span>
    ) : null;
  // Markers and time; with actions, they fade out on hover and the actions fade in, in a column
  // wide enough for both.
  const meta = (
    <div
      className={cn(
        'pointer-events-none relative flex shrink-0 items-center justify-end',
        actions && 'min-w-row-actions',
      )}
    >
      <div
        className={cn(
          'pointer-events-none flex items-center gap-2 transition-opacity duration-(--cp-duration-fast)',
          actions && 'group-hover/row:opacity-0 group-focus-within/row:opacity-0',
        )}
      >
        {indicators ? (
          <span
            data-slot="list-row-indicators"
            className="flex items-center gap-1.5 text-fg-tertiary [&_svg]:size-3.5"
          >
            {indicators}
          </span>
        ) : null}
        {time !== undefined ? (
          <time
            {...(timeISO ? { dateTime: timeISO } : {})}
            className={cn(
              'text-xs whitespace-nowrap text-fg-tertiary tabular-nums',
              unread && 'font-medium text-fg-secondary',
            )}
          >
            {time}
          </time>
        ) : null}
      </div>
      {actions ? (
        <div
          data-slot="list-row-actions"
          className="pointer-events-auto absolute inset-y-0 end-0 flex items-center gap-0.5 opacity-0 transition-opacity duration-(--cp-duration-fast) group-hover/row:opacity-100 group-focus-within/row:opacity-100"
        >
          {actions}
        </div>
      ) : null}
    </div>
  );

  return (
    <div
      role="listitem"
      data-slot="list-row"
      data-layout={layout}
      data-unread={unread || undefined}
      data-selected={selected || undefined}
      className={cn(
        'group/row relative flex min-w-0 gap-3 rounded-md px-2 text-ui transition-colors duration-(--cp-duration-fast)',
        stacked ? 'h-row-stacked items-start py-2' : 'h-row items-center',
        'hover:bg-hover data-selected:bg-selected has-[[data-slot=list-row-open]:focus-visible]:bg-selected',
        className,
      )}
      {...props}
    >
      {onOpen ? (
        <button
          type="button"
          data-slot="list-row-open"
          {...(openLabel ? { 'aria-label': openLabel } : { 'aria-labelledby': labelledBy })}
          aria-current={selected || undefined}
          onClick={onOpen}
          className="absolute inset-0 rounded-md outline-none before:absolute before:inset-y-2 before:start-0 before:w-0.5 before:rounded-full before:bg-brand before:opacity-0 focus-visible:before:opacity-100"
        />
      ) : null}
      {labelSuffix ? (
        <span id={suffixId} hidden>
          {labelSuffix}
        </span>
      ) : null}

      {avatar}

      {stacked ? (
        <div className="pointer-events-none relative flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="pointer-events-none flex min-w-0 flex-1">{primaryEl}</span>
            {meta}
          </div>
          <div className="pointer-events-none flex min-w-0 items-baseline gap-2">
            {subjectEl}
            {previewEl}
          </div>
        </div>
      ) : (
        <>
          <div className="pointer-events-none relative flex min-w-0 flex-1 items-baseline gap-3">
            {primaryEl}
            <span className="flex min-w-0 flex-1 items-baseline gap-2">
              {subjectEl}
              {previewEl}
            </span>
          </div>
          {meta}
        </>
      )}
    </div>
  );
}

/** Container for `ListRow`s with list semantics. */
export function ListRows({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      role="list"
      data-slot="list-rows"
      className={cn('flex flex-col px-gutter', className)}
      {...props}
    />
  );
}
