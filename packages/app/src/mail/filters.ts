// SPDX-License-Identifier: AGPL-3.0-only

// The filter bar over a mail list: account, label, read state and date. The account filter is
// the list's own `mailbox` scope; the others make a `filter:` view (the base view's clauses and
// the filters), an ordinary view query with the list's scope, hold, counts and triage.
import {
  FilterBase,
  filterView,
  type FilterClause,
  type Label,
  type MailView,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';

export type ReadFilter = 'unread' | 'read';
export const DATE_FILTERS = ['today', '7d', '30d', 'year'] as const;
export type DateFilter = (typeof DATE_FILTERS)[number];

export const DATE_LABELS: Record<DateFilter, string> = {
  today: 'Today',
  '7d': 'Past 7 days',
  '30d': 'Past 30 days',
  year: 'Past year',
};

export const READ_LABELS: Record<ReadFilter, string> = { unread: 'Unread', read: 'Read' };

/** Filters held in the URL beside `mailbox`, so a filtered list can be linked and reloaded. */
export interface MailFilters {
  /** A label name: labels of the same name in several accounts filter together. */
  label?: string | undefined;
  read?: ReadFilter | undefined;
  since?: DateFilter | undefined;
}

export function parseFilters(search: Record<string, unknown>): MailFilters {
  const label =
    typeof search.label === 'string' && search.label.trim() && search.label.length <= 200
      ? search.label
      : undefined;
  const read = search.read === 'unread' || search.read === 'read' ? search.read : undefined;
  const since = DATE_FILTERS.find((d) => d === search.since);
  return {
    ...(label ? { label } : {}),
    ...(read ? { read } : {}),
    ...(since ? { since } : {}),
  };
}

export function filtersActive(filters: MailFilters): boolean {
  return filters.label !== undefined || filters.read !== undefined || filters.since !== undefined;
}

/** Whether the filter bar can narrow this view (built-in lists and labels). */
export function filterBase(view: MailView): FilterBase | undefined {
  const base = FilterBase.safeParse(view);
  return base.success ? base.data : undefined;
}

/** Which filters a view can take. Unread already filters read state; a label view its label. */
export function filterFields(view: MailView): { label: boolean; read: boolean; since: boolean } {
  const base = filterBase(view);
  return {
    label: base !== undefined && !base.startsWith('label:'),
    read: base !== undefined && base !== 'unread',
    since: base !== undefined,
  };
}

/** Local midnight `days` ago. */
function daysAgo(days: number, now: Date): string {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - days).toISOString();
}

const SINCE_DAYS: Record<DateFilter, number> = { today: 0, '7d': 7, '30d': 30, year: 365 };

/**
 * The `filter:` view for a list and its filters, or undefined when nothing beyond the account
 * is filtered (or the view can't be filtered).
 */
export function filteredView(
  view: MailView,
  filters: MailFilters,
  now: Date = new Date(),
): MailView | undefined {
  const base = filterBase(view);
  if (base === undefined) return undefined;
  const fields = filterFields(view);
  const clauses: FilterClause[] = [];
  if (fields.label && filters.label)
    clauses.push({ kind: 'label', value: filters.label, negated: false });
  if (fields.read && filters.read)
    clauses.push({ kind: 'is', value: filters.read, negated: false });
  if (fields.since && filters.since)
    clauses.push({ kind: 'since', value: daysAgo(SINCE_DAYS[filters.since], now), negated: false });
  return clauses.length > 0 ? filterView({ base, clauses }) : undefined;
}

/**
 * Label names worth offering: user labels and folders, not system ones (the views cover those),
 * once each however many accounts have one.
 */
export function filterableLabels(labels: readonly Label[], mailboxId?: Id<'mbx'>): string[] {
  const names = labels
    .filter((l) => l.type === 'user')
    .filter((l) => !mailboxId || l.mailboxId === null || l.mailboxId === mailboxId)
    .map((l) => l.name);
  return [...new Set(names)].toSorted((a, b) => a.localeCompare(b));
}
