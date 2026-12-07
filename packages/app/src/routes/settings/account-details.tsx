// SPDX-License-Identifier: AGPL-3.0-only

// An account's own settings, from its row on Accounts: the name and color it shows with, whether
// it is in the unified views, what extensions add, and (its owner) its automatic replies. Only you
// see the name and color.
import { MAIL_COMMANDS, type MailboxPreference } from '@cophrase/contracts';
import {
  Card,
  CardRow,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  MAILBOX_COLORS,
  MailboxDot,
  Switch,
  cn,
  toast,
} from '@cophrase/ui';
import { IconCheck } from '@tabler/icons-react';
import { useEffect, useId, useState, type KeyboardEvent } from 'react';
import type { MailboxEntry } from '../../mail/hooks.ts';
import { mailboxPreferences, mailStore } from '../../mail/store.ts';
import { apiFor } from '../../workspace/set.ts';
import { refusalError, userMessage } from '../../errors.ts';
import { Region } from '../../extension/use.tsx';
import { AccountAutoReplies } from './auto-replies.tsx';

type Patch = Partial<
  Pick<MailboxPreference, 'displayName' | 'color' | 'sortOrder' | 'includeInUnified'>
>;

function reportSaveFailure(error: unknown) {
  toast.error('Couldn’t save', {
    description: userMessage(error),
  });
}

/**
 * Preference edit. With a stored row it is optimistic (the feed confirms it, a rejection
 * rolls it back); a mailbox nobody has customized yet has no row, so the command creates it
 * and the feed delivers it.
 */
export function savePreference(mailboxId: MailboxEntry['mailbox']['id'], patch: Patch) {
  const preferences = mailboxPreferences(mailboxId);
  if (preferences.has(mailboxId)) {
    preferences
      .update(mailboxId, (draft) => {
        Object.assign(draft, patch);
      })
      .when('settled')
      .catch(reportSaveFailure);
    return;
  }
  apiFor(mailStore().workspaces?.ofMailbox(mailboxId))
    .commands.send({ type: MAIL_COMMANDS.updatePreference, payload: { mailboxId, ...patch } })
    .then((response) => {
      if (response.status === 'rejected') throw refusalError(response.error);
    })
    .catch(reportSaveFailure);
}

function NameField({ entry }: { entry: MailboxEntry }) {
  const id = useId();
  const saved = entry.preference?.displayName ?? '';
  const [value, setValue] = useState(saved);
  useEffect(() => setValue(saved), [saved]);
  const commit = () => {
    const next = value.trim();
    if (next === saved.trim()) return;
    savePreference(entry.mailbox.id, { displayName: next ? next : null });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      event.currentTarget.blur();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setValue(saved);
    }
  };
  return (
    <CardRow label="Name" description="Shown in the sidebar and on messages." htmlFor={id}>
      <Input
        id={id}
        data-testid="mailbox-name"
        className="h-7 w-48 sm:w-56"
        value={value}
        maxLength={120}
        placeholder={entry.mailbox.displayName ?? entry.mailbox.address}
        onChange={(event) => setValue(event.target.value)}
        onBlur={commit}
        onKeyDown={onKeyDown}
      />
    </CardRow>
  );
}

function ColorField({ entry }: { entry: MailboxEntry }) {
  const label = useId();
  return (
    <CardRow label={<span id={label}>Color</span>}>
      <div
        role="radiogroup"
        aria-labelledby={label}
        className="flex max-w-56 flex-wrap justify-end gap-1.5 sm:max-w-none"
      >
        {MAILBOX_COLORS.map((color) => {
          const selected = entry.color?.toLowerCase() === color.value;
          return (
            <button
              key={color.value}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={color.name}
              title={color.name}
              onClick={() => savePreference(entry.mailbox.id, { color: color.value })}
              className={cn(
                'flex size-5 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card',
                selected && 'ring-2 ring-fg/40 ring-offset-2 ring-offset-card',
              )}
              style={{ backgroundColor: color.value }}
            >
              {selected ? <IconCheck className="size-3 text-white" stroke={2.5} /> : null}
            </button>
          );
        })}
      </div>
    </CardRow>
  );
}

/**
 * Moves an account one place up or down among `entries` (its workspace's accounts), rewriting
 * every sort order so ties cannot persist.
 */
export function moveAccount(entries: readonly MailboxEntry[], index: number, delta: -1 | 1) {
  const order = entries.map((e) => e.mailbox.id);
  const target = index + delta;
  if (target < 0 || target >= order.length) return;
  [order[index], order[target]] = [order[target]!, order[index]!];
  order.forEach((id, sortOrder) => {
    const entry = entries.find((e) => e.mailbox.id === id);
    if (entry && entry.sortOrder !== sortOrder) savePreference(id, { sortOrder });
  });
}

/** An account's name, color, unified views and automatic replies, in a dialog. */
export function AccountDetailsDialog({
  entry,
  onOpenChange,
}: {
  entry: MailboxEntry | undefined;
  onOpenChange: (open: boolean) => void;
}) {
  const unifiedId = useId();
  return (
    <Dialog open={entry !== undefined} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-11/12 overflow-y-auto sm:max-w-lg"
        data-testid="account-details-dialog"
      >
        {entry ? (
          <>
            <DialogHeader>
              <DialogTitle className="flex min-w-0 items-center gap-2">
                <MailboxDot color={entry.color} />
                <span className="truncate">{entry.name}</span>
              </DialogTitle>
              <DialogDescription>{entry.mailbox.address}</DialogDescription>
            </DialogHeader>
            <div data-testid="mailbox-settings" data-mailbox={entry.mailbox.id}>
              <Card>
                <NameField entry={entry} />
                <ColorField entry={entry} />
                <CardRow
                  label="Show in unified views"
                  description="Inbox, Unread and Starred across accounts."
                  htmlFor={unifiedId}
                >
                  <Switch
                    id={unifiedId}
                    aria-label={`Show ${entry.name} in unified views`}
                    checked={entry.includeInUnified}
                    onCheckedChange={(checked) =>
                      savePreference(entry.mailbox.id, { includeInUnified: checked })
                    }
                  />
                </CardRow>
              </Card>
            </div>
            <Region name="settings.account.details" mailbox={entry.mailbox} label={entry.name} />
            <AccountAutoReplies entry={entry} />
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
