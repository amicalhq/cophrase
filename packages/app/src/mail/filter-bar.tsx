// SPDX-License-Identifier: AGPL-3.0-only

import type { MailView } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { MailboxDot, type FilterField } from '@cophrase/ui';
import { IconCalendar, IconCircleDot, IconTag, IconUser } from '@tabler/icons-react';
import { useNavigate } from '@tanstack/react-router';
import { useMemo } from 'react';
import {
  DATE_FILTERS,
  DATE_LABELS,
  filterableLabels,
  filterFields,
  READ_LABELS,
  type MailFilters,
} from './filters.ts';
import { useLabels, useMailboxes } from './hooks.ts';

/** URL keys the filter bar owns (with `mailbox`). */
type FilterKey = 'mailbox' | keyof MailFilters;

/**
 * The filter bar's fields for a list: account (several accounts only), label, read state and
 * date, as far as the view can take them. Changing one rewrites the URL and closes the reader.
 */
export function useFilterFields(
  view: MailView,
  mailboxId: Id<'mbx'> | undefined,
  filters: MailFilters,
): { fields: FilterField[]; clear: () => void } {
  const navigate = useNavigate();
  const { entries } = useMailboxes();
  const labels = useLabels();
  return useMemo(() => {
    const set = (key: FilterKey, value: string | undefined) =>
      void navigate({
        to: '.',
        // The key is one of the mail search fields; widened to a record, the router's union of
        // every route's search type can't check it (it does at the call sites that name a key).
        search: ((prev: Record<string, unknown>) => ({
          ...prev,
          [key]: value,
          thread: undefined,
        })) as never,
      });
    const can = filterFields(view);
    const fields: FilterField[] = [];
    const unified = entries.filter((e) => e.includeInUnified);
    // A mailbox's own list (its inbox in the sidebar) is already one account: keep the chip
    // so it can be removed, but offer the choice only when there is one to make.
    if (unified.length > 1 || mailboxId) {
      fields.push({
        id: 'account',
        label: 'Account',
        icon: <IconUser stroke={1.75} />,
        options: entries.map((e) => ({
          value: e.mailbox.id,
          label: e.name,
          icon: <MailboxDot color={e.color} className="size-1.5" />,
        })),
        value: mailboxId,
        onChange: (v) => set('mailbox', v),
      });
    }
    if (can.label) {
      const options = filterableLabels(labels, mailboxId).map((name) => ({
        value: name,
        label: name,
      }));
      // A label from the URL that isn't loaded (yet) still shows.
      if (filters.label && !options.some((o) => o.value === filters.label))
        options.push({ value: filters.label, label: filters.label });
      fields.push({
        id: 'label',
        label: 'Label',
        icon: <IconTag stroke={1.75} />,
        options,
        value: filters.label,
        onChange: (v) => set('label', v),
      });
    }
    if (can.read) {
      fields.push({
        id: 'read',
        label: 'Status',
        icon: <IconCircleDot stroke={1.75} />,
        options: (['unread', 'read'] as const).map((value) => ({
          value,
          label: READ_LABELS[value],
        })),
        value: filters.read,
        onChange: (v) => set('read', v),
      });
    }
    if (can.since) {
      fields.push({
        id: 'date',
        label: 'Date',
        icon: <IconCalendar stroke={1.75} />,
        options: DATE_FILTERS.map((value) => ({ value, label: DATE_LABELS[value] })),
        value: filters.since,
        onChange: (v) => set('since', v),
      });
    }
    const clear = () =>
      void navigate({
        to: '.',
        search: (prev: Record<string, unknown>) => ({
          ...prev,
          mailbox: undefined,
          label: undefined,
          read: undefined,
          since: undefined,
          thread: undefined,
        }),
      });
    return { fields, clear };
  }, [navigate, entries, labels, view, mailboxId, filters.label, filters.read, filters.since]);
}
