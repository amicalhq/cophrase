// SPDX-License-Identifier: AGPL-3.0-only

import { SearchField } from '@cophrase/ui';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { useShortcutAction } from '../keyboard/engine.ts';

export const SEARCH_INPUT_ID = 'mail-search';

/** Focus the mail search field; returns false when none is on screen. */
export function focusSearch(): boolean {
  const input = document.getElementById(SEARCH_INPUT_ID);
  if (!(input instanceof HTMLInputElement)) return false;
  input.focus();
  input.select();
  return true;
}

/** Focuses the search field on screen, or opens the search page. */
export function openSearch(navigate: ReturnType<typeof useNavigate>): void {
  if (!focusSearch()) void navigate({ to: '/search', search: { q: '' } }).then(() => focusSearch());
}

/** The search action (`/` by default) focuses the search field, or opens search. */
export function useSlashToSearch() {
  const navigate = useNavigate();
  useShortcutAction('search.focus', () => openSearch(navigate));
}

/** The search box in a list header: Enter runs the search, Esc leaves the field. */
export function HeaderSearch({
  initial = '',
  autoFocus = false,
}: {
  initial?: string;
  autoFocus?: boolean;
}) {
  const navigate = useNavigate();
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => setValue(initial), [initial]);
  useEffect(() => {
    if (autoFocus) ref.current?.focus();
  }, [autoFocus]);
  return (
    <form
      role="search"
      className="w-40 sm:w-64 lg:w-80"
      onSubmit={(event) => {
        event.preventDefault();
        const q = value.trim();
        if (q) void navigate({ to: '/search', search: { q } });
      }}
    >
      <SearchField
        ref={ref}
        id={SEARCH_INPUT_ID}
        aria-label="Search mail"
        placeholder="Search mail"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        onClear={() => {
          setValue('');
          ref.current?.focus();
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.currentTarget.blur();
          }
        }}
      />
    </form>
  );
}
