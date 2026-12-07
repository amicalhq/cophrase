// SPDX-License-Identifier: AGPL-3.0-only

// The AI dock's frame: header with tabs and minimize, a scrolling body, a footer for the prompt.
// It fills the container it is placed in (a panel above the tray). Presentational only; the app
// owns state, data and placement.
import { IconMinus, IconSparkles } from '@tabler/icons-react';
import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import { Button } from '../ui/button.tsx';

export interface AiDockTabItem<T extends string> {
  id: T;
  label: string;
  count?: number;
}

export interface AiDockPanelProps<T extends string> extends Omit<
  React.ComponentProps<'section'>,
  'title'
> {
  title?: React.ReactNode;
  tabs: readonly AiDockTabItem<T>[];
  tab: T;
  onTabChange: (tab: T) => void;
  onMinimize: () => void;
  /** Under the body (the prompt, on the chat tab). */
  footer?: React.ReactNode;
  /** Extra header controls (left of minimize). */
  actions?: React.ReactNode;
}

/** The open dock; it fills its container. */
export function AiDockPanel<T extends string>({
  title = 'AI',
  tabs,
  tab,
  onTabChange,
  onMinimize,
  footer,
  actions,
  children,
  className,
  ...props
}: AiDockPanelProps<T>) {
  return (
    <section
      role="dialog"
      aria-modal={false}
      aria-label="AI"
      data-slot="ai-dock"
      className={cn('flex size-full min-h-0 flex-col overflow-hidden text-fg', className)}
      {...props}
    >
      <header className="flex h-10 shrink-0 items-center gap-2 px-3">
        <IconSparkles className="size-4 text-fg-tertiary" stroke={1.75} />
        <h2 className="text-sm font-medium">{title}</h2>
        <div role="tablist" aria-label="AI dock" className="ms-2 flex min-w-0 flex-1 gap-0.5">
          {tabs.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={item.id === tab}
              data-testid={`ai-dock-tab-${item.id}`}
              onClick={() => onTabChange(item.id)}
              className={cn(
                'inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs text-fg-secondary outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring',
                item.id === tab && 'bg-selected text-fg',
              )}
            >
              {item.label}
              {item.count ? (
                <span className="rounded-full bg-hover px-1.5 text-xs text-fg-secondary">
                  {item.count}
                </span>
              ) : null}
            </button>
          ))}
        </div>
        {actions}
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Minimize AI"
          data-testid="ai-dock-minimize"
          onClick={onMinimize}
        >
          <IconMinus stroke={1.75} />
        </Button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto" data-slot="ai-dock-body">
        {children}
      </div>
      {footer ? <div className="shrink-0 p-2">{footer}</div> : null}
    </section>
  );
}

/** A centered note in an empty tab. */
export function AiEmptyState({
  icon,
  title,
  children,
  className,
  ...props
}: Omit<React.ComponentProps<'div'>, 'title'> & {
  /** A muted icon above the text (decorative). */
  icon?: React.ReactNode;
  title?: React.ReactNode;
}) {
  return (
    <div
      className={cn(
        'flex flex-col items-center gap-1.5 px-6 py-10 text-center text-ui text-pretty text-fg-tertiary',
        className,
      )}
      {...props}
    >
      {icon ? (
        <span aria-hidden className="mb-1.5 text-fg-faint [&_svg]:size-7">
          {icon}
        </span>
      ) : null}
      {title ? <p className="text-sm font-medium text-fg">{title}</p> : null}
      {children ? <div>{children}</div> : null}
    </div>
  );
}

/**
 * An ask across your mail that can't run: nothing you can reach can answer it and you have no key
 * of your own. Asks read all your mail or none, so the dock offers a way in.
 */
export function AiUnavailableState({
  onAddKey,
  description,
  action,
  ...props
}: Omit<React.ComponentProps<'div'>, 'children' | 'title'> & {
  /** Opens Settings to add your own provider key. */
  onAddKey?: (() => void) | undefined;
  /** Replaces the default text, which follows the actions given. */
  description?: React.ReactNode;
  /** More content, shown after the text and the built-in actions. */
  action?: React.ReactNode;
}) {
  const text =
    description ??
    (onAddKey
      ? 'Add your own key to ask across all your mail.'
      : 'None of your workspaces has AI, and you have no key of your own.');
  return (
    <AiEmptyState
      data-testid="ai-unavailable"
      icon={<IconSparkles stroke={1.5} />}
      title="AI isn't available"
      {...props}
    >
      <p>{text}</p>
      {onAddKey ? (
        <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
          <Button size="sm" variant="outline" onClick={onAddKey}>
            Add a key
          </Button>
        </div>
      ) : null}
      {action}
    </AiEmptyState>
  );
}
