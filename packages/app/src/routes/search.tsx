// SPDX-License-Identifier: AGPL-3.0-only

import type { ThreadSummary } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import {
  AppHeader,
  Button,
  ErrorState,
  InlineNotice,
  ListRows,
  Notice,
  SkeletonRows,
} from '@cophrase/ui';
import { IconCloudSearch, IconSearch } from '@tabler/icons-react';
import { useNavigate } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { userMessage } from '../errors.ts';
import { useMailboxes, useMyAddresses, useSearch } from '../mail/hooks.ts';
import { useListKeys } from '../mail/keyboard.ts';
import { ThreadView } from '../mail/reader.tsx';
import {
  ReaderFrame,
  SplitEmpty,
  SplitToggle,
  useReaderLayout,
  useReaderPane,
  type ReaderLayoutState,
} from '../mail/reader-layout.tsx';
import { HeaderSearch } from '../mail/search-box.tsx';
import { ThreadRow } from '../mail/thread-row.tsx';
import { ThreadRowsProvider } from '../mail/thread-rows.tsx';
import { SaveSearch } from '../mail/views.tsx';
import { focusRow, MailGate } from './mail.tsx';

export interface SearchParams {
  q: string;
  thread?: Id<'thr'> | undefined;
}

export function validateSearchParams(search: Record<string, unknown>): SearchParams {
  const thread = search.thread;
  return {
    q: typeof search.q === 'string' ? search.q : '',
    thread:
      typeof thread === 'string' && thread.startsWith('thr_') ? (thread as Id<'thr'>) : undefined,
  };
}

/** Search results as a list beside the reader; the filter bar shows a filtered view through it. */
export function SearchList({
  q,
  mailboxId,
  threadId,
  layout,
  header,
  open,
  label = `Results for ${q}`,
  empty,
}: {
  q: string;
  mailboxId?: Id<'mbx'> | undefined;
  threadId: Id<'thr'> | undefined;
  layout: ReaderLayoutState;
  header: React.ReactNode;
  /** Open a thread (undefined closes the reader). */
  open: (id: Id<'thr'> | undefined, replace: boolean) => void;
  /** The list's accessible name. */
  label?: string;
  /** Shown when nothing matches. */
  empty?: React.ReactNode;
}) {
  const search = useSearch(q, mailboxId);
  const { entries } = useMailboxes();
  const mailboxes = useMemo(
    () => new Map(entries.map((e) => [e.mailbox.id as string, e])),
    [entries],
  );
  const myAddresses = useMyAddresses(entries);
  const threads: ThreadSummary[] = useMemo(() => {
    const seen = new Set<string>();
    return (search.data?.pages ?? [])
      .flatMap((page) => page.threads)
      .filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true)));
  }, [search.data]);
  const partial = search.data?.pages.some((p) => p.coverage === 'partial') ?? false;
  const [cursor, setCursor] = useState(-1);
  const now = useMemo(() => new Date(), []);
  const showMailbox = mailboxId === undefined && entries.length > 1;
  // A reload with a thread open: j/k continue from it.
  const openIndex = threadId ? threads.findIndex((t) => t.id === threadId) : -1;
  useEffect(() => {
    if (cursor < 0 && openIndex >= 0) setCursor(openIndex);
  }, [cursor, openIndex]);
  const openThread = (id: Id<'thr'> | undefined) =>
    open(id, id !== undefined && threadId !== undefined);
  const move = (delta: number) => {
    if (threads.length === 0) return;
    const next = Math.min(threads.length - 1, Math.max(0, cursor < 0 ? 0 : cursor + delta));
    setCursor(next);
    focusRow(next);
    if (threadId || layout.split) openThread(threads[next]!.id);
  };
  const pane = useReaderPane(layout, threadId !== undefined);
  const close = () => {
    if (layout.expanded) layout.setExpanded(false);
    else if (threadId) openThread(undefined);
  };
  useListKeys({
    next: () => move(1),
    previous: () => move(-1),
    open: () => {
      const row = threads[cursor < 0 ? 0 : cursor];
      if (!row) return;
      if (layout.split && row.id === threadId) layout.setExpanded(true);
      else openThread(row.id);
    },
    close,
    current: () => threadId ?? threads[cursor]?.id,
    loaded: () => threads.map((t) => t.id),
    readerOpen: threadId !== undefined,
    openThreadId: threadId,
  });

  const withHeader = (state: React.ReactNode) => (
    <div className="flex h-full min-h-0 flex-col">
      {header}
      {state}
    </div>
  );
  if (!q.trim()) {
    return withHeader(
      <Notice icon={<IconSearch stroke={1.5} />} title="Search your mail">
        Try <span className="text-fg-secondary">from:priya</span>,{' '}
        <span className="text-fg-secondary">has:attachment</span> or{' '}
        <span className="text-fg-secondary">is:unread</span>.
      </Notice>,
    );
  }
  if (search.isError && !search.data) {
    return withHeader(
      <ErrorState
        data-testid="search-error"
        title="Search failed"
        message={userMessage(search.error)}
        onRetry={() => void search.refetch()}
      />,
    );
  }
  if (!search.data)
    return withHeader(<SkeletonRows count={6} className="pt-1" data-testid="search-loading" />);

  const index = threadId ? threads.findIndex((t) => t.id === threadId) : -1;
  const listBody = (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      {partial ? (
        <div className="px-gutter pt-3">
          <InlineNotice data-testid="partial-results" icon={<IconCloudSearch stroke={1.75} />}>
            Showing partial results — older mail isn’t fully stored on this device, so the provider
            was searched too.
          </InlineNotice>
        </div>
      ) : null}
      {threads.length === 0 ? (
        (empty ?? (
          <Notice data-testid="search-empty" icon={<IconSearch stroke={1.5} />} title="No results">
            Nothing matches <span className="text-fg-secondary">{q}</span>.
          </Notice>
        ))
      ) : (
        <ThreadRowsProvider>
          <ListRows aria-label={label} data-testid="search-results" className="pt-1 pb-6">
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
                  openThread(thread.id);
                }}
                layout={layout.split ? 'stacked' : 'line'}
              />
            ))}
            {search.hasNextPage ? (
              <div className="flex justify-center pt-3">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={search.isFetchingNextPage}
                  onClick={() => void search.fetchNextPage()}
                >
                  {search.isFetchingNextPage ? 'Loading…' : 'Show more results'}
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
            layout={pane.pane}
            closeLabel={pane.closeLabel}
            onClose={close}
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

export function SearchPage({ q, threadId }: { q: string; threadId: Id<'thr'> | undefined }) {
  const layout = useReaderLayout('search');
  const navigate = useNavigate();
  const open = useCallback(
    (id: Id<'thr'> | undefined, replace: boolean) =>
      void navigate({ to: '/search', search: { q, thread: id }, replace }),
    [navigate, q],
  );
  return (
    <MailGate title="Search">
      <SearchList
        key={q}
        q={q}
        threadId={threadId}
        layout={layout}
        open={open}
        header={
          <AppHeader
            title="Search"
            actions={
              <>
                <SaveSearch q={q} />
                <HeaderSearch initial={q} autoFocus={!q} />
                <SplitToggle layout={layout} />
              </>
            }
          />
        }
      />
    </MailGate>
  );
}
