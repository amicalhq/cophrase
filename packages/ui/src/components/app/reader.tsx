// SPDX-License-Identifier: AGPL-3.0-only

import {
  IconArrowBackUp,
  IconArrowsDiagonal,
  IconChevronDown,
  IconChevronUp,
  IconDownload,
  IconFile,
  IconFileTypePdf,
  IconPhoto,
  IconStarFilled,
  IconX,
} from '@tabler/icons-react';
import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import { Button } from '../ui/button.tsx';
import { Kbd } from '../ui/kbd.tsx';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip.tsx';
import { SenderAvatar, type SenderAvatarImage, type SenderAvatarProps } from './sender-avatar.tsx';

export type ReaderLayout = 'full' | 'split';

export interface ReaderPaneProps extends Omit<React.ComponentProps<'section'>, 'title'> {
  /** Accessible name of the pane, usually the subject. */
  label: string;
  /** `full` replaces the list; `split` sits beside it. */
  layout: ReaderLayout;
  /** Back to the list (full view), close the thread (split) or back to split (expanded). */
  onClose: () => void;
  /** Label of the close button ("Back to list", "Close", "Back to split view"). */
  closeLabel?: string;
  onPrevious?: (() => void) | undefined;
  onNext?: (() => void) | undefined;
  /** In split view: open the thread in full view. */
  onExpand?: (() => void) | undefined;
  /** Thread actions at the end of the toolbar. */
  actions?: React.ReactNode;
  /** Kept at the bottom of the pane while the thread scrolls (the reply bar). */
  footer?: React.ReactNode;
  /** Key hints for the toolbar tooltips. */
  hints?: { close?: string; previous?: string; next?: string; expand?: string };
}

function ToolbarButton({
  label,
  shortcut,
  onClick,
  disabled,
  children,
  ...props
}: {
  label: string;
  shortcut?: string | undefined;
  onClick?: (() => void) | undefined;
  disabled?: boolean;
  children: React.ReactNode;
} & Omit<React.ComponentProps<typeof Button>, 'onClick' | 'children'>) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={label}
            disabled={disabled}
            onClick={onClick}
            className="size-7 text-fg-tertiary hover:bg-hover hover:text-fg [&_svg]:size-4"
            {...props}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {label}
        {shortcut ? <Kbd>{shortcut}</Kbd> : null}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The open thread. In full view it fills the content frame in place of the list; in split view
 * it is the pane beside the list. A toolbar (close, previous and next, the thread's actions,
 * expand), the thread in a centered reading column, and a footer kept in view at the bottom.
 */
export function ReaderPane({
  label,
  layout,
  onClose,
  closeLabel,
  onPrevious,
  onNext,
  onExpand,
  actions,
  footer,
  hints,
  className,
  children,
  ...props
}: ReaderPaneProps) {
  // A full-view toolbar is the frame's header (desktop drag region, room for the window
  // controls when the sidebar is closed); in split view it is the pane's own bar.
  const Bar = layout === 'full' ? 'header' : 'div';
  return (
    <section
      aria-label={label}
      data-slot="reader"
      data-testid="reader"
      data-layout={layout}
      className={cn(
        '@container/reader flex h-full min-h-0 min-w-0 flex-col bg-background',
        className,
      )}
      {...props}
    >
      <Bar
        data-app-region="drag"
        className="flex h-11 shrink-0 items-center gap-0.5 bg-background px-3"
      >
        <ToolbarButton
          label={closeLabel ?? (layout === 'full' ? 'Back to list' : 'Close')}
          shortcut={hints?.close ?? 'Esc'}
          onClick={onClose}
          data-testid="reader-close"
        >
          <IconX stroke={1.75} />
        </ToolbarButton>
        <ToolbarButton
          label="Previous"
          shortcut={hints?.previous}
          onClick={onPrevious}
          disabled={!onPrevious}
          data-testid="reader-previous"
        >
          <IconChevronUp stroke={1.75} />
        </ToolbarButton>
        <ToolbarButton
          label="Next"
          shortcut={hints?.next}
          onClick={onNext}
          disabled={!onNext}
          data-testid="reader-next"
        >
          <IconChevronDown stroke={1.75} />
        </ToolbarButton>
        <div className="ms-auto flex min-w-0 items-center gap-0.5">
          {actions}
          {onExpand ? (
            <ToolbarButton
              label="Expand to full view"
              shortcut={hints?.expand}
              onClick={onExpand}
              data-testid="reader-expand"
            >
              <IconArrowsDiagonal stroke={1.75} />
            </ToolbarButton>
          ) : null}
        </div>
      </Bar>
      <div
        className="flex min-h-0 flex-1 scroll-pb-20 flex-col overflow-y-auto overscroll-contain"
        data-slot="reader-scroll"
      >
        <div className="mx-auto w-full max-w-reader flex-1 px-4 pb-6 sm:px-6">{children}</div>
        {footer ? (
          <div
            data-slot="reader-footer"
            className="sticky bottom-0 z-10 mx-auto w-full max-w-reader bg-linear-to-t from-background from-70% to-transparent px-4 pt-4 pb-4 sm:px-6"
          >
            {footer}
          </div>
        ) : null}
      </div>
    </section>
  );
}

export interface ReplyBarProps extends Omit<React.ComponentProps<'div'>, 'onClick'> {
  /** "Reply to Chloé Martin" */
  prompt: string;
  /** Key hint for reply ("R"). */
  hint?: string | undefined;
  onReply: () => void;
  /** Quieter secondary actions (Reply all, Forward). */
  secondary?: React.ReactNode;
}

/** The reply bar under a thread: a field-like button that opens the inline reply. */
export function ReplyBarField({
  prompt,
  hint,
  onReply,
  secondary,
  className,
  ...props
}: ReplyBarProps) {
  return (
    <div
      data-slot="reply-bar"
      className={cn('flex items-center gap-1.5 rounded-xl', className)}
      {...props}
    >
      <button
        type="button"
        onClick={onReply}
        data-testid="reply-bar-open"
        className="flex h-10 min-w-0 flex-1 items-center gap-2.5 rounded-xl border border-border bg-background px-3.5 text-start text-sm text-fg-tertiary shadow-xs outline-none transition-colors duration-(--cp-duration-fast) hover:border-border-strong hover:text-fg-secondary focus-visible:ring-2 focus-visible:ring-ring dark:bg-panel"
      >
        <IconArrowBackUp aria-hidden className="size-4 shrink-0" stroke={1.75} />
        <span className="min-w-0 flex-1 truncate">{prompt}</span>
        {hint ? <Kbd>{hint}</Kbd> : null}
      </button>
      {secondary}
    </div>
  );
}

export interface ThreadHeadingProps extends React.ComponentProps<'header'> {
  subject: string;
  /** Mailbox, labels, message count and so on, as quiet chips. */
  meta?: React.ReactNode;
  starred?: boolean;
}

export function ThreadHeading({ subject, meta, starred, className, ...props }: ThreadHeadingProps) {
  return (
    <header className={cn('px-1 pt-5 pb-5 sm:pt-7', className)} {...props}>
      <h2 className="text-xl leading-snug font-semibold tracking-tight text-balance text-fg">
        {subject || '(no subject)'}
        {starred ? (
          <IconStarFilled
            aria-label="Starred"
            className="ms-2 inline size-4 -translate-y-0.5 text-fg-tertiary"
          />
        ) : null}
      </h2>
      {meta ? (
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-xs text-fg-secondary">
          {meta}
        </div>
      ) : null}
    </header>
  );
}

/** A quiet chip under the thread title (mailbox, label, message count). */
export function ThreadChip({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="thread-chip"
      className={cn(
        'inline-flex h-6 max-w-56 min-w-0 items-center gap-1.5 rounded-md bg-hover px-2 text-xs whitespace-nowrap text-fg-secondary',
        className,
      )}
      {...props}
    />
  );
}

export interface MessageItemProps extends Omit<React.ComponentProps<'article'>, 'title'> {
  fromName: string;
  fromEmail: string;
  /** The sender's photo or logo over the monogram. */
  avatarImage?: SenderAvatarImage | null;
  /** A mailbox-color ring around the avatar (threads opened from a unified view). */
  avatarRing?: SenderAvatarProps['ring'];
  /**
   * Wraps the expanded header's avatar, e.g. in a menu trigger (sender options). The collapsed
   * line is one button, so its avatar is never wrapped.
   */
  avatarMenu?: (avatar: React.ReactNode) => React.ReactNode;
  /** "to me, Priya" */
  recipients?: string;
  /** Full recipient details shown when the header is expanded. */
  details?: React.ReactNode;
  time: string;
  timeISO?: string;
  timeTitle?: string;
  snippet: string;
  expanded: boolean;
  onToggle?: () => void;
  unread?: boolean;
  /**
   * A draft the mail provider holds (never sent): marked "Draft" in red, in place of the sender
   * on the collapsed line and beside it when expanded.
   */
  draft?: boolean;
  /** Controls in the header row, e.g. "Load images". */
  headerActions?: React.ReactNode;
  /** A quiet control beside the time, such as the body's dark/original switch. */
  headerAccessory?: React.ReactNode;
  children?: React.ReactNode;
}

/** Messages are cards: a hairline on the frame in light, one step lighter in dark. */
const CARD = 'rounded-xl border border-border bg-background dark:border-transparent dark:bg-panel';

/**
 * One message in a thread, as a card. Collapsed: one calm line (sender, snippet, time) that
 * expands on click. Expanded: sender, recipients, time and the body.
 */
export function MessageItem({
  fromName,
  fromEmail,
  avatarImage,
  avatarRing,
  avatarMenu,
  recipients,
  details,
  time,
  timeISO,
  timeTitle,
  snippet,
  expanded,
  onToggle,
  unread = false,
  draft = false,
  headerActions,
  headerAccessory,
  children,
  className,
  ...props
}: MessageItemProps) {
  const [showDetails, setShowDetails] = React.useState(false);
  const avatar = (
    <SenderAvatar
      email={fromEmail}
      name={fromName}
      size={28}
      image={avatarImage}
      ring={avatarRing}
    />
  );
  const timeEl = (
    <time
      {...(timeISO ? { dateTime: timeISO } : {})}
      {...(timeTitle ? { title: timeTitle } : {})}
      className="shrink-0 text-xs text-fg-tertiary tabular-nums"
    >
      {time}
    </time>
  );

  const draftMark = draft ? (
    <span data-slot="message-draft" className="shrink-0 text-xs font-medium text-destructive">
      Draft
    </span>
  ) : null;

  if (!expanded) {
    return (
      <article
        data-slot="message"
        data-state="collapsed"
        {...(draft ? { 'data-draft': '' } : {})}
        className={cn(CARD, 'transition-colors hover:bg-hover', className)}
        {...props}
      >
        <button
          type="button"
          onClick={onToggle}
          className="flex h-message-row w-full items-center gap-3 rounded-xl px-message-pad text-start outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {avatar}
          <span
            className={cn(
              'w-28 shrink-0 truncate text-sm sm:w-36',
              draft ? 'text-destructive' : 'text-fg',
              unread && !draft ? 'font-semibold' : 'font-medium',
            )}
          >
            {draft ? 'Draft' : fromName || fromEmail}
          </span>
          <span className="min-w-0 flex-1 truncate text-sm text-fg-tertiary">{snippet}</span>
          {timeEl}
        </button>
      </article>
    );
  }

  return (
    <article
      data-slot="message"
      data-state="expanded"
      {...(draft ? { 'data-draft': '' } : {})}
      className={cn(CARD, 'px-message-pad pt-message-pad pb-message-pad-end', className)}
      {...props}
    >
      <div className="flex items-start gap-3">
        {avatarMenu ? avatarMenu(avatar) : avatar}
        <div className="@container min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <button
              type="button"
              onClick={onToggle}
              className="min-w-0 truncate text-start text-sm font-semibold text-fg outline-none hover:underline focus-visible:underline"
              title={fromEmail}
            >
              {fromName || fromEmail}
            </button>
            {draftMark}
            {fromName ? (
              <span className="hidden min-w-0 truncate text-xs text-fg-tertiary @sm:inline">
                {fromEmail}
              </span>
            ) : null}
            <span className="ms-auto flex shrink-0 items-center gap-2">
              {headerAccessory}
              {timeEl}
            </span>
          </div>
          {recipients ? (
            <button
              type="button"
              onClick={() => setShowDetails((v) => !v)}
              aria-expanded={showDetails}
              className="mt-0.5 max-w-full truncate text-start text-xs text-fg-tertiary outline-none hover:text-fg-secondary focus-visible:text-fg-secondary"
            >
              {recipients}
            </button>
          ) : null}
          {showDetails && details ? (
            <div className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 rounded-md bg-hover px-3 py-2 text-xs text-fg-secondary">
              {details}
            </div>
          ) : null}
        </div>
      </div>
      {headerActions ? <div className="mt-3 flex items-center gap-2">{headerActions}</div> : null}
      <div className="mt-4">{children}</div>
    </article>
  );
}

export interface AttachmentChipProps extends Omit<React.ComponentProps<'a'>, 'children'> {
  filename: string;
  mimeType: string;
  size: string;
}

/** A downloadable attachment: icon, name and size, with a download affordance on hover. */
export function AttachmentChip({
  filename,
  mimeType,
  size,
  className,
  ...props
}: AttachmentChipProps) {
  const Icon = mimeType.startsWith('image/')
    ? IconPhoto
    : mimeType === 'application/pdf'
      ? IconFileTypePdf
      : IconFile;
  return (
    <a
      data-slot="attachment"
      className={cn(
        'group/attachment flex h-11 w-60 max-w-full min-w-0 items-center gap-2.5 rounded-lg border border-border bg-app px-2.5 text-sm text-fg outline-none transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring',
        className,
      )}
      {...props}
    >
      <Icon className="size-5 shrink-0 text-fg-tertiary" stroke={1.5} />
      <span className="flex min-w-0 flex-1 flex-col leading-tight">
        <span className="truncate text-sm">{filename}</span>
        <span className="text-xs text-fg-tertiary tabular-nums">{size}</span>
      </span>
      <IconDownload
        aria-hidden
        className="size-4 shrink-0 text-fg-tertiary opacity-0 transition-opacity group-hover/attachment:opacity-100 group-focus-visible/attachment:opacity-100"
        stroke={1.75}
      />
    </a>
  );
}

/** A quiet, inline notice line (e.g. "Images are hidden"). */
export function InlineNotice({
  icon,
  children,
  action,
  className,
  ...props
}: { icon?: React.ReactNode; action?: React.ReactNode } & React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="inline-notice"
      className={cn(
        'flex min-h-9 items-center gap-2 rounded-md bg-hover px-3 py-1.5 text-sm text-fg-secondary [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-fg-tertiary',
        className,
      )}
      {...props}
    >
      {icon}
      <div className="min-w-0 flex-1">{children}</div>
      {action}
    </div>
  );
}
