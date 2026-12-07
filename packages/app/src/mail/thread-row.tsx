// SPDX-License-Identifier: AGPL-3.0-only

import type { TriageContext } from '@cophrase/client';
import type { MailView, ThreadSummary } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import {
  cn,
  ListRow,
  SenderAvatar,
  type SenderAvatarImage,
  type SenderAvatarProps,
  type SenderAvatarSize,
} from '@cophrase/ui';
import { IconPaperclip, IconStarFilled } from '@tabler/icons-react';
import { useMemo, useState, type CSSProperties, type MouseEvent } from 'react';
import { threadBrandAllowed } from '../avatars/avatars.tsx';
import { listTime, participantsLabel } from './format.ts';
import type { MailboxEntry } from './hooks.ts';
import { mailStore } from './store.ts';
import { useThreadRows } from './thread-rows.tsx';
import { RowCheckbox, TriageButtons } from './triage-ui.tsx';

export interface ThreadRowProps {
  thread: ThreadSummary;
  mailbox: MailboxEntry | undefined;
  /** Ring the avatar in the mailbox color (unified views with several mailboxes). */
  showMailbox: boolean;
  myAddresses: ReadonlySet<string>;
  selected: boolean;
  /** Keyboard cursor (j/k) when it differs from the open thread. */
  cursor?: boolean;
  onOpen: () => void;
  index: number;
  setSize: number | undefined;
  now: Date;
  style?: CSSProperties;
  className?: string;
  /** In the multi-selection. */
  checked?: boolean;
  /** A selection exists, so every row shows its checkbox. */
  selecting?: boolean;
  /** Toggle selection (shift extends a range). Without it the row has no checkbox. */
  onToggleSelect?: ((event: MouseEvent) => void) | undefined;
  /** The list's view, for hover actions that depend on it (done vs archive, restore). */
  view?: MailView | undefined;
  openThreadId?: Id<'thr'> | undefined;
  /** One line (default) or two (the narrow list beside a thread). */
  layout?: 'line' | 'stacked';
}

/** The avatar, swapped for a checkbox on hover and while selecting. */
function SelectableAvatar({
  name,
  email,
  image,
  ring,
  size,
  checked,
  selecting,
  onToggle,
  label,
}: {
  name: string;
  email: string;
  image: SenderAvatarImage | null;
  ring: SenderAvatarProps['ring'];
  size: SenderAvatarSize;
  checked: boolean;
  selecting: boolean;
  onToggle: (event: MouseEvent) => void;
  label: string;
}) {
  const showBox = checked || selecting;
  return (
    <span
      className={cn('relative flex items-center justify-center', size === 28 ? 'size-7' : 'size-5')}
    >
      <SenderAvatar
        email={email}
        name={name}
        size={size}
        image={image}
        ring={ring}
        contentClassName={
          showBox ? 'invisible' : 'group-hover/row:invisible group-focus-within/row:invisible'
        }
      />
      <span
        className={cn(
          'absolute inset-0 flex items-center justify-center',
          showBox ? '' : 'invisible group-hover/row:visible group-focus-within/row:visible',
        )}
      >
        <RowCheckbox checked={checked} onToggle={onToggle} label={label} />
      </span>
    </span>
  );
}

/** A thread in a list: participants and count, subject, muted snippet, markers and time. */
export function ThreadRow({
  thread,
  mailbox,
  showMailbox,
  myAddresses,
  selected,
  cursor = false,
  onOpen,
  index,
  setSize,
  now,
  style,
  className,
  checked = false,
  selecting = false,
  onToggleSelect,
  view,
  openThreadId,
  layout = 'line',
}: ThreadRowProps) {
  const unread = thread.unreadCount > 0;
  const who = participantsLabel(thread, myAddresses);
  const last = thread.participants.at(-1);
  // Read once for the whole list (thread-rows.tsx), not subscribed to per row.
  const { avatarFor, extensionMarksOf, avatarSize } = useThreadRows();
  const brandAllowed = threadBrandAllowed(thread, mailStore().systemLabels());
  const image = useMemo(
    () => avatarFor(last?.email, brandAllowed),
    [avatarFor, last?.email, brandAllowed],
  );
  // Hover actions mount only while the row is hovered or focused.
  const [active, setActive] = useState(false);
  const extensionMarks = extensionMarksOf(thread.id);
  const ring = showMailbox && mailbox ? { color: mailbox.color } : undefined;
  const context = (): TriageContext => ({
    threadIds: [thread.id],
    fromSelection: false,
    source: 'pointer',
    scope: 'list',
    view,
    mailboxId: thread.mailboxId,
    openThreadId,
  });
  return (
    <ListRow
      data-testid="thread-row"
      data-thread={thread.id}
      layout={layout}
      data-cursor={cursor || undefined}
      data-checked={checked || undefined}
      onMouseEnter={() => setActive(true)}
      onMouseLeave={() => setActive(false)}
      onFocus={() => setActive(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setActive(false);
      }}
      {...(onToggleSelect
        ? {
            leading: (
              <SelectableAvatar
                name={last?.name ?? ''}
                email={last?.email ?? ''}
                image={image}
                ring={ring}
                size={avatarSize}
                checked={checked}
                selecting={selecting}
                onToggle={onToggleSelect}
                label={`Select ${thread.subject || 'thread'}`}
              />
            ),
          }
        : {})}
      actions={
        active ? (
          <TriageButtons threads={[thread]} context={context} variant="row" view={view} />
        ) : undefined
      }
      aria-posinset={index + 1}
      {...(setSize !== undefined ? { 'aria-setsize': setSize } : {})}
      style={style}
      className={cn((cursor || checked) && 'bg-selected hover:bg-selected', className)}
      primary={
        <>
          {who}
          {thread.messageCount > 1 ? (
            <span className="ms-1.5 text-xs font-normal text-fg-tertiary tabular-nums">
              {thread.messageCount}
            </span>
          ) : null}
        </>
      }
      avatarName={last?.name ?? ''}
      avatarEmail={last?.email ?? ''}
      avatarImage={image}
      avatarSize={avatarSize}
      avatarRing={ring}
      labelSuffix={showMailbox && mailbox ? mailbox.name : undefined}
      subject={thread.subject || '(no subject)'}
      preview={thread.snippet}
      time={listTime(thread.lastMessageAt, now)}
      timeISO={thread.lastMessageAt}
      unread={unread}
      selected={selected}
      indicators={
        thread.hasAttachments || thread.starred || extensionMarks != null ? (
          <>
            {extensionMarks}
            {thread.hasAttachments ? (
              <IconPaperclip aria-label="Has attachments" stroke={1.75} />
            ) : null}
            {thread.starred ? <IconStarFilled aria-label="Starred" /> : null}
          </>
        ) : undefined
      }
      onOpen={onOpen}
    />
  );
}

/** A placeholder in the shape of a row, for rows whose window is still loading. */
export function PendingRow({
  style,
  stacked = false,
}: {
  style?: CSSProperties;
  stacked?: boolean;
}) {
  return (
    <div
      aria-hidden
      data-testid="thread-row-pending"
      style={style}
      className={cn('flex items-center gap-3 px-2', stacked ? 'h-row-stacked' : 'h-row')}
    >
      <span className="size-5 shrink-0 rounded-full bg-hover" />
      <span className="h-2.5 w-28 shrink-0 rounded-sm bg-hover" />
      <span className="h-2.5 w-1/3 rounded-sm bg-hover/70" />
    </div>
  );
}
