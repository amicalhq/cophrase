// SPDX-License-Identifier: AGPL-3.0-only

// The sidebar's Try section: a short action row for each feature this person hasn't started
// using yet, leading to its setup. Each row is derived from what exists (a calendar, an AI
// model), so it leaves once the feature is used, and the section shows only while it has a row.
// Navigation names what you can do; it never explains why something is missing.
import type { NavItem, NavSection } from '@cophrase/ui';
import { IconCalendar, IconSparkles } from '@tabler/icons-react';
import { Link } from '@tanstack/react-router';
import type * as React from 'react';
import { useAiAvailable } from '../ai/settings/data.ts';
import { useAiConfigured } from '../ai/settings/gate.tsx';
import { useCalendarAvailable } from '../calendar/beside-mail.ts';
import { useMailboxes } from '../mail/hooks.ts';

/** The section's id: extensions add rows to it with `sidebar.useItems`. */
export const TRY_SECTION_ID = 'try';

/** The Try section, with no items when there is nothing left to try. */
export function useTrySection(pathname: string): NavSection {
  const { entries: mailboxes, ready: mailboxesReady } = useMailboxes();
  const calendarAvailable = useCalendarAvailable();
  const aiAvailable = useAiAvailable();
  const aiConfigured = useAiConfigured();

  const link = (prefix: string, render: React.ReactElement) => ({
    active: pathname.startsWith(prefix),
    render,
  });
  const items: NavItem[] = [];

  // Calendar: linked accounts, none with calendar on.
  const calendarOn = mailboxes.some(
    (entry) =>
      entry.mailbox.capabilities.calendar &&
      (entry.mailbox.services ?? ['mail']).includes('calendar'),
  );
  if (calendarAvailable && mailboxesReady && mailboxes.length > 0 && !calendarOn) {
    items.push({
      id: 'try-calendar',
      label: 'Connect calendar',
      icon: IconCalendar,
      ...link('/settings/accounts', <Link to="/settings/accounts" />),
    });
  }

  // AI: the server offers it and no model is set up yet.
  if (aiAvailable && aiConfigured === false) {
    items.push({
      id: 'try-ai',
      label: 'Set up AI',
      icon: IconSparkles,
      ...link('/settings/ai', <Link to="/settings/ai" />),
    });
  }

  return { id: TRY_SECTION_ID, label: 'Try', items };
}
