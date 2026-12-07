// SPDX-License-Identifier: AGPL-3.0-only

// Shared pieces for the AI settings and edit screens, so they read as one calm system: grouped
// cards of rows without dividers (hover surface, quiet trailing actions), compact empty states,
// and editors made of property rows under a large title field, saved with ⌘↵.
import { EFFECT_LABELS } from '@cophrase/client';
import type { ToolEffect } from '@cophrase/contracts';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
  Button,
  Card,
  CardContent,
  cn,
  Kbd,
  SettingsEmpty,
  SettingsSection,
} from '@cophrase/ui';
import { IconChevronLeft, IconSelector, IconTrash } from '@tabler/icons-react';
import * as React from 'react';
import { useState } from 'react';

/**
 * One group on a page: a heading (title, a line of help, one action) above a card holding a list
 * of rows, or an editor. Without a title it is just the card.
 */
export function Section({
  title,
  description,
  action,
  children,
  className,
  contentClassName,
  ...props
}: Omit<React.ComponentProps<'section'>, 'title'> & {
  title?: React.ReactNode;
  description?: React.ReactNode;
  /** One action at the heading's end (the page's primary action, usually). */
  action?: React.ReactNode;
  contentClassName?: string;
}) {
  return (
    <SettingsSection
      title={title}
      description={description}
      action={action}
      className={className}
      {...props}
    >
      <Card>
        <CardContent className={cn('flex flex-col', contentClassName)}>{children}</CardContent>
      </Card>
    </SettingsSection>
  );
}

/** Rows in a section: no dividers, the hover surface carries the structure. */
export function Rows({ className, ...props }: React.ComponentProps<'ul'>) {
  return <ul className={cn('-mx-2 flex flex-col gap-px', className)} {...props} />;
}

/**
 * One item: title (with quiet badges) and a meta line, opening its editor on click; trailing
 * controls (a switch) stay visible, secondary actions show on hover or focus.
 */
export function Row({
  title,
  badges,
  meta,
  onOpen,
  openLabel,
  openTestId,
  trailing,
  actions,
  open = false,
  wrap = false,
  below,
  className,
  children,
  ...props
}: Omit<React.ComponentProps<'li'>, 'title'> & {
  title: React.ReactNode;
  badges?: React.ReactNode;
  meta?: React.ReactNode;
  onOpen?: () => void;
  /** Accessible name of the open button ("Edit Receipts"). */
  openLabel?: string;
  openTestId?: string;
  /** Always visible (a switch, a status). */
  trailing?: React.ReactNode;
  /** Shown on hover and focus (export, delete). */
  actions?: React.ReactNode;
  /** The title wraps instead of truncating (a memory, a sentence). */
  wrap?: boolean;
  /** The row is expanded (its editor shows in `below`). */
  open?: boolean;
  /** Content under the row's line, inside the item (an inline editor). */
  below?: React.ReactNode;
}) {
  return (
    <li
      data-open={open || undefined}
      className={cn(
        'group/row flex flex-col rounded-md data-open:bg-hover/60',
        onOpen && !open ? 'hover:bg-hover' : '',
        className,
      )}
      {...props}
    >
      <div className="relative flex min-h-11 items-center gap-3 px-2 py-1.5">
        {onOpen ? (
          <button
            type="button"
            aria-label={openLabel}
            aria-expanded={below === undefined ? undefined : open}
            data-testid={openTestId}
            className="absolute inset-0 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onOpen}
          />
        ) : null}
        <div className="pointer-events-none relative flex min-w-0 flex-1 flex-col">
          <div className="flex min-w-0 items-center gap-2 text-ui font-medium text-fg">
            <span className={wrap ? 'font-normal whitespace-pre-wrap' : 'truncate'}>{title}</span>
            {badges}
          </div>
          {meta ? <div className="truncate text-xs text-fg-tertiary">{meta}</div> : null}
          {children}
        </div>
        {actions ? (
          <div className="relative flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity duration-(--cp-duration-fast) group-focus-within/row:opacity-100 group-hover/row:opacity-100 pointer-coarse:opacity-100">
            {actions}
          </div>
        ) : null}
        {trailing ? (
          <div className="relative flex shrink-0 items-center gap-2">{trailing}</div>
        ) : null}
      </div>
      {open && below ? <div className="px-2 pt-2 pb-3">{below}</div> : null}
    </li>
  );
}

/**
 * An empty list. With `title` it is the shared compact empty state (icon, title, one line of
 * help, the section's action), filling the card; without, a quiet one-line message with at most
 * one action.
 */
export function EmptyLine({
  children,
  action,
  icon,
  title,
  className,
  ...props
}: Omit<React.ComponentProps<'div'>, 'title'> & {
  action?: React.ReactNode;
  icon?: React.ReactNode;
  title?: React.ReactNode;
}) {
  if (title !== undefined) {
    return (
      <SettingsEmpty
        icon={icon}
        title={title}
        action={action}
        // Cancel the card's own padding: the empty state carries its own.
        className={cn('-m-4', className)}
        {...props}
      >
        {children}
      </SettingsEmpty>
    );
  }
  return (
    <div
      className={cn('flex min-h-9 items-center gap-3 text-ui text-fg-tertiary', className)}
      {...props}
    >
      <span className="min-w-0 flex-1">{children}</span>
      {action}
    </div>
  );
}

interface RowConfirmProps {
  ariaLabel: string;
  title: string;
  description: string;
  confirmLabel: string;
  /** Resolves when done; a rejection keeps the dialog open (the caller shows the error). */
  onConfirm: () => Promise<unknown>;
  testId?: string;
}

/** An icon-only delete with its confirmation, for a row's hover actions. */
export function RowDelete(props: RowConfirmProps) {
  return <RowConfirm {...props} icon={<IconTrash stroke={1.75} />} destructive />;
}

/** An icon-only action that asks first (delete, rotate a secret). */
export function RowConfirm({
  ariaLabel,
  title,
  description,
  confirmLabel,
  onConfirm,
  testId,
  icon,
  destructive = false,
}: RowConfirmProps & { icon: React.ReactNode; destructive?: boolean }) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const confirm = async () => {
    setPending(true);
    try {
      await onConfirm();
      setOpen(false);
    } catch {
      // Reported by the caller; the dialog stays so the user can retry or cancel.
    } finally {
      setPending(false);
    }
  };
  return (
    <>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={ariaLabel}
        title={ariaLabel}
        data-testid={testId}
        onClick={() => setOpen(true)}
      >
        {icon}
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent data-testid="confirm-remove">
          <AlertDialogHeader>
            <AlertDialogTitle>{title}</AlertDialogTitle>
            <AlertDialogDescription>{description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel size="sm" variant="ghost">
              Cancel
            </AlertDialogCancel>
            <Button
              size="sm"
              variant={destructive ? 'destructive' : 'default'}
              disabled={pending}
              onClick={() => void confirm()}
            >
              {confirmLabel}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

// ---- Editors --------------------------------------------------------------------------------

/** A way back from an editor to its list ("‹ Skills"). */
export function EditorBack({
  children,
  onClick,
}: {
  children: React.ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-testid="editor-back"
      className="-ms-1 flex h-7 w-fit items-center gap-1 rounded-md ps-0.5 pe-2 text-ui text-fg-tertiary outline-none hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring"
      onClick={onClick}
    >
      <IconChevronLeft className="size-4" stroke={1.75} />
      {children}
    </button>
  );
}

/**
 * An editor form: ⌘↵ (Ctrl+Enter) submits from any field, Esc in a field does nothing special
 * (the page's own keys handle leaving).
 */
export function EditorForm({ className, onKeyDown, ...props }: React.ComponentProps<'form'>) {
  return (
    <form
      className={cn('flex flex-col gap-5', className)}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.defaultPrevented) return;
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          event.currentTarget.requestSubmit();
        }
      }}
      {...props}
    />
  );
}

/** The editor's name as a large, borderless title field. */
export function TitleInput({ className, ...props }: React.ComponentProps<'input'>) {
  return (
    <input
      className={cn(
        'w-full min-w-0 rounded-md bg-transparent text-xl font-semibold tracking-tight text-fg outline-none placeholder:text-fg-faint read-only:cursor-default focus-visible:ring-0',
        className,
      )}
      {...props}
    />
  );
}

/**
 * One property: a label column in tertiary text and the value inline. Below `sm` the label sits
 * above the value.
 */
export function PropertyRow({
  label,
  htmlFor,
  hint,
  children,
  className,
  align = 'center',
  ...props
}: Omit<React.ComponentProps<'div'>, 'children'> & {
  label: React.ReactNode;
  htmlFor?: string;
  /** A short line under the value. */
  hint?: React.ReactNode;
  children: React.ReactNode;
  /** `start` for tall values (text areas, lists). */
  align?: 'center' | 'start';
}) {
  const Label = htmlFor ? 'label' : 'div';
  return (
    <div
      className={cn(
        'flex flex-col gap-1.5 sm:flex-row sm:gap-4',
        align === 'center' ? 'sm:items-center' : 'sm:items-start',
        className,
      )}
      {...props}
    >
      <Label
        htmlFor={htmlFor}
        className={cn(
          'shrink-0 text-ui text-fg-tertiary sm:w-36',
          align === 'start' ? 'sm:pt-1.5' : '',
        )}
      >
        {label}
      </Label>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        {children}
        {hint ? <div className="text-xs text-fg-tertiary">{hint}</div> : null}
      </div>
    </div>
  );
}

/** Property rows grouped together, with even spacing. */
export function Properties({ className, ...props }: React.ComponentProps<'div'>) {
  return <div className={cn('flex flex-col gap-3', className)} {...props} />;
}

/** The submit button with its ⌘↵ hint. */
export function SaveButton({ children = 'Save', ...props }: React.ComponentProps<typeof Button>) {
  return (
    <Button type="submit" size="sm" {...props}>
      {children}
      <Kbd aria-hidden>⌘↵</Kbd>
    </Button>
  );
}

/** The row of editor actions: Save first, then Cancel, extras after. */
export function EditorActions({ className, ...props }: React.ComponentProps<'div'>) {
  return <div className={cn('flex flex-wrap items-center gap-2', className)} {...props} />;
}

/** A small checkbox with its label, in the app's accent. */
export function CheckLabel({
  children,
  className,
  ...props
}: Omit<React.ComponentProps<'input'>, 'type'>) {
  return (
    <label
      className={cn(
        'flex w-fit items-center gap-2 text-ui text-fg has-disabled:cursor-default',
        className,
      )}
    >
      <input type="checkbox" className="size-3.5 cursor-pointer accent-brand" {...props} />
      {children}
    </label>
  );
}

/**
 * A native select that looks like our inputs (keyboard and screen readers for free). `quiet` is
 * the borderless one for list rows.
 */
export const FieldSelect = React.forwardRef<
  HTMLSelectElement,
  React.ComponentProps<'select'> & { quiet?: boolean }
>(function FieldSelect({ className, children, quiet = false, ...props }, ref) {
  return (
    <span className={cn('relative inline-flex min-w-0', className)}>
      <select
        ref={ref}
        className={cn(
          'w-full min-w-0 cursor-pointer appearance-none rounded-md text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-60',
          quiet
            ? 'h-7 bg-transparent ps-2 pe-6 text-ui text-fg-secondary hover:bg-hover hover:text-fg'
            : 'h-8 border border-border-strong bg-panel ps-2.5 pe-7 text-ui hover:border-input focus-visible:border-ring dark:border-border-strong/80 dark:bg-hover',
        )}
        {...props}
      >
        {children}
      </select>
      <IconSelector
        aria-hidden
        className={cn(
          'pointer-events-none absolute top-1/2 size-3.5 -translate-y-1/2 text-fg-tertiary',
          quiet ? 'end-1.5' : 'end-2',
        )}
        stroke={1.75}
      />
    </span>
  );
});

/** A tool's effect as a quiet badge; only sending and acting outside stand out. */
export function EffectBadge({ effect }: { effect: ToolEffect }) {
  const variant =
    effect === 'send'
      ? 'destructive'
      : effect === 'external' || effect === 'write'
        ? 'warning'
        : 'outline';
  return (
    <Badge variant={variant} data-effect={effect}>
      {EFFECT_LABELS[effect]}
    </Badge>
  );
}
