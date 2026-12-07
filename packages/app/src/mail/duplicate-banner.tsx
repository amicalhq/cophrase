// SPDX-License-Identifier: AGPL-3.0-only

// An account you linked in more than one workspace (before links were limited to one per person)
// showed its mail twice. Merged views now show one copy (`findDuplicates`); this banner asks you
// to keep one, and the resolve dialog unlinks the others with the ordinary unlink. Nothing is
// ever unlinked without that choice.
import {
  findDuplicates,
  ownDuplicateGroups,
  type DuplicateGroup,
  type MailboxDuplicates,
} from '@cophrase/client';
import { MAIL_COMMANDS, type Mailbox } from '@cophrase/contracts';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  InlineNotice,
  toast,
} from '@cophrase/ui';
import { IconCopy } from '@tabler/icons-react';
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import { useSession } from '../data.ts';
import { refusalError, userMessage } from '../errors.ts';
import { useMailboxNotes } from '../extension/use.tsx';
import { apiFor, useWorkspaceSummaries } from '../workspace/set.ts';
import { delegatedMailboxes, onDuplicateInputsChange } from './duplicates.ts';
import { useLabels, useMailboxes } from './hooks.ts';
import { existingMailStore } from './store.ts';

/** The delegated mailboxes the installed extensions know of, kept current. */
function useDelegatedMailboxes(): ReadonlySet<string> {
  // A sorted list of ids as the snapshot: a string compares by value between reads.
  const key = useSyncExternalStore(onDuplicateInputsChange, () =>
    [...delegatedMailboxes()].sort().join(' '),
  );
  return useMemo(() => new Set(key === '' ? [] : key.split(' ')), [key]);
}

/** The page's mailboxes, one winner per account (for the sidebar and the banner). */
export function useMailboxDuplicates(): MailboxDuplicates<Mailbox> & {
  delegated: ReadonlySet<string>;
  userId: string | undefined;
} {
  const { entries } = useMailboxes();
  const userId = useSession().data?.user.id;
  const delegated = useDelegatedMailboxes();
  return useMemo(
    () => ({
      ...findDuplicates(
        entries.map((entry) => entry.mailbox),
        { userId, delegated },
      ),
      delegated,
      userId,
    }),
    [entries, userId, delegated],
  );
}

/** A workspace's name by id (the caller's own workspaces). */
export function useWorkspaceName(): (organizationId: string) => string {
  const summaries = useWorkspaceSummaries();
  return useCallback(
    (organizationId: string) =>
      summaries.find((summary) => summary.organization.id === organizationId)?.organization.name ??
      'another workspace',
    [summaries],
  );
}

const DISMISS_KEY = 'cophrase.duplicate-banner.dismissed';

function dismissedKeys(): Set<string> {
  try {
    return new Set(JSON.parse(sessionStorage.getItem(DISMISS_KEY) ?? '[]') as string[]);
  } catch {
    return new Set();
  }
}

function rememberDismissed(keys: ReadonlySet<string>) {
  try {
    sessionStorage.setItem(DISMISS_KEY, JSON.stringify([...keys]));
  } catch {
    // Storage unavailable: "Not now" lasts until the page reloads.
  }
}

/** Mounted once in the shell: one banner per account you linked in two or more workspaces. */
export function DuplicateMailboxBanner() {
  const duplicates = useMailboxDuplicates();
  const groups = ownDuplicateGroups(duplicates, duplicates.userId);
  const [dismissed, setDismissed] = useState(dismissedKeys);
  const [resolving, setResolving] = useState<string | null>(null);
  const shown = groups.filter((group) => !dismissed.has(group.key));
  const open = groups.find((group) => group.key === resolving);
  if (shown.length === 0 && !open) return null;
  const dismiss = (key: string) => {
    const next = new Set(dismissed).add(key);
    setDismissed(next);
    rememberDismissed(next);
  };
  return (
    <div className="flex flex-col gap-1 px-gutter pt-2">
      {shown.map((group) => (
        <InlineNotice
          key={group.key}
          role="status"
          data-testid="duplicate-mailbox-banner"
          icon={<IconCopy aria-hidden />}
          action={
            <Button
              size="sm"
              variant="outline"
              onClick={() => setResolving(group.key)}
              data-testid="duplicate-mailbox-choose"
            >
              Choose
            </Button>
          }
        >
          {group.winner.address} is connected in two workspaces, so its mail was showing twice.
          Choose where to keep it.
        </InlineNotice>
      ))}
      {open ? (
        <ResolveDialog
          group={open}
          onClose={() => setResolving(null)}
          onNotNow={() => {
            dismiss(open.key);
            setResolving(null);
          }}
        />
      ) : null}
    </div>
  );
}

function ResolveDialog({
  group,
  onClose,
  onNotNow,
}: {
  group: DuplicateGroup<Mailbox>;
  onClose: () => void;
  onNotNow: () => void;
}) {
  const copies = [group.winner, ...group.losers];
  // The winner rule's pick, which the user can change.
  const [keep, setKeep] = useState<string>(group.winner.id);
  const [pending, setPending] = useState(false);
  const workspaceName = useWorkspaceName();
  const labels = useLabels();
  const noteOf = useMailboxNotes();
  const address = group.winner.address;
  const kept = copies.find((copy) => copy.id === keep) ?? group.winner;

  const describe = (copy: Mailbox): string => {
    const unread =
      labels.find((label) => label.mailboxId === copy.id && label.systemId === 'inbox')
        ?.unreadCount ?? 0;
    const parts = [`${unread.toLocaleString()} unread`];
    // An extension's line about the copy, else how many of its threads are snoozed.
    const note = noteOf(copy);
    if (note) {
      parts.push(note);
    } else {
      const snoozed = [...(existingMailStore()?.threadStates.state.values() ?? [])].filter(
        (state) => state.mailboxId === copy.id && state.snoozedUntil !== null,
      ).length;
      parts.push(`${snoozed.toLocaleString()} snoozed`);
    }
    return `${workspaceName(copy.organizationId)}: ${parts.join(', ')}`;
  };

  const resolve = async () => {
    setPending(true);
    try {
      for (const copy of copies) {
        if (copy.id === keep) continue;
        // The ordinary unlink, in the copy's own workspace. The kept copy holds a grant of the
        // same account, so the shared Google grant is not revoked.
        const response = await apiFor(copy.organizationId).commands.send({
          type: MAIL_COMMANDS.remove,
          payload: { mailboxId: copy.id },
        });
        if (response.status === 'rejected') throw refusalError(response.error);
      }
      toast.success(`${address} is kept in ${workspaceName(kept.organizationId)}`);
      onClose();
    } catch (cause) {
      toast.error('Couldn’t remove the other copy', { description: userMessage(cause) });
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => (next ? null : onClose())}>
      <DialogContent data-testid="duplicate-mailbox-dialog">
        <DialogHeader>
          <DialogTitle>Keep {address} in one workspace</DialogTitle>
          <DialogDescription>
            The other copy is removed: its snoozes, labels and AI notes go with it. Mail stays in{' '}
            {group.winner.provider === 'gmail' ? 'Gmail' : 'your mail provider'}.
          </DialogDescription>
        </DialogHeader>
        <fieldset className="grid gap-2" data-testid="duplicate-mailbox-options">
          <legend className="sr-only">Where to keep {address}</legend>
          {copies.map((copy) => (
            <label
              key={copy.id}
              className="flex cursor-pointer items-center gap-2 rounded-md border border-border px-3 py-2 text-ui text-fg has-checked:border-brand has-checked:bg-selected"
            >
              <input
                type="radio"
                name="duplicate-keep"
                value={copy.id}
                checked={keep === copy.id}
                onChange={() => setKeep(copy.id)}
                className="size-3.5 accent-brand"
              />
              {describe(copy)}
            </label>
          ))}
        </fieldset>
        <DialogFooter>
          <Button variant="ghost" onClick={onNotNow} data-testid="duplicate-mailbox-not-now">
            Not now
          </Button>
          <Button
            disabled={pending}
            onClick={() => void resolve()}
            data-testid="duplicate-mailbox-keep"
          >
            {pending ? 'Removing…' : `Keep in ${workspaceName(kept.organizationId)}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
