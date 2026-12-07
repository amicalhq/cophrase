// SPDX-License-Identifier: AGPL-3.0-only

// What Home's "Needs you" card lists, through the thread list API like any other list.
import type { ThreadListSource } from '@cophrase/client';
import {
  filterView,
  type Label,
  type ThreadSummary,
  type UserSettingValue,
} from '@cophrase/contracts';
import { useMemo } from 'react';
import { useThreadList } from '../mail/hooks.ts';

type HomeSetting = UserSettingValue<'home'>;

/** How many senders and subjects Home previews. */
export const PREVIEW_ROWS = 4;

/**
 * Where "Needs you" reads from, in order: unread Inbox mail with the AI priority label where AI
 * labels are set up; with check-ins on, the mail held since the last one (`view=held`, which the
 * server filters by `home.preview`); otherwise unread Inbox mail from people (`view=people`).
 * Each is an ordinary list: the unified scope, the Inbox hold and the screener apply.
 */
export type NeedsYouKind = 'priority' | 'held' | 'people';

/** The app label the AI priority preset made (an AI label named Priority), if any. */
export function priorityLabel(labels: readonly Label[]): Label | undefined {
  return labels.find(
    (l) =>
      l.source === 'app' &&
      l.definition?.kind === 'ai' &&
      l.name.trim().toLowerCase() === 'priority',
  );
}

export function needsYouSource(
  home: HomeSetting,
  priority: Pick<Label, 'name'> | undefined,
): { kind: NeedsYouKind; source: ThreadListSource } {
  if (priority) {
    const view = filterView({
      base: 'inbox',
      clauses: [
        { kind: 'label', value: priority.name, negated: false },
        { kind: 'is', value: 'unread', negated: false },
      ],
    });
    return { kind: 'priority', source: { view } };
  }
  if (home.checkIns.enabled) return { kind: 'held', source: { view: 'held' } };
  return { kind: 'people', source: { view: 'people' } };
}

export interface WaitingMail {
  source: NeedsYouKind;
  /** Unknown until the first count arrives. */
  count: number | undefined;
  rows: ThreadSummary[];
  /** The first answer failed and nothing is loaded. */
  failed: boolean;
}

/** "Needs you": its count and the first few rows. */
export function useWaitingMail(home: HomeSetting, labels: readonly Label[]): WaitingMail {
  const { kind, source } = needsYouSource(home, priorityLabel(labels));
  // A source object per view, so the list subscription survives re-renders.
  const view = source.view;
  const stable = useMemo(() => ({ view }), [view]);
  const { list, snapshot } = useThreadList(stable);
  return useMemo(() => {
    const rows: ThreadSummary[] = [];
    const loaded = Math.min(snapshot.total ?? 0, 50);
    for (let i = 0; i < loaded && rows.length < PREVIEW_ROWS; i += 1) {
      const row = list.rowAt(i);
      if (row) rows.push(row);
    }
    return {
      source: kind,
      count: snapshot.total,
      rows,
      failed: snapshot.status === 'error' && snapshot.total === undefined,
    };
    // `snapshot` is a new object whenever rows or windows change.
  }, [kind, list, snapshot]);
}

/** The display sender of a thread: the most recent participant. */
export function senderOf(thread: ThreadSummary): string {
  const last = thread.participants.at(-1);
  return last ? last.name?.trim() || last.email : 'Unknown sender';
}
