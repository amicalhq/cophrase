// SPDX-License-Identifier: AGPL-3.0-only

import type {
  SyncStatus,
  ThreadList,
  ThreadListSnapshot,
  ThreadListSource,
} from '@cophrase/client';
import type { Label, Mailbox, MailboxPreference, ThreadSummary } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useLiveQuery } from '@tanstack/react-db';
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { mailStore } from './store.ts';

export interface MailboxEntry {
  mailbox: Mailbox;
  preference: MailboxPreference | undefined;
  /** Preference name, else the provider display name, else the address. */
  name: string;
  color: string | null;
  sortOrder: number;
  includeInUnified: boolean;
}

/** Mailboxes joined with their preferences, in the user's order. */
export function useMailboxes(): { entries: MailboxEntry[]; ready: boolean } {
  const store = mailStore();
  const { data: mailboxes, isReady } = useLiveQuery({
    query: (q) => q.from({ mailbox: store.mailboxes }),
  });
  const { data: preferences } = useLiveQuery({
    query: (q) => q.from({ preference: store.preferences }),
  });
  const entries = useMemo(() => {
    const prefs = new Map(preferences.map((p) => [p.mailboxId, p]));
    return mailboxes
      .map((mailbox, index): MailboxEntry => {
        const preference = prefs.get(mailbox.id);
        return {
          mailbox,
          preference,
          name: preference?.displayName?.trim() || mailbox.displayName || mailbox.address,
          color: preference?.color ?? null,
          sortOrder: preference?.sortOrder ?? 1000 + index,
          includeInUnified: preference?.includeInUnified ?? true,
        };
      })
      .sort(
        (a, b) => a.sortOrder - b.sortOrder || a.mailbox.address.localeCompare(b.mailbox.address),
      );
  }, [mailboxes, preferences]);
  return { entries, ready: isReady };
}

/**
 * Labels with their unread counts as the user will see them: changes not yet sent to the server
 * (mark read, archive) apply at once; the feed's counts take over once the server has them.
 */
export function useLabels(): Label[] {
  const store = mailStore();
  const { data } = useLiveQuery({ query: (q) => q.from({ label: store.labels }) });
  const version = useSyncExternalStore(
    (listener) => store.outbox.subscribe(listener),
    () => store.outbox.version(),
  );
  return useMemo(() => {
    const delta = unreadDelta(store.outbox.unsent());
    if (delta.size === 0) return data;
    return data.map((label) => {
      const d = delta.get(label.id);
      return d ? { ...label, unreadCount: Math.max(0, label.unreadCount + d) } : label;
    });
    // `version` changes whenever the outbox does, so the counts follow it.
  }, [data, version, store]);
}

/** Per label, unread threads the pending changes add (+) or take away (−). */
export function unreadDelta(
  unsent: Iterable<{ base: ThreadSummary; effective: ThreadSummary }>,
): Map<string, number> {
  const delta = new Map<string, number>();
  const seen = new Set<string>();
  const add = (id: string, n: number) => delta.set(id, (delta.get(id) ?? 0) + n);
  for (const { base, effective } of unsent) {
    if (seen.has(base.id)) continue;
    seen.add(base.id);
    if (base.unreadCount > 0) for (const id of base.labelIds) add(id, -1);
    if (effective.unreadCount > 0) for (const id of effective.labelIds) add(id, 1);
  }
  for (const [id, n] of delta) if (n === 0) delta.delete(id);
  return delta;
}

export function useMailSyncStatus(): SyncStatus {
  const status = mailStore().mailboxes.utils.status;
  return useSyncExternalStore(
    (onChange) => status.subscribe(onChange),
    () => status.get(),
  );
}

/** The account owner's addresses, for "me" in participant lists. */
export function useMyAddresses(entries: MailboxEntry[]): ReadonlySet<string> {
  return useMemo(() => new Set(entries.map((e) => e.mailbox.address.toLowerCase())), [entries]);
}

/** Rows kept loaded at the top of a mounted list (one window). */
const FIRST_PAGE = 50;

export function useThreadList(source: ThreadListSource): {
  list: ThreadList;
  snapshot: ThreadListSnapshot;
} {
  const threads = mailStore().threads;
  const { view, mailboxId } = source;
  // Sources are compared by value; `list` returns the same list for equal sources.
  const list = useMemo(() => threads.list({ view, mailboxId }), [threads, view, mailboxId]);
  // While the list is mounted, keep its count and first page loading and live: the
  // virtualized rows (which lease their own visible range) render only once the count is in.
  useEffect(() => {
    const lease = list.lease();
    lease.setRange(0, FIRST_PAGE);
    return () => lease.release();
  }, [list]);
  const subscribe = useCallback((onChange: () => void) => list.subscribe(onChange), [list]);
  const snapshot = useSyncExternalStore(subscribe, () => list.getSnapshot());
  return { list, snapshot };
}

export function useThreadDetail(threadId: Id<'thr'> | undefined) {
  return useQuery({
    queryKey: ['mail', 'thread', threadId],
    queryFn: () => mailStore().mail.threads.get(threadId!),
    enabled: threadId !== undefined,
    staleTime: 30_000,
  });
}

export function useMessageBody(
  messageId: Id<'msg'>,
  remoteImages: 'block' | 'allow',
  enabled: boolean,
) {
  return useQuery({
    queryKey: ['mail', 'body', messageId, remoteImages],
    queryFn: () => mailStore().mail.messages.body(messageId, remoteImages),
    enabled,
    staleTime: 5 * 60_000,
  });
}

export function useSearch(q: string, mailboxId?: Id<'mbx'>) {
  return useInfiniteQuery({
    queryKey: ['mail', 'search', q, mailboxId ?? '*'],
    queryFn: ({ pageParam }) =>
      mailStore().mail.search({ q, mailboxId, after: pageParam, limit: 50 }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next ?? undefined,
    enabled: q.trim().length > 0,
    staleTime: 30_000,
  });
}
