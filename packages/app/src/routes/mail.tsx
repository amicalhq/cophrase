// SPDX-License-Identifier: AGPL-3.0-only

import type { ThreadListSource } from '@cophrase/client';
import { baseView, type MailView } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import {
  AppHeader,
  Button,
  ErrorState,
  FilterChips,
  FilterMenu,
  Notice,
  Skeleton,
  SkeletonRows,
} from '@cophrase/ui';
import { IconFilterOff, IconInbox, IconMailPlus } from '@tabler/icons-react';
import { useNavigate } from '@tanstack/react-router';
import { ImapDialog, ProviderButtons } from './settings/accounts.tsx';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useServer } from '../data.ts';
import { userMessage } from '../errors.ts';
import {
  EMPTY_VIEW,
  formatCount,
  isBuiltInView,
  VIEW_TITLES,
  viewLabelId,
} from '../mail/format.ts';
import {
  useLabels,
  useMailboxes,
  useMailSyncStatus,
  useMyAddresses,
  useThreadList,
} from '../mail/hooks.ts';
import { loadedIds, useListKeys } from '../mail/keyboard.ts';
import { InboxZero } from '../mail/inbox-zero.tsx';
import { ThreadView } from '../mail/reader.tsx';
import {
  ReaderFrame,
  SplitEmpty,
  SplitToggle,
  useReaderLayout,
  useReaderPane,
  type ReaderLayoutState,
} from '../mail/reader-layout.tsx';
import { VirtualThreadList, type ThreadListHandle } from '../mail/thread-list.tsx';
import { useTriageList } from '../mail/triage.tsx';
import { PagedMailList, useCountedSource } from '../mail/views.tsx';
import { useFilterFields } from '../mail/filter-bar.tsx';
import { filteredView, parseFilters, type MailFilters } from '../mail/filters.ts';
import { OfflineNotice } from '../offline.tsx';
import { AttentionNotice } from '../shell/status.tsx';
import type { ImapPresetKey } from '../mail/imap-presets.ts';

export interface MailSearch extends MailFilters {
  /** Limit the view to one mailbox (the filter bar's account filter). */
  mailbox?: Id<'mbx'> | undefined;
  /** The thread open in the reader. */
  thread?: Id<'thr'> | undefined;
  /** Inbox tab: a split view id or `other`. */
  tab?: string | undefined;
}

function prefixed<P extends string>(value: unknown, prefix: P): `${P}_${string}` | undefined {
  return typeof value === 'string' && value.startsWith(`${prefix}_`)
    ? (value as `${P}_${string}`)
    : undefined;
}

export function validateMailSearch(search: Record<string, unknown>): MailSearch {
  const tab = search.tab === 'other' ? 'other' : (prefixed(search.tab, 'vw') as string | undefined);
  return {
    mailbox: prefixed(search.mailbox, 'mbx'),
    thread: prefixed(search.thread, 'thr'),
    ...(tab ? { tab } : {}),
    ...parseFilters(search),
  };
}

/**
 * Focus the open button of the row at `index`, once it is rendered and focusable. Closing the
 * full-view reader shows the list again a frame or so later, so wait a few frames for it.
 */
export function focusRow(index: number, frames = 10) {
  requestAnimationFrame(() => {
    const button = document.querySelector<HTMLButtonElement>(
      `[data-testid="thread-row"][aria-posinset="${index + 1}"] [data-slot="list-row-open"]`,
    );
    if (!button?.checkVisibility({ visibilityProperty: true }) && frames > 1)
      return focusRow(index, frames - 1);
    button?.focus({ preventScroll: true });
  });
}

/** Nothing matches the filter bar: one action clears it. */
export function FilterEmpty({ onClear }: { onClear: () => void }) {
  return (
    <Notice
      data-testid="filter-empty"
      icon={<IconFilterOff stroke={1.5} />}
      title="Nothing matches these filters"
    >
      <Button variant="outline" size="sm" className="mt-2" onClick={onClear}>
        Clear filters
      </Button>
    </Notice>
  );
}

function ListState({ source, empty }: { source: ThreadListSource; empty?: React.ReactNode }) {
  if (empty) return <>{empty}</>;
  if (source.view === 'inbox') return <InboxZero />;
  const [title, body] = isBuiltInView(source.view)
    ? EMPTY_VIEW[source.view]
    : source.view.startsWith('label:')
      ? ['Nothing here', 'No threads carry this label.']
      : ['Nothing here', 'No mail matches this view.'];
  return (
    <Notice data-testid="list-empty" icon={<IconInbox stroke={1.5} />} title={title}>
      {body}
    </Notice>
  );
}

function MailList({
  source,
  title,
  threadId,
  header,
  actions,
  layout,
  empty,
}: {
  source: ThreadListSource;
  title: string;
  threadId: Id<'thr'> | undefined;
  header?: React.ReactNode;
  actions?: React.ReactNode;
  layout: ReaderLayoutState;
  /** Shown when the list is empty, instead of the view's own empty state. */
  empty?: React.ReactNode;
}) {
  const navigate = useNavigate();
  const { entries } = useMailboxes();
  const mailboxes = useMemo(
    () => new Map(entries.map((e) => [e.mailbox.id as string, e])),
    [entries],
  );
  const myAddresses = useMyAddresses(entries);
  const { list, snapshot } = useThreadList(source);
  const listRef = useRef<ThreadListHandle>(null);
  const [cursor, setCursor] = useState(-1);
  const total = snapshot.total ?? 0;
  const showMailbox =
    source.mailboxId === undefined && entries.filter((e) => e.includeInUnified).length > 1;

  const openThread = useCallback(
    (id: Id<'thr'> | undefined) =>
      void navigate({
        to: '.',
        search: (prev: MailSearch) => ({ ...prev, thread: id }),
        replace: id !== undefined && threadId !== undefined,
      }),
    [navigate, threadId],
  );

  const [pendingScroll, setPendingScroll] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (pendingScroll === undefined || total <= pendingScroll || !listRef.current) return;
    // The virtualizer measures its scroll element after mounting: scroll on the next frame.
    const index = pendingScroll;
    const frame = requestAnimationFrame(() => {
      listRef.current?.scrollToIndex(index);
      setPendingScroll(undefined);
    });
    return () => cancelAnimationFrame(frame);
  }, [pendingScroll, total]);

  // Deep link: find the open thread's position so j/k continue from it.
  useEffect(() => {
    if (!threadId) return;
    const local = list.indexOf(threadId);
    if (local !== undefined) {
      setCursor(local);
      return;
    }
    let cancelled = false;
    list.locate(threadId).then(
      (index) => {
        if (cancelled || index === null) return;
        setCursor(index);
        // The list may not be rendered yet (its count is still loading): scroll once it is.
        setPendingScroll(index);
      },
      // The reader still opens; only the list position is unknown.
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [list, threadId]);

  const move = (delta: number) => {
    if (total === 0) return;
    const next = Math.min(total - 1, Math.max(0, cursor < 0 ? 0 : cursor + delta));
    setCursor(next);
    listRef.current?.scrollToIndex(next);
    focusRow(next);
    // Full view moves between open threads; split view previews the row under the cursor.
    if (threadId || layout.split) {
      const row = list.rowAt(next);
      if (row) openThread(row.id);
    }
  };

  const pane = useReaderPane(layout, threadId !== undefined);
  const close = () => {
    if (layout.expanded) return layout.setExpanded(false);
    if (!threadId) return;
    openThread(undefined);
    if (cursor >= 0) {
      listRef.current?.scrollToIndex(cursor);
      focusRow(cursor);
    }
  };

  useListKeys({
    next: () => move(1),
    previous: () => move(-1),
    open: () => {
      const row = list.rowAt(cursor < 0 ? 0 : cursor);
      if (!row) return;
      if (cursor < 0) setCursor(0);
      // In split view, Enter on the previewed thread opens it in full view.
      if (layout.split && row.id === threadId) layout.setExpanded(true);
      else openThread(row.id);
    },
    close,
    current: () => threadId ?? (cursor >= 0 ? list.rowAt(cursor)?.id : undefined),
    loaded: () => loadedIds(list, total),
    readerOpen: threadId !== undefined,
    openThreadId: threadId,
    view: baseView(source.view),
    mailboxId: source.mailboxId,
  });

  // Triage: bulk actions, select all and auto-advance in the reader.
  useTriageList({ list, source, total, openThread });
  // Rows left the list (triage): keep the cursor on a row.
  useEffect(() => {
    if (cursor >= total && total > 0) setCursor(total - 1);
  }, [cursor, total]);

  const peekIndex = threadId ? list.indexOf(threadId) : undefined;
  const summary = threadId ? list.rowAt(peekIndex ?? -1) : undefined;

  let body;
  if (snapshot.status === 'error' && snapshot.total === undefined) {
    body = (
      <ErrorState
        data-testid="list-error"
        title="Couldn’t load this list"
        message={userMessage(snapshot.error)}
        onRetry={() => void list.refresh()}
      />
    );
  } else if (snapshot.total === undefined) {
    body = <SkeletonRows count={8} className="pt-1" data-testid="list-loading" />;
  } else if (snapshot.total === 0) {
    body = <ListState source={source} empty={empty} />;
  } else {
    body = (
      <VirtualThreadList
        ref={listRef}
        list={list}
        snapshot={snapshot}
        mailboxes={mailboxes}
        showMailbox={showMailbox}
        myAddresses={myAddresses}
        openThreadId={threadId}
        cursor={cursor}
        label={title}
        view={baseView(source.view)}
        stacked={layout.split}
        onOpen={(index, id) => {
          setCursor(index);
          openThread(id);
        }}
      />
    );
  }

  const unread = snapshot.unread ?? 0;
  return (
    <ReaderFrame
      layout={layout}
      threadOpen={threadId !== undefined}
      list={
        <>
          <AppHeader
            title={
              <span className="flex items-baseline gap-2">
                {title}
                {/* The count shown is unread; the list's size rides along for tests and tools. */}
                {snapshot.total !== undefined && snapshot.total > 0 ? (
                  <span
                    data-testid="list-count"
                    data-total={snapshot.total}
                    title={unread > 0 ? `${formatCount(unread)} unread` : undefined}
                    className="text-xs font-normal text-fg-tertiary tabular-nums"
                  >
                    {unread > 0 ? formatCount(unread) : null}
                  </span>
                ) : null}
              </span>
            }
            actions={actions}
          />
          <AttentionNotice />
          {header}
          <div className="relative flex min-h-0 flex-1 flex-col">{body}</div>
        </>
      }
      reader={
        threadId ? (
          <ThreadView
            key="reader"
            threadId={threadId}
            summary={summary}
            mailbox={(id) => mailboxes.get(id)}
            showMailbox={showMailbox}
            myAddresses={myAddresses}
            view={baseView(source.view)}
            layout={pane.pane}
            closeLabel={pane.closeLabel}
            onClose={close}
            onExpand={pane.expand}
            onPrevious={peekIndex !== undefined && peekIndex > 0 ? () => move(-1) : undefined}
            onNext={peekIndex !== undefined && peekIndex < total - 1 ? () => move(1) : undefined}
          />
        ) : (
          <SplitEmpty />
        )
      }
    />
  );
}

const NO_FILTERS: MailFilters = {};

/** No mail account yet: the sign-in buttons right here, IMAP's form in a dialog. */
function NoAccounts() {
  const [imap, setImap] = useState<{ open: boolean; preset?: ImapPresetKey }>({ open: false });
  return (
    <Notice
      data-testid="no-accounts"
      icon={<IconMailPlus stroke={1.5} />}
      title="Add an account to get started"
    >
      <p>Connect the inbox you want to use.</p>
      <ProviderButtons
        size="sm"
        onImap={(preset) => setImap(preset ? { open: true, preset } : { open: true })}
        className="mt-4 w-64"
      />
      <ImapDialog
        open={imap.open}
        // Closing keeps the preset, so the form doesn't change while the dialog fades out.
        onOpenChange={(open) => setImap((current) => ({ ...current, open }))}
        {...(imap.preset ? { preset: imap.preset } : {})}
      />
    </Notice>
  );
}

/** The reader's frame (toolbar, subject, message) while a linked thread's mail loads. */
function ReaderSkeleton() {
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="reader-loading" aria-busy="true">
      <div className="h-11 shrink-0" />
      <div className="mx-auto w-full max-w-reader px-4 sm:px-6">
        <div className="pt-8 pb-5">
          <Skeleton className="h-6 w-2/3" />
        </div>
        <div aria-hidden className="flex flex-col gap-3 pt-2">
          <Skeleton className="h-4 w-1/2" />
          <Skeleton className="h-3 w-4/5" />
          <Skeleton className="h-3 w-3/5" />
        </div>
      </div>
    </div>
  );
}

/** States before a list can show: server, capability and accounts. */
export function MailGate({
  children,
  title,
  threadOpen = false,
}: {
  children: React.ReactNode;
  title: string;
  /** A thread fills the view once loaded (a link to it), so loading looks like the reader. */
  threadOpen?: boolean;
}) {
  const server = useServer();
  const { entries, ready } = useMailboxes();
  const status = useMailSyncStatus();
  let state: React.ReactNode = null;
  if (server.state === 'unreachable' || (!status.ready && status.state === 'offline'))
    state = <OfflineNotice />;
  else if (server.state === 'loading' || !ready) {
    if (threadOpen) return <ReaderSkeleton />;
    state = <SkeletonRows count={8} className="pt-1" />;
  } else if (!server.mail)
    state = (
      <Notice data-testid="mail-unavailable" title="Mail isn’t available here">
        This server doesn’t offer the mail module.
      </Notice>
    );
  else if (entries.length === 0) state = <NoAccounts />;
  if (state === null) return <>{children}</>;
  return (
    <div className="flex min-h-full flex-col">
      <AppHeader title={title} />
      {state}
    </div>
  );
}

export function MailPage({
  view,
  mailboxId,
  threadId,
  title: titleOverride,
  header,
  actions,
  filters = NO_FILTERS,
  filterView: filterBaseView = view,
}: {
  view: MailView;
  mailboxId?: Id<'mbx'> | undefined;
  threadId?: Id<'thr'> | undefined;
  /** Label, read state and date filters from the URL (account is `mailboxId`). */
  filters?: MailFilters | undefined;
  /** The view filters apply to, when not `view` itself (Inbox tabs filter the whole Inbox). */
  filterView?: MailView | undefined;
  /** The page title (saved views pass their name). */
  title?: string | undefined;
  /** Shown under the header (Inbox split tabs). */
  header?: React.ReactNode;
  /** Extra header actions (view actions). */
  actions?: React.ReactNode;
}) {
  const { entries } = useMailboxes();
  const labels = useLabels();
  const mailbox = mailboxId ? entries.find((e) => e.mailbox.id === mailboxId) : undefined;
  const labelId = viewLabelId(view);
  const label = labelId ? labels.find((l) => l.id === labelId) : undefined;
  const base =
    titleOverride ?? (isBuiltInView(view) ? VIEW_TITLES[view] : (label?.name ?? 'Label'));
  const title =
    mailbox && view === 'inbox' ? mailbox.name : mailbox ? `${base} · ${mailbox.name}` : base;
  const layout = useReaderLayout(view);
  const filterBar = useFilterFields(filterBaseView, mailboxId, filters);
  // Dates count from local midnight, so the view is the same all day.
  const day = new Date().toDateString();
  const filtered = useMemo(
    () => filteredView(filterBaseView, filters),
    [filterBaseView, filters.label, filters.read, filters.since, day],
  );
  const listView = filtered ?? view;
  const source = useMemo(() => ({ view: listView, mailboxId }), [listView, mailboxId]);
  const counted = useCountedSource(source);
  const headerActions = (
    <>
      {actions}
      {filterBar.fields.length > 0 ? <FilterMenu fields={filterBar.fields} /> : null}
      <SplitToggle layout={layout} />
    </>
  );
  const chips = <FilterChips fields={filterBar.fields} onClear={filterBar.clear} />;
  const empty = filtered ? <FilterEmpty onClear={filterBar.clear} /> : undefined;
  const key = `${listView}|${mailboxId ?? ''}`;
  return (
    <MailGate title={title} threadOpen={threadId !== undefined && !layout.split}>
      {counted ? (
        <MailList
          key={key}
          source={source}
          title={title}
          threadId={threadId}
          header={
            <>
              {header}
              {chips}
            </>
          }
          actions={headerActions}
          layout={layout}
          empty={empty}
        />
      ) : (
        <PagedMailList
          key={key}
          source={source}
          title={title}
          threadId={threadId}
          layout={layout}
          empty={empty}
          header={
            <>
              <AppHeader title={title} actions={headerActions} />
              <AttentionNotice />
              {header}
              {chips}
            </>
          }
        />
      )}
    </MailGate>
  );
}
