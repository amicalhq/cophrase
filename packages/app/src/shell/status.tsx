// SPDX-License-Identifier: AGPL-3.0-only

// Connection and sync status: a quiet line at the bottom of the sidebar, and a slim notice above
// the mail list when an account needs attention while the sidebar is out of sight. Extensions
// may replace either (`sidebar.useStatus`, `mail.list.useNotice`).
import { SyncStatusLine, useSidebar } from '@cophrase/ui';
import { IconAlertCircle, IconChevronRight } from '@tabler/icons-react';
import { Link } from '@tanstack/react-router';
import { useServer } from '../data.ts';
import { useMailListNotice, useSidebarStatus } from '../extension/use.tsx';
import { useMailboxes, useMailSyncStatus, type MailboxEntry } from '../mail/hooks.ts';
import { accountsLink } from '../workspace/settings-links.ts';

export interface MailStatus {
  label: string;
  reachable: boolean;
  /** Accounts that need the user (reconnect, errors). */
  attention: MailboxEntry[];
}

export function useMailStatus(mailboxes: MailboxEntry[]): MailStatus {
  const server = useServer();
  const status = useMailSyncStatus();
  const attention = mailboxes.filter(
    (e) => e.mailbox.status === 'reconnect_required' || e.mailbox.status === 'error',
  );
  if (server.state === 'unreachable')
    return { label: 'Reconnecting…', reachable: false, attention };
  if (server.state === 'loading') return { label: 'Connecting…', reachable: false, attention };
  if (status.state === 'offline') return { label: 'Reconnecting…', reachable: false, attention };
  const syncing = mailboxes.some(
    (e) => e.mailbox.status === 'syncing' || e.mailbox.status === 'connecting',
  );
  const label = !status.ready
    ? 'Connected'
    : attention.length > 0
      ? 'Account needs attention'
      : syncing || status.state === 'resyncing'
        ? 'Syncing…'
        : 'Synced';
  return { label, reachable: true, attention };
}

/** The sidebar's status line. */
export function SyncIndicator({ mailboxes }: { mailboxes: MailboxEntry[] }) {
  const own = useMailStatus(mailboxes);
  const { label, reachable } = useSidebarStatus() ?? own;
  return (
    <SyncStatusLine
      data-testid="sync-indicator"
      className="min-w-0 flex-1 px-1"
      label={label}
      tone={reachable ? 'ok' : 'muted'}
    />
  );
}

/** Above the mail list, only when the sidebar (and its status line) can't be seen. */
export function AttentionNotice() {
  const { open, isMobile } = useSidebar();
  const { entries } = useMailboxes();
  const { attention } = useMailStatus(entries);
  const added = useMailListNotice();
  if (added) return added;
  if ((open && !isMobile) || attention.length === 0) return null;
  const text =
    attention.length === 1
      ? `${attention[0]!.name} needs attention`
      : `${attention.length} accounts need attention`;
  return (
    <Link
      {...accountsLink({ mailboxId: attention[0]?.mailbox.id })}
      data-testid="attention-notice"
      className="mx-3 mb-1 flex h-8 shrink-0 items-center gap-2 rounded-md bg-hover px-2.5 text-xs text-fg-secondary outline-none hover:text-fg focus-visible:ring-2 focus-visible:ring-focus"
    >
      <IconAlertCircle className="size-3.5 shrink-0 text-fg-tertiary" stroke={1.75} />
      <span className="min-w-0 flex-1 truncate">{text}</span>
      <span className="shrink-0 text-fg-tertiary">Reconnect</span>
      <IconChevronRight className="size-3 shrink-0 text-fg-tertiary" stroke={2} />
    </Link>
  );
}
