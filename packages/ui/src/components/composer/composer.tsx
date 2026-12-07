// SPDX-License-Identifier: AGPL-3.0-only

import {
  IconAlertTriangle,
  IconArrowsDiagonal,
  IconArrowsDiagonalMinimize2,
  IconDots,
  IconFile,
  IconMinus,
  IconPhoto,
  IconX,
} from '@tabler/icons-react';
import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import { Button } from '../ui/button.tsx';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip.tsx';

/** `panel` fills a floating panel above the tray; the panel itself is the app's container. */
export type ComposerMode = 'panel' | 'fullscreen' | 'inline';

export interface ComposerSurfaceProps extends Omit<React.ComponentProps<'section'>, 'title'> {
  mode: ComposerMode;
  /** Accessible name ("New message", "Reply to …"). */
  label: string;
  /** Title in the header bar (panel and full screen). */
  title?: React.ReactNode;
  /** Status next to the title ("Saved", "Saving…"). */
  status?: React.ReactNode;
  onClose: () => void;
  onToggleFullscreen?: () => void;
  /** Back to the tray, as a pill (an inline reply too). */
  onMinimize?: () => void;
  footer: React.ReactNode;
}

function IconButton({
  label,
  shortcut,
  onClick,
  children,
}: {
  label: string;
  shortcut?: string | undefined;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={label}
            onClick={onClick}
            className="text-fg-tertiary hover:bg-hover hover:text-fg"
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {label}
        {shortcut ? <span className="ms-1 text-fg-faint">{shortcut}</span> : null}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The composer's frame: the inside of a panel above the tray (new mail, opened drafts), the whole
 * window (full screen: one centered column) or a card in the reader (inline reply). Not modal:
 * the rest of the app stays usable. Fields, editor and footer sit on one surface, without
 * dividers.
 */
export function ComposerSurface({
  mode,
  label,
  title,
  status,
  onClose,
  onToggleFullscreen,
  onMinimize,
  footer,
  className,
  children,
  ...props
}: ComposerSurfaceProps) {
  const column = mode === 'fullscreen' && 'mx-auto w-full max-w-180';
  return (
    <section
      aria-label={label}
      data-slot="composer"
      data-testid="composer"
      data-mode={mode}
      className={cn(
        'flex min-h-0 flex-col text-fg',
        mode === 'panel' && 'size-full bg-overlay',
        mode === 'fullscreen' &&
          'fixed inset-0 z-40 bg-background animate-in fade-in-0 zoom-in-99 duration-(--cp-duration-base) ease-(--cp-ease)',
        // Inline: a compact card in the thread's reading column; its footer stays in view.
        mode === 'inline' && 'mb-2 scroll-mb-4 rounded-xl border border-border bg-panel',
        className,
      )}
      {...props}
    >
      <div
        className={cn(
          'flex shrink-0 items-center gap-0.5 px-2',
          mode === 'inline' ? 'h-9 pt-1' : mode === 'fullscreen' ? 'h-12' : 'h-10',
        )}
      >
        <div className="flex min-w-0 flex-1 items-baseline gap-2 ps-2">
          <span
            className={cn(
              'min-w-0 truncate',
              mode === 'inline' ? 'text-xs text-fg-tertiary' : 'text-ui font-medium',
            )}
          >
            {title ?? label}
          </span>
          {/* Always rendered so screen readers hear changes ("Saving…", "Saved"). */}
          <span
            className="shrink-0 text-xs text-fg-tertiary empty:hidden"
            data-testid="composer-status"
            role="status"
            aria-live="polite"
          >
            {status}
          </span>
        </div>
        {onMinimize ? (
          <IconButton label="Minimize" onClick={onMinimize}>
            <IconMinus stroke={1.75} />
          </IconButton>
        ) : null}
        {onToggleFullscreen ? (
          <IconButton
            label={mode === 'fullscreen' ? 'Exit full screen' : 'Full screen'}
            onClick={onToggleFullscreen}
          >
            {mode === 'fullscreen' ? (
              <IconArrowsDiagonalMinimize2 stroke={1.75} />
            ) : (
              <IconArrowsDiagonal stroke={1.75} />
            )}
          </IconButton>
        ) : null}
        <IconButton label="Close" shortcut="Esc" onClick={onClose}>
          <IconX stroke={1.75} />
        </IconButton>
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <div className={cn('flex min-h-full flex-1 flex-col', column)}>{children}</div>
      </div>
      <div
        data-slot="composer-footer"
        className={cn(
          'shrink-0 px-3 pt-1.5 pb-2.5',
          mode === 'fullscreen' && 'pb-4',
          mode === 'inline' && 'sticky bottom-0 z-10 rounded-b-xl bg-panel',
          column,
        )}
      >
        {footer}
      </div>
    </section>
  );
}

export interface ComposerFieldProps extends React.ComponentProps<'div'> {
  /** "From", "Subject". */
  label: React.ReactNode;
  /** Id of the control the label names. */
  htmlFor?: string;
  trailing?: React.ReactNode;
}

/**
 * One property row of the composer (From, Subject; recipients use `RecipientField` with the same
 * label column). No divider: the label column and spacing carry the structure, and the row only
 * changes when it holds focus.
 */
export function ComposerField({
  label,
  htmlFor,
  trailing,
  className,
  children,
  ...props
}: ComposerFieldProps) {
  return (
    <div
      data-slot="composer-field"
      className={cn('group/field flex min-h-8 items-center gap-2 px-4 text-ui', className)}
      {...props}
    >
      <label
        htmlFor={htmlFor}
        className="w-14 shrink-0 text-fg-tertiary transition-colors group-focus-within/field:text-fg-secondary"
      >
        {label}
      </label>
      <div className="flex min-w-0 flex-1 items-center">{children}</div>
      {trailing ? <div className="flex shrink-0 items-center gap-0.5">{trailing}</div> : null}
    </div>
  );
}

/** Classes that line a `RecipientField` up with `ComposerField` rows. */
export const COMPOSER_RECIPIENT_ROW = {
  className: 'group/field min-h-8 gap-2 px-4 py-1 text-ui',
  labelClassName:
    'w-14 pt-0.5 text-ui text-fg-tertiary transition-colors group-focus-within/field:text-fg-secondary',
} as const;

export interface AttachmentTileProps {
  filename: string;
  size: string;
  mimeType: string;
  /** 0–1 while uploading. */
  progress?: number | undefined;
  error?: string | undefined;
  onRemove?: () => void;
  onRetry?: () => void;
}

/** An attachment chip in the composer: name, size, upload progress or error, remove. */
export function AttachmentTile({
  filename,
  size,
  mimeType,
  progress,
  error,
  onRemove,
  onRetry,
}: AttachmentTileProps) {
  const Icon = error ? IconAlertTriangle : mimeType.startsWith('image/') ? IconPhoto : IconFile;
  const uploading = progress !== undefined && progress < 1 && !error;
  const percent = Math.round((progress ?? 0) * 100);
  return (
    <div
      data-testid="attachment-tile"
      data-state={error ? 'error' : uploading ? 'uploading' : 'ready'}
      title={error ?? filename}
      className={cn(
        'group/tile relative inline-flex h-7 max-w-60 items-center gap-1.5 overflow-hidden rounded-md ps-2 pe-1 text-xs',
        error ? 'bg-destructive/10 text-destructive' : 'bg-hover text-fg',
      )}
    >
      <Icon className="size-3.5 shrink-0 opacity-80" stroke={1.75} />
      <span className="min-w-0 truncate font-medium">{filename}</span>
      <span
        className={cn('shrink-0 tabular-nums', error ? 'text-destructive' : 'text-fg-tertiary')}
      >
        {error ? 'Failed' : uploading ? `${percent}%` : size}
      </span>
      {error && onRetry ? (
        <Button size="xs" variant="ghost" className="h-5 px-1.5" onClick={onRetry}>
          Retry
        </Button>
      ) : null}
      {onRemove ? (
        <button
          type="button"
          aria-label={`Remove ${filename}`}
          onClick={onRemove}
          className="flex size-5 shrink-0 items-center justify-center rounded-sm text-fg-tertiary outline-none hover:bg-selected hover:text-fg focus-visible:ring-2 focus-visible:ring-ring"
        >
          <IconX className="size-3" stroke={2} />
        </button>
      ) : null}
      {uploading ? (
        <div
          role="progressbar"
          aria-label={`Uploading ${filename}`}
          aria-valuenow={percent}
          aria-valuemin={0}
          aria-valuemax={100}
          className="absolute inset-x-0 bottom-0 h-0.5 bg-selected"
        >
          <div
            className="h-full bg-brand transition-[width] duration-(--cp-duration-fast)"
            style={{ width: `${percent}%` }}
          />
        </div>
      ) : null}
    </div>
  );
}

export interface ComposerQuoteProps {
  /** "On …, … wrote:" or the forwarded-message header. */
  attribution: string;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  /** Leave the quote out of the message. */
  onOmit?: () => void;
  onRestore?: () => void;
  omitted: boolean;
  /** Convert into editable text (once; lossy). */
  onEdit?: () => void;
  children?: React.ReactNode;
}

/** The quoted original under the editor: collapsed, shown read-only, or left out. */
export function ComposerQuote({
  attribution,
  expanded,
  onExpandedChange,
  onOmit,
  onRestore,
  omitted,
  onEdit,
  children,
}: ComposerQuoteProps) {
  if (omitted) {
    return (
      <div className="px-3 pb-2" data-testid="composer-quote" data-state="omitted">
        <Button
          size="xs"
          variant="ghost"
          className="text-fg-tertiary hover:text-fg"
          onClick={onRestore}
        >
          Include quoted text
        </Button>
      </div>
    );
  }
  return (
    <div
      className="px-3 pb-2"
      data-testid="composer-quote"
      data-state={expanded ? 'expanded' : 'collapsed'}
    >
      <div className="flex flex-wrap items-center gap-0.5 text-fg-tertiary">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="xs"
                variant="ghost"
                aria-expanded={expanded}
                aria-label={expanded ? 'Hide quoted text' : 'Show quoted text'}
                onClick={() => onExpandedChange(!expanded)}
                className="bg-hover px-1.5 text-fg-tertiary hover:bg-selected hover:text-fg"
              />
            }
          >
            <IconDots stroke={2} />
          </TooltipTrigger>
          <TooltipContent side="top">
            {expanded ? 'Hide quoted text' : 'Show quoted text'}
          </TooltipContent>
        </Tooltip>
        {expanded && onEdit ? (
          <Button
            size="xs"
            variant="ghost"
            className="text-fg-tertiary hover:text-fg"
            onClick={onEdit}
          >
            Edit quoted text
          </Button>
        ) : null}
        {onOmit ? (
          <Button
            size="xs"
            variant="ghost"
            className="text-fg-tertiary hover:text-fg"
            onClick={onOmit}
          >
            Remove quoted text
          </Button>
        ) : null}
      </div>
      {expanded ? (
        <div className="mt-2 ms-1 border-s-2 border-border ps-3">
          <p className="mb-1 text-xs text-fg-tertiary">{attribution}</p>
          {children}
        </div>
      ) : null}
    </div>
  );
}
