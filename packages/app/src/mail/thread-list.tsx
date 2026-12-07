// SPDX-License-Identifier: AGPL-3.0-only

import type { ThreadList, ThreadListLease, ThreadListSnapshot } from '@cophrase/client';
import type { MailView } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { useTheme } from '@cophrase/ui';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { selection } from '../keyboard/engine.ts';
import type { MailboxEntry } from './hooks.ts';
import { PendingRow, ThreadRow } from './thread-row.tsx';
import { ThreadRowsProvider } from './thread-rows.tsx';

const OVERSCAN = 12;

function rowHeightPx(): number {
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--cp-row-height');
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) && value > 0 ? value : 36;
}

export interface ThreadListHandle {
  scrollToIndex(index: number): void;
}

export interface VirtualThreadListProps {
  list: ThreadList;
  snapshot: ThreadListSnapshot;
  mailboxes: ReadonlyMap<string, MailboxEntry>;
  showMailbox: boolean;
  myAddresses: ReadonlySet<string>;
  openThreadId: Id<'thr'> | undefined;
  cursor: number;
  onOpen: (index: number, threadId: Id<'thr'>) => void;
  label: string;
  view?: MailView | undefined;
  /** Two-line rows, for the narrow list beside a thread. */
  stacked?: boolean;
}

/** Selected thread ids, re-rendering on change. */
function useSelected(): ReadonlySet<Id<'thr'>> {
  return useSyncExternalStore(
    (listener) => selection.subscribe(listener),
    () => selection.get(),
  );
}

/**
 * The thread list, virtualized with TanStack Virtual. The visible range (plus overscan)
 * is leased from the list, which loads the windows that cover it and evicts the rest.
 */
export const VirtualThreadList = forwardRef<ThreadListHandle, VirtualThreadListProps>(
  function VirtualThreadList(
    {
      list,
      snapshot,
      mailboxes,
      showMailbox,
      myAddresses,
      openThreadId,
      cursor,
      onOpen,
      label,
      view,
      stacked = false,
    },
    ref,
  ) {
    const selected = useSelected();
    // Shift-click extends from the last row toggled.
    const anchor = useRef<Id<'thr'> | undefined>(undefined);
    const toggle = (index: number, id: Id<'thr'>, shift: boolean) => {
      const from = anchor.current !== undefined ? list.indexOf(anchor.current) : undefined;
      if (shift && from !== undefined) {
        const [a, b] = from <= index ? [from, index] : [index, from];
        const next = new Set(selection.get());
        const adding = !selected.has(id);
        for (let i = a; i <= b; i++) {
          const row = list.rowAt(i);
          if (!row) continue;
          if (adding) next.add(row.id);
          else next.delete(row.id);
        }
        selection.set(next);
      } else {
        selection.toggle(id);
      }
      anchor.current = id;
    };
    const scrollRef = useRef<HTMLDivElement>(null);
    const { density } = useTheme();
    const [baseHeight, setBaseHeight] = useState(36);
    useLayoutEffect(() => setBaseHeight(rowHeightPx()), [density]);
    // Matches `h-row-stacked` (the row height token times 1.75).
    const rowHeight = stacked ? baseHeight * 1.75 : baseHeight;

    const total = snapshot.total ?? 0;
    const virtualizer = useVirtualizer({
      count: total,
      getScrollElement: () => scrollRef.current,
      estimateSize: () => rowHeight,
      overscan: OVERSCAN,
      paddingStart: 4,
      paddingEnd: 24,
    });
    useEffect(() => virtualizer.measure(), [virtualizer, rowHeight]);

    useImperativeHandle(
      ref,
      () => ({ scrollToIndex: (index) => virtualizer.scrollToIndex(index, { align: 'auto' }) }),
      [virtualizer],
    );

    const [lease, setLease] = useState<ThreadListLease>();
    useEffect(() => {
      const next = list.lease();
      setLease(next);
      return () => next.release();
    }, [list]);

    const items = virtualizer.getVirtualItems();
    const first = items[0]?.index ?? 0;
    const last = items.at(-1)?.index;
    useEffect(() => {
      if (!lease) return;
      // Before the count is known, ask for one screenful so the first window loads.
      const end =
        last !== undefined
          ? last + 1 + OVERSCAN
          : Math.ceil((scrollRef.current?.clientHeight ?? 800) / rowHeight) + OVERSCAN;
      lease.setRange(Math.max(0, first - OVERSCAN), end);
    }, [lease, first, last, rowHeight]);

    // Rows are re-read when the list version changes (new rows, feed updates).
    const now = useMemo(() => new Date(), []);
    void snapshot.version;

    return (
      <div
        ref={scrollRef}
        data-testid="thread-list-scroll"
        data-tray-inset
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain [contain:strict]"
      >
        <ThreadRowsProvider>
          <div
            role="list"
            aria-label={label}
            data-testid="thread-list"
            className="relative w-full"
            style={{ height: virtualizer.getTotalSize() }}
          >
            {items.map((item) => {
              const thread = list.rowAt(item.index);
              const style = {
                position: 'absolute' as const,
                top: 0,
                transform: `translateY(${item.start}px)`,
                insetInline: 'var(--cp-gutter)',
              };
              if (!thread)
                return <PendingRow key={`p${item.index}`} style={style} stacked={stacked} />;
              return (
                <ThreadRow
                  key={thread.id}
                  style={style}
                  thread={thread}
                  mailbox={mailboxes.get(thread.mailboxId)}
                  showMailbox={showMailbox}
                  myAddresses={myAddresses}
                  selected={thread.id === openThreadId}
                  cursor={item.index === cursor}
                  index={item.index}
                  setSize={snapshot.total}
                  now={now}
                  onOpen={() => onOpen(item.index, thread.id)}
                  checked={selected.has(thread.id)}
                  selecting={selected.size > 0}
                  onToggleSelect={(event) => toggle(item.index, thread.id, event.shiftKey)}
                  view={view}
                  openThreadId={openThreadId}
                  layout={stacked ? 'stacked' : 'line'}
                />
              );
            })}
          </div>
        </ThreadRowsProvider>
      </div>
    );
  },
);
