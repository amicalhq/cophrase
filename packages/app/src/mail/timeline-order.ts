// SPDX-License-Identifier: AGPL-3.0-only

// The reader's timeline order: messages, with the entries extensions add between them by time,
// and the fold of older messages in long threads.
import type { ReactNode } from 'react';

/** A timeline entry shown between messages by time (what an extension adds to a thread). */
export interface TimelineExtra {
  key: string;
  at: string;
  node: ReactNode;
}

/**
 * Messages and extras in time order (ties: the message first). With `collapse`, everything
 * strictly between the first message and the second-to-last one is folded behind one button.
 */
export function orderTimeline<M extends { id: string; internalDate: string }>(
  messages: readonly M[],
  extras: readonly TimelineExtra[],
  collapse: boolean,
): {
  before: ({ kind: 'message'; message: M } | { kind: 'extra'; extra: TimelineExtra })[];
  hidden: number;
  after: ({ kind: 'message'; message: M } | { kind: 'extra'; extra: TimelineExtra })[];
} {
  type Item = { kind: 'message'; message: M } | { kind: 'extra'; extra: TimelineExtra };
  const at = (item: Item) =>
    Date.parse(item.kind === 'message' ? item.message.internalDate : item.extra.at);
  const items: Item[] = [
    ...messages.map((message) => ({ kind: 'message' as const, message })),
    ...extras.map((extra) => ({ kind: 'extra' as const, extra })),
  ].sort(
    (a, b) => at(a) - at(b) || (a.kind === 'message' ? -1 : 1) - (b.kind === 'message' ? -1 : 1),
  );
  if (!collapse || messages.length <= 4) return { before: items, hidden: 0, after: [] };
  const index = (message: M) =>
    items.findIndex((item) => item.kind === 'message' && item.message.id === message.id);
  const cutStart = index(messages[0]!) + 1;
  const cutEnd = index(messages[messages.length - 2]!);
  return {
    before: items.slice(0, cutStart),
    hidden: messages.length - 3,
    after: items.slice(cutEnd),
  };
}
