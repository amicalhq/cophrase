// SPDX-License-Identifier: AGPL-3.0-only

import {
  IconBrandGoogle,
  IconBrandWindows,
  IconMail,
  IconSearch,
  IconX,
} from '@tabler/icons-react';
import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import { Kbd } from '../ui/kbd.tsx';

/**
 * Mailbox colors offered in settings. Each keeps at least 3:1 against the app surface in
 * light and dark (a graphical object per WCAG 1.4.11); see mail-colors.test.ts.
 */
export const MAILBOX_COLORS = [
  { value: '#3478e5', name: 'Blue' },
  { value: '#14907f', name: 'Teal' },
  { value: '#2a8a3f', name: 'Green' },
  { value: '#ad6a00', name: 'Ochre' },
  { value: '#d9561a', name: 'Orange' },
  { value: '#dc5248', name: 'Red' },
  { value: '#c7489d', name: 'Pink' },
  { value: '#9162ea', name: 'Violet' },
  { value: '#7d7d7d', name: 'Graphite' },
] as const;

export type ProviderName = 'gmail' | 'microsoft' | 'imap';

export const PROVIDER_LABELS: Record<ProviderName, string> = {
  gmail: 'Gmail',
  microsoft: 'Outlook',
  imap: 'IMAP',
};

/** A neutral provider mark (glyph only, no brand colors). */
export function ProviderIcon({
  provider,
  className,
}: {
  provider: ProviderName;
  className?: string;
}) {
  const Icon =
    provider === 'gmail' ? IconBrandGoogle : provider === 'microsoft' ? IconBrandWindows : IconMail;
  return (
    <span
      data-slot="provider-icon"
      className={cn(
        'flex size-8 shrink-0 items-center justify-center rounded-md bg-hover text-fg-secondary [&_svg]:size-4',
        className,
      )}
    >
      <Icon stroke={1.75} aria-label={PROVIDER_LABELS[provider]} />
    </span>
  );
}

export interface SearchFieldProps extends Omit<React.ComponentProps<'input'>, 'type'> {
  onClear?: () => void;
  /** Shortcut hint shown while the field is empty and unfocused. */
  shortcut?: string;
}

/** The mail search box: a calm, borderless field that fills on hover and focus. */
export const SearchField = React.forwardRef<HTMLInputElement, SearchFieldProps>(
  function SearchField({ className, onClear, shortcut = '/', value, ...props }, ref) {
    const empty = value === undefined || value === '';
    return (
      <div
        data-slot="search-field"
        className={cn(
          'group/search relative flex h-8 w-full min-w-0 items-center rounded-md bg-hover text-ui transition-[background-color,box-shadow] focus-within:bg-transparent focus-within:ring-1 focus-within:ring-border-strong hover:bg-selected focus-within:hover:bg-transparent',
          className,
        )}
      >
        <IconSearch
          aria-hidden
          className="pointer-events-none absolute start-2.5 size-4 text-fg-tertiary"
          stroke={1.75}
        />
        <input
          ref={ref}
          type="search"
          value={value}
          autoComplete="off"
          spellCheck={false}
          className="h-full w-full min-w-0 bg-transparent ps-8 pe-14 text-fg outline-none placeholder:text-fg-tertiary [&::-webkit-search-cancel-button]:hidden"
          {...props}
        />
        {!empty && onClear ? (
          <button
            type="button"
            aria-label="Clear search"
            onClick={onClear}
            className="absolute end-1.5 flex size-6 items-center justify-center rounded-sm text-fg-tertiary outline-none hover:text-fg focus-visible:ring-2 focus-visible:ring-ring"
          >
            <IconX className="size-3.5" stroke={2} />
          </button>
        ) : empty ? (
          <Kbd className="pointer-events-none absolute end-2 group-focus-within/search:hidden">
            {shortcut}
          </Kbd>
        ) : null}
      </div>
    );
  },
);

export interface SettingsNavItem {
  id: string;
  label: string;
  icon: React.ComponentType<{ className?: string; stroke?: number }>;
  active?: boolean;
  render?: React.ReactElement;
}

/** Settings frame: a category list beside grouped cards (a row of tabs on narrow screens). */
export function SettingsLayout({
  items,
  children,
  className,
}: {
  items: SettingsNavItem[];
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'mx-auto flex w-full max-w-4xl flex-col gap-6 px-gutter py-6 md:flex-row md:gap-10 md:py-10',
        className,
      )}
    >
      <nav aria-label="Settings" className="shrink-0 md:w-44">
        <ul className="-mx-1 flex gap-1 overflow-x-auto md:mx-0 md:flex-col md:gap-px">
          {items.map((item) => {
            const props = {
              'aria-current': item.active ? ('page' as const) : undefined,
              className: cn(
                'flex h-sidebar-item items-center gap-2 rounded-md px-2 text-ui whitespace-nowrap text-fg-secondary outline-none hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring',
                item.active && 'bg-selected font-medium text-fg',
              ),
            };
            const content = (
              <>
                <item.icon className="size-4 text-fg-tertiary" stroke={1.75} />
                <span>{item.label}</span>
              </>
            );
            return (
              <li key={item.id}>
                {item.render ? (
                  React.cloneElement(item.render, props, content)
                ) : (
                  <a {...props}>{content}</a>
                )}
              </li>
            );
          })}
        </ul>
      </nav>
      <div className="flex min-w-0 flex-1 flex-col gap-stack">{children}</div>
    </div>
  );
}

/** One labelled setting: label and description on the left, the control on the right. */
export function SettingsField({
  label,
  description,
  htmlFor,
  children,
  className,
}: {
  label: React.ReactNode;
  description?: React.ReactNode;
  htmlFor?: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn('grid gap-3 py-3 sm:grid-cols-[1fr_auto] sm:items-center sm:gap-6', className)}
    >
      <div className="min-w-0">
        {htmlFor ? (
          <label htmlFor={htmlFor} className="text-ui font-medium text-fg">
            {label}
          </label>
        ) : (
          <div className="text-ui font-medium text-fg">{label}</div>
        )}
        {description ? <div className="text-xs text-fg-tertiary">{description}</div> : null}
      </div>
      {children}
    </div>
  );
}
