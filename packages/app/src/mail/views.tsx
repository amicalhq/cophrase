// SPDX-License-Identifier: AGPL-3.0-only

// Saved views in the app: the sidebar's view list, Inbox split tabs, pages for views on the
// search path (listed page by page, refetched when mail changes), and saving a search.
import {
  isCountedSource,
  parseViewQuery,
  threadInView,
  type ThreadListSource,
} from '@cophrase/client';
import {
  defaultUserSetting,
  type MailView,
  type ThreadSummary,
  type View,
} from '@cophrase/contracts';
import { baseView } from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import { Button, ErrorState, Input, ListRows, Notice, SkeletonRows } from '@cophrase/ui';
import { IconBookmarkPlus, IconSearch } from '@tabler/icons-react';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useLiveQuery } from '@tanstack/react-db';
import { useNavigate } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { serverConnection } from '../api.ts';
import { userMessage } from '../errors.ts';
import { selection, useShortcutAction } from '../keyboard/engine.ts';
import { useUserSetting } from '../settings.ts';
import { useMailboxes, useMyAddresses } from './hooks.ts';
import { useListKeys } from './keyboard.ts';
import { ThreadView } from './reader.tsx';
import {
  ReaderFrame,
  SplitEmpty,
  useReaderPane,
  type ReaderLayoutState,
} from './reader-layout.tsx';
import { mailStore, writableViews } from './store.ts';
import { ThreadRow } from './thread-row.tsx';
import { ThreadRowsProvider } from './thread-rows.tsx';
import { useTriageList } from './triage.tsx';

const LAYOUT_DEFAULTS = defaultUserSetting('layout');

/** Built-in views reached by name at `/mail/<key>`. */
export const PRESET_ROUTES = ['done', 'snoozed', 'screener'] as const;
export type PresetRoute = (typeof PRESET_ROUTES)[number];
export function isPresetRoute(value: string): value is PresetRoute {
  return (PRESET_ROUTES as readonly string[]).includes(value);
}

/** The user's views (presets included), in sidebar order: `layout.sidebar`, then position. */
export function useViews(): { views: View[]; ready: boolean } {
  const store = mailStore();
  const { data, isReady } = useLiveQuery({ query: (q) => q.from({ view: store.views }) });
  const layout = useUserSetting('layout', LAYOUT_DEFAULTS).value;
  const views = useMemo(() => {
    const order = new Map(layout.sidebar.map((id, index) => [id as string, index]));
    return [...data].sort((a, b) => {
      const oa = order.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const ob = order.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      return oa - ob || a.position - b.position || (a.id < b.id ? -1 : 1);
    });
  }, [data, layout.sidebar]);
  return { views, ready: isReady };
}

export function usePresetView(key: View['presetKey']): View | undefined {
  const { views } = useViews();
  return views.find((view) => view.presetKey === key);
}

/** Whether a list has counts (windowed) or is listed page by page (search path). */
export function useCountedSource(source: ThreadListSource): boolean {
  const { views } = useViews();
  const layout = useUserSetting('layout', LAYOUT_DEFAULTS).value;
  return useMemo(
    () =>
      isCountedSource(source, {
        views: new Map(views.map((view) => [view.id, view])),
        splits: layout.splits,
      }) !== false,
    [source, views, layout.splits],
  );
}

export interface InboxTab {
  id: string;
  label: string;
  view: MailView;
}

/** Inbox tabs: one per split view, then "Other" when shown. Empty without splits. */
export function useInboxTabs(): InboxTab[] {
  const { views } = useViews();
  const layout = useUserSetting('layout', LAYOUT_DEFAULTS).value;
  return useMemo(() => {
    const byId = new Map(views.map((view) => [view.id as string, view]));
    const tabs: InboxTab[] = [];
    for (const id of layout.splits) {
      const view = byId.get(id);
      if (view) tabs.push({ id, label: view.name, view: `split:${view.id}` });
    }
    if (tabs.length > 0 && layout.showOther)
      tabs.push({ id: 'other', label: 'Other', view: 'other' });
    return tabs;
  }, [views, layout.splits, layout.showOther]);
}

/** The Inbox's tab bar; `]` and `[` (or the user's bindings) move between tabs. */
export function SplitTabs({ tabs, active }: { tabs: InboxTab[]; active: string }) {
  const navigate = useNavigate();
  const index = Math.max(
    0,
    tabs.findIndex((tab) => tab.id === active),
  );
  const go = useCallback(
    (next: number) => {
      const tab = tabs[(next + tabs.length) % tabs.length];
      if (tab) void navigate({ to: '/', search: { tab: tab.id } });
    },
    [navigate, tabs],
  );
  useShortcutAction('nav.split_next', () => go(index + 1), { when: tabs.length > 1 });
  useShortcutAction('nav.split_previous', () => go(index - 1), { when: tabs.length > 1 });
  return (
    <div
      role="tablist"
      aria-label="Inbox tabs"
      data-testid="split-tabs"
      className="flex gap-1 overflow-x-auto px-gutter pb-1"
    >
      {tabs.map((tab, i) => (
        <button
          key={tab.id}
          type="button"
          role="tab"
          aria-selected={i === index}
          data-testid="split-tab"
          className="rounded-md px-2.5 py-1 text-ui whitespace-nowrap text-fg-secondary hover:bg-hover aria-selected:bg-selected aria-selected:font-medium aria-selected:text-fg"
          onClick={() => go(i)}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
}

/**
 * Deletes a view and drops it from the layout setting (Inbox tabs and sidebar order), so no id of
 * a deleted view lingers there. Resolves when the server has the delete.
 */
export function useDeleteView(): (view: View) => Promise<void> {
  const layout = useUserSetting('layout', LAYOUT_DEFAULTS);
  return useCallback(
    (view) => {
      const tx = writableViews().delete(view.id);
      void layout.patch({
        splits: layout.value.splits.filter((id) => id !== view.id),
        sidebar: layout.value.sidebar.filter((id) => id !== view.id),
      });
      return tx.when('settled').then(() => undefined);
    },
    [layout],
  );
}

/** Header actions on a user view: show it as an Inbox tab, or delete it. */
export function ViewActions({ view }: { view: View }) {
  const layout = useUserSetting('layout', LAYOUT_DEFAULTS);
  const navigate = useNavigate();
  const deleteView = useDeleteView();
  if (view.presetKey) return null;
  const split = layout.value.splits.includes(view.id);
  return (
    <div className="flex items-center gap-1">
      <Button
        variant="ghost"
        size="sm"
        data-testid="view-split-toggle"
        aria-pressed={split}
        disabled={!layout.ready}
        onClick={() =>
          void layout.patch({
            splits: split
              ? layout.value.splits.filter((id) => id !== view.id)
              : [...layout.value.splits, view.id].slice(0, 12),
          })
        }
      >
        {split ? 'Remove Inbox tab' : 'Show as Inbox tab'}
      </Button>
      <Button
        variant="ghost"
        size="sm"
        data-testid="view-delete"
        onClick={() => void deleteView(view).then(() => navigate({ to: '/' }))}
      >
        Delete view
      </Button>
    </div>
  );
}

/** Saves the current search as a view and opens it. */
export function SaveSearch({ q }: { q: string }) {
  const navigate = useNavigate();
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  if (!q.trim()) return null;
  if (!naming) {
    return (
      <Button
        variant="ghost"
        size="sm"
        data-testid="save-search"
        onClick={() => {
          setName(q.trim().slice(0, 120));
          setNaming(true);
        }}
      >
        <IconBookmarkPlus stroke={1.75} className="size-4" />
        Save as view
      </Button>
    );
  }
  const save = () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const id = newId('vw');
    const views = writableViews();
    const tx = views.insert({
      id,
      userId: '' as Id<'usr'>,
      name: trimmed.slice(0, 120),
      icon: null,
      color: null,
      query: parseViewQuery(q),
      mailboxIds: null,
      groupBy: 'none',
      presetKey: null,
      hidden: false,
      position: 1000 + views.size,
      revision: 0,
    });
    setNaming(false);
    void tx
      .when('settled')
      .then(() => navigate({ to: '/mail/view/$viewId', params: { viewId: id } }));
  };
  return (
    <form
      className="flex items-center gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <Input
        autoFocus
        aria-label="View name"
        data-testid="save-search-name"
        className="h-8 w-44"
        value={name}
        maxLength={120}
        onChange={(event) => setName(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') setNaming(false);
        }}
      />
      <Button type="submit" size="sm" data-testid="save-search-confirm">
        Save
      </Button>
    </form>
  );
}

/** How long after a mail change a search-path view refetches. */
const REFETCH_DELAY_MS = 750;

/**
 * A view on the search path (sender, subject, text, dates): no counts, so it is listed page by
 * page and refetched (debounced) whenever mail changes.
 */
export function PagedMailList({
  source,
  title,
  threadId,
  layout,
  header,
  empty,
}: {
  source: ThreadListSource;
  title: string;
  threadId: Id<'thr'> | undefined;
  layout: ReaderLayoutState;
  /** The list's header (title, notices, tabs). */
  header: React.ReactNode;
  /** Shown when the view is empty (the filter bar's own state). */
  empty?: React.ReactNode;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const key = useMemo(() => ['mail', 'view-pages', source.view, source.mailboxId ?? '*'], [source]);
  const pages = useInfiniteQuery({
    queryKey: key,
    queryFn: ({ pageParam }) =>
      mailStore().mail.threads.list({ ...source, after: pageParam, limit: 50 }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next ?? undefined,
  });
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = serverConnection().transport.subscribe((event) => {
      if (event.type !== 'changes') return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(
        () => void queryClient.invalidateQueries({ queryKey: key }),
        REFETCH_DELAY_MS,
      );
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
    };
  }, [queryClient, key]);

  const { entries } = useMailboxes();
  const mailboxes = useMemo(
    () => new Map(entries.map((e) => [e.mailbox.id as string, e])),
    [entries],
  );
  const myAddresses = useMyAddresses(entries);
  // Pending triage shows here too: changed rows patched, rows that leave the view hidden.
  const outbox = mailStore().outbox;
  const pending = useSyncExternalStore(
    (listener) => outbox.subscribe(listener),
    () => outbox.version(),
  );
  // Threads a pending change took out of the view, and when: they stay hidden after the change
  // confirms until a refetch newer than that lands (else the old page would show them again).
  const removed = useRef(new Map<string, number>());
  const fetchedAt = pages.dataUpdatedAt;
  const threads: ThreadSummary[] = useMemo(() => {
    const seen = new Set<string>();
    const context = mailStore().threads.viewContext();
    const now = Date.now();
    return (pages.data?.pages ?? [])
      .flatMap((page) => page.threads)
      .filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true)))
      .map((t) => outbox.apply(t))
      .filter((t) => {
        if (outbox.overlays(t.id) && context) {
          const inView = threadInView(t, source, context) !== false;
          if (inView) removed.current.delete(t.id);
          else if (!removed.current.has(t.id)) removed.current.set(t.id, now);
          return inView;
        }
        const since = removed.current.get(t.id);
        if (since === undefined) return true;
        if (fetchedAt > since) {
          removed.current.delete(t.id);
          return true;
        }
        return false;
      });
  }, [pages.data, fetchedAt, pending, outbox, source]);
  // Triage on this list: auto-advance in the reader, the bulk bar and select all.
  const rowsRef = useRef(threads);
  rowsRef.current = threads;
  const pagedList = useMemo(
    () => ({
      rowAt: (index: number) => rowsRef.current[index],
      indexOf: (id: Id<'thr'>) => {
        const index = rowsRef.current.findIndex((t) => t.id === id);
        return index < 0 ? undefined : index;
      },
    }),
    [],
  );
  const selected = useSyncExternalStore(
    (listener) => selection.subscribe(listener),
    () => selection.get(),
  );
  const anchor = useRef<Id<'thr'> | undefined>(undefined);
  const toggle = (index: number, id: Id<'thr'>, shift: boolean) => {
    const from = anchor.current ? pagedList.indexOf(anchor.current) : undefined;
    if (shift && from !== undefined) {
      const next = new Set(selection.get());
      const adding = !selected.has(id);
      for (let i = Math.min(from, index); i <= Math.max(from, index); i++) {
        const row = threads[i];
        if (!row) continue;
        if (adding) next.add(row.id);
        else next.delete(row.id);
      }
      selection.set(next);
    } else selection.toggle(id);
    anchor.current = id;
  };
  const [cursor, setCursor] = useState(-1);
  const now = useMemo(() => new Date(), []);
  const showMailbox = source.mailboxId === undefined && entries.length > 1;
  const open = useCallback(
    (id: Id<'thr'> | undefined) =>
      void navigate({
        to: '.',
        search: (prev: Record<string, unknown>) => ({ ...prev, thread: id }),
        replace: id !== undefined && threadId !== undefined,
      }),
    [navigate, threadId],
  );
  const move = (delta: number) => {
    if (threads.length === 0) return;
    const next = Math.min(threads.length - 1, Math.max(0, cursor < 0 ? 0 : cursor + delta));
    setCursor(next);
    requestAnimationFrame(() =>
      document
        .querySelector<HTMLButtonElement>(
          `[data-testid="thread-row"][aria-posinset="${next + 1}"] [data-slot="list-row-open"]`,
        )
        ?.focus({ preventScroll: true }),
    );
    if (threadId || layout.split) open(threads[next]!.id);
  };
  const pane = useReaderPane(layout, threadId !== undefined);
  useTriageList({ list: pagedList, source, total: threads.length, openThread: open });
  useListKeys({
    next: () => move(1),
    previous: () => move(-1),
    open: () => {
      const row = threads[cursor < 0 ? 0 : cursor];
      if (!row) return;
      if (layout.split && row.id === threadId) layout.setExpanded(true);
      else open(row.id);
    },
    close: () => {
      if (layout.expanded) layout.setExpanded(false);
      else if (threadId) open(undefined);
    },
    current: () => threadId ?? threads[cursor]?.id,
    loaded: () => threads.map((t) => t.id),
    readerOpen: threadId !== undefined,
    openThreadId: threadId,
    view: baseView(source.view),
    mailboxId: source.mailboxId,
  });

  if (pages.isError && !pages.data) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        {header}
        <ErrorState
          data-testid="list-error"
          title="Couldn’t load this view"
          message={userMessage(pages.error)}
          onRetry={() => void pages.refetch()}
        />
      </div>
    );
  }
  if (!pages.data)
    return (
      <div className="flex h-full min-h-0 flex-col">
        {header}
        <SkeletonRows count={8} className="pt-1" data-testid="list-loading" />
      </div>
    );
  const index = threadId ? threads.findIndex((t) => t.id === threadId) : -1;
  const listBody = (
    <div className="min-h-0 flex-1 overflow-y-auto" data-tray-inset>
      {threads.length === 0 ? (
        (empty ?? (
          <Notice data-testid="list-empty" icon={<IconSearch stroke={1.5} />} title="Nothing here">
            No mail matches this view.
          </Notice>
        ))
      ) : (
        <ThreadRowsProvider>
          <ListRows aria-label={title} data-testid="view-results" className="pt-1 pb-6">
            {threads.map((thread, i) => (
              <ThreadRow
                key={thread.id}
                thread={thread}
                mailbox={mailboxes.get(thread.mailboxId)}
                showMailbox={showMailbox}
                myAddresses={myAddresses}
                selected={thread.id === threadId}
                cursor={i === cursor}
                index={i}
                setSize={undefined}
                now={now}
                onOpen={() => {
                  setCursor(i);
                  open(thread.id);
                }}
                checked={selected.has(thread.id)}
                selecting={selected.size > 0}
                onToggleSelect={(event) => toggle(i, thread.id, event.shiftKey)}
                view={baseView(source.view)}
                openThreadId={threadId}
                layout={layout.split ? 'stacked' : 'line'}
              />
            ))}
            {pages.hasNextPage ? (
              <div className="flex justify-center pt-3">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={pages.isFetchingNextPage}
                  onClick={() => void pages.fetchNextPage()}
                >
                  {pages.isFetchingNextPage ? 'Loading…' : 'Show more'}
                </Button>
              </div>
            ) : null}
          </ListRows>
        </ThreadRowsProvider>
      )}
    </div>
  );
  return (
    <ReaderFrame
      layout={layout}
      threadOpen={threadId !== undefined}
      list={
        <>
          {header}
          {listBody}
        </>
      }
      reader={
        threadId ? (
          <ThreadView
            key="reader"
            threadId={threadId}
            summary={threads[index]}
            mailbox={(id) => mailboxes.get(id)}
            showMailbox={showMailbox}
            myAddresses={myAddresses}
            view={baseView(source.view)}
            layout={pane.pane}
            closeLabel={pane.closeLabel}
            onClose={() => (layout.expanded ? layout.setExpanded(false) : open(undefined))}
            onExpand={pane.expand}
            onPrevious={index > 0 ? () => move(-1) : undefined}
            onNext={index >= 0 && index < threads.length - 1 ? () => move(1) : undefined}
          />
        ) : (
          <SplitEmpty />
        )
      }
    />
  );
}
