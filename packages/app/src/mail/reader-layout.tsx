// SPDX-License-Identifier: AGPL-3.0-only

// How a mail list and its open thread share the content frame. Full view (the default): an open
// thread replaces the list, which stays mounted underneath so closing returns to the same scroll
// position and selection. Split view (per view, `user_settings.reader.split`): the list beside
// the thread; the thread can expand to full view and come back. Split needs a wide window and
// falls back to full view below it.
import { defaultUserSetting } from '@cophrase/contracts';
import {
  BRAND_MARK_URL,
  Button,
  cn,
  Kbd,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@cophrase/ui';
import { IconLayoutColumns } from '@tabler/icons-react';
import { useCallback, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useShortcutAction, useShortcutHint } from '../keyboard/engine.ts';
import { useUserSetting } from '../settings.ts';
import { keyCaps } from './format.ts';

// Whether a thread covers its list in full view; floating list chrome (the bulk selection bar)
// steps aside meanwhile and comes back with the list.
let fullReaderCount = 0;
const fullReaderListeners = new Set<() => void>();
function setFullReader(delta: number) {
  fullReaderCount += delta;
  for (const listener of fullReaderListeners) listener();
}
export function useFullReaderOpen(): boolean {
  return useSyncExternalStore(
    (listener) => {
      fullReaderListeners.add(listener);
      return () => fullReaderListeners.delete(listener);
    },
    () => fullReaderCount > 0,
  );
}

/** Split view needs this much window; below it threads open in full view. */
export const SPLIT_MIN_QUERY = '(min-width: 1100px)';

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window === 'undefined' ? true : window.matchMedia(query).matches,
  );
  useEffect(() => {
    const list = window.matchMedia(query);
    const onChange = () => setMatches(list.matches);
    list.addEventListener('change', onChange);
    onChange();
    return () => list.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

/**
 * The key a view's reader layout is stored under: the built-in view's name, or the id of the
 * saved view or label (`vw_…`, `lbl_…`). Inbox tabs share their view's key.
 */
export function readerViewKey(view: string): string {
  return view.replace(/^(label|view|split):/, '');
}

const READER_DEFAULTS = defaultUserSetting('reader');

export interface ReaderLayoutState {
  /** Split view is on for this view and the window is wide enough. */
  split: boolean;
  /** Split view is on for this view (stored), whatever the window width. */
  preferred: boolean;
  /** The window is wide enough for split view. */
  available: boolean;
  /** In split view, the open thread is expanded to full view. */
  expanded: boolean;
  setExpanded: (expanded: boolean) => void;
  toggle: () => void;
}

/** The reader layout of one view, with the split view key (`mail.toggle_split`). */
export function useReaderLayout(view: string): ReaderLayoutState {
  const key = readerViewKey(view);
  const setting = useUserSetting('reader', READER_DEFAULTS);
  const preferred = setting.value.split[key] === true;
  const available = useMediaQuery(SPLIT_MIN_QUERY);
  const [expanded, setExpanded] = useState(false);
  const { value, patch } = setting;
  const toggle = useCallback(() => {
    const next = { ...value.split };
    if (preferred) delete next[key];
    else next[key] = true;
    setExpanded(false);
    void patch({ split: next });
  }, [value.split, preferred, key, patch]);
  useShortcutAction('mail.toggle_split', toggle, { when: available });
  const split = preferred && available;
  return {
    split,
    preferred,
    available,
    expanded: split && expanded,
    setExpanded,
    toggle,
  };
}

/**
 * The open thread's expand key (`mail.expand_reader`) in split view; closing the thread leaves
 * full view. Returns the reader's layout and close label for this state.
 */
export function useReaderPane(
  layout: ReaderLayoutState,
  threadOpen: boolean,
): { pane: 'full' | 'split'; closeLabel: string; expand: (() => void) | undefined } {
  const { split, expanded, setExpanded } = layout;
  useEffect(() => {
    if (!threadOpen) setExpanded(false);
  }, [threadOpen, setExpanded]);
  const canExpand = split && threadOpen && !expanded;
  const expand = useCallback(() => setExpanded(true), [setExpanded]);
  useShortcutAction('mail.expand_reader', expand, { when: canExpand });
  if (!split) return { pane: 'full', closeLabel: 'Back to list', expand: undefined };
  if (expanded) return { pane: 'full', closeLabel: 'Back to split view', expand: undefined };
  return { pane: 'split', closeLabel: 'Close', expand };
}

/** The list header's split view switch (hidden where split view doesn't fit). */
export function SplitToggle({ layout }: { layout: ReaderLayoutState }) {
  const hint = useShortcutHint('mail.toggle_split');
  if (!layout.available) return null;
  const label = layout.split ? 'Turn off split view' : 'Split view';
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            className={cn(
              'size-7 text-fg-tertiary hover:text-fg',
              layout.split && 'bg-selected text-fg',
            )}
            aria-label="Split view"
            aria-pressed={layout.split}
            data-testid="split-toggle"
            onClick={layout.toggle}
          />
        }
      >
        <IconLayoutColumns stroke={1.75} />
      </TooltipTrigger>
      <TooltipContent>
        {label}
        {hint ? <Kbd>{keyCaps(hint)}</Kbd> : null}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The list and the reader in the frame. One tree for every layout, so the list is never
 * remounted: it keeps its scroll position, cursor and selection while a thread is open.
 */
export function ReaderFrame({
  layout,
  threadOpen,
  list,
  reader,
}: {
  layout: ReaderLayoutState;
  threadOpen: boolean;
  /** The list with its header. */
  list: ReactNode;
  /** The open thread (or, in split view, what shows when none is open). */
  reader: ReactNode;
}) {
  const beside = layout.split && !layout.expanded;
  const over = !beside && threadOpen;
  useEffect(() => {
    if (!over) return;
    setFullReader(1);
    return () => setFullReader(-1);
  }, [over]);
  return (
    <div
      className="relative flex h-full min-h-0 min-w-0"
      data-testid="reader-frame"
      data-layout={beside ? 'split' : 'full'}
    >
      <div
        data-testid="list-pane"
        className={cn(
          'flex h-full min-h-0 min-w-0 flex-col',
          beside ? 'w-list-pane shrink-0 border-e border-border' : 'flex-1',
          over && 'invisible',
        )}
        inert={over}
      >
        {list}
      </div>
      {beside ? (
        <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">{reader}</div>
      ) : over ? (
        <div className="absolute inset-0 z-10 flex min-h-0 flex-col">{reader}</div>
      ) : null}
    </div>
  );
}

/** The thread pane in split view with no thread open. */
export function SplitEmpty() {
  return (
    <div
      data-testid="reader-empty"
      className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center"
    >
      <img src={BRAND_MARK_URL} alt="" className="size-8 opacity-40 grayscale" draggable={false} />
      <p className="text-ui text-fg-tertiary">Pick a thread to read it here.</p>
    </div>
  );
}
