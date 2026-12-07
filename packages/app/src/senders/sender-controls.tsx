// SPDX-License-Identifier: AGPL-3.0-only

// Sender controls in the reader: Screener decisions (allow, block) for a thread waiting in the
// Screener, Unsubscribe (one-click on the server, or the list's page in the browser after a
// confirmation naming its host), "always load images" per sender, and "Add to contacts" / "Edit
// contact" in the mailbox's account (sender-contact.tsx). Unsubscribing happens only
// on the user's click or key press.
import {
  MAIL_COMMANDS,
  UnsubscribeResult,
  type Mailbox,
  type Message,
  type SenderMatch,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  InlineNotice,
  toast,
} from '@cophrase/ui';
import { IconFilter, IconMailOff } from '@tabler/icons-react';
import { eq, useLiveQuery } from '@tanstack/react-db';
import type { ApiClient } from '@cophrase/client';
import { useState } from 'react';
import { serverConnection } from '../api.ts';
import { useShortcutAction } from '../keyboard/engine.ts';
import { displayName } from '../mail/format.ts';
import { apiForMessage, apiForThread, mailStore } from '../mail/store.ts';
import { refusalMessage } from '../errors.ts';
import { SenderContact } from './sender-contact.tsx';

type Preference = { screener?: 'allow' | 'block' | null; remoteImages?: 'allow' | 'block' | null };

/**
 * Saves how mail from a sender is treated. `api` is the workspace the mail is in (sender
 * preferences are per workspace); the shared client with one workspace.
 */
export async function setSenderPreference(
  match: SenderMatch,
  patch: Preference,
  api: ApiClient = serverConnection().api,
): Promise<boolean> {
  const response = await api.commands.send({
    type: MAIL_COMMANDS.setSenderPreference,
    payload: { match, ...patch },
  });
  if (response.status !== 'applied') {
    toast.error('Couldn’t save the sender setting', {
      description: refusalMessage(response.error),
    });
    return false;
  }
  return true;
}

// "Load images" for every message of the open thread (`thread.load_images`).
const imageListeners = new Set<() => void>();
export function onLoadImagesRequested(listener: () => void): () => void {
  imageListeners.add(listener);
  return () => imageListeners.delete(listener);
}

function firstInbound(
  messages: readonly Message[],
  mine: ReadonlySet<string>,
): Message | undefined {
  return messages.find((m) => m.from && !mine.has(m.from.email.toLowerCase()));
}

export function SenderControls({
  threadId,
  messages,
  myAddresses,
  mailbox,
}: {
  threadId: Id<'thr'>;
  messages: readonly Message[];
  myAddresses: ReadonlySet<string>;
  /** The thread's mailbox: "Add to contacts" saves in its account. */
  mailbox?: Mailbox;
}) {
  const store = mailStore();
  // Rendered with `key={threadId}`, so the query is per thread.
  const { data: states } = useLiveQuery({
    query: (q) =>
      q.from({ state: store.threadStates }).where(({ state }) => eq(state.threadId, threadId)),
  });
  const screen = states[0]?.screen ?? null;
  const head = firstInbound(messages, myAddresses);
  const listMessage = [...messages].reverse().find((m) => m.unsubscribe);
  const [confirm, setConfirm] = useState<{ url: string; host: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const decide = async (screener: 'allow' | 'block') => {
    const email = head?.from?.email.toLowerCase();
    if (!email) return;
    if (
      await setSenderPreference(
        { type: 'address', value: email },
        { screener },
        apiForThread(threadId),
      )
    ) {
      toast.success(
        screener === 'allow'
          ? `${displayName(head!.from)} can reach your Inbox`
          : `Blocked ${displayName(head!.from)}`,
      );
    }
  };

  const unsubscribe = async () => {
    if (!listMessage || busy) return;
    setBusy(true);
    try {
      const response = await apiForMessage(listMessage.id).commands.send({
        type: MAIL_COMMANDS.unsubscribe,
        payload: { messageId: listMessage.id },
      });
      if (response.status !== 'applied') {
        toast.error('Couldn’t unsubscribe', { description: refusalMessage(response.error) });
        return;
      }
      const result = UnsubscribeResult.parse(response.result);
      if (result.method === 'one_click') {
        if (result.status === 'failed') {
          toast.error(`${result.host} didn’t accept the unsubscribe request`, {
            description: 'You can block the sender instead.',
          });
        } else toast.success(`Unsubscribed from ${result.host}`);
      } else if (result.method === 'browser') {
        setConfirm({ url: result.url, host: result.host });
      } else if (result.reason === 'mailto_only') {
        toast.message('This list unsubscribes by email, which CoPhrase can’t send yet', {
          description: 'Block the sender to keep its mail out of your Inbox.',
        });
      } else toast.message('This message has no unsubscribe link');
    } finally {
      setBusy(false);
    }
  };

  useShortcutAction('thread.unsubscribe', () => void unsubscribe(), {
    when: listMessage !== undefined,
  });
  useShortcutAction('thread.load_images', () => imageListeners.forEach((listener) => listener()));

  return (
    <div className="flex flex-col gap-2 pb-2 empty:hidden">
      {screen === 'pending' && head ? (
        <InlineNotice
          data-testid="screener-notice"
          icon={<IconFilter stroke={1.75} />}
          action={
            <div className="flex gap-1.5">
              <Button size="sm" variant="outline" onClick={() => void decide('allow')}>
                Allow
              </Button>
              <Button size="sm" variant="ghost" onClick={() => void decide('block')}>
                Block
              </Button>
            </div>
          }
        >
          First mail from {displayName(head.from)} ({head.from!.email}). Let them into your Inbox?
        </InlineNotice>
      ) : null}
      {listMessage || head?.from ? (
        <div className="flex justify-end gap-1 empty:hidden">
          <SenderContact mailbox={mailbox} sender={head?.from} />
          {listMessage ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              data-testid="unsubscribe"
              onClick={() => void unsubscribe()}
            >
              <IconMailOff stroke={1.75} />
              {busy ? 'Unsubscribing…' : 'Unsubscribe'}
            </Button>
          ) : null}
        </div>
      ) : null}
      <AlertDialog open={confirm !== null} onOpenChange={(open) => !open && setConfirm(null)}>
        <AlertDialogContent data-testid="unsubscribe-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Unsubscribe on {confirm?.host}?</AlertDialogTitle>
            <AlertDialogDescription>
              This list unsubscribes on its own page, which opens in your browser.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button
              onClick={() => {
                if (confirm) window.open(confirm.url, '_blank', 'noopener,noreferrer');
                setConfirm(null);
              }}
            >
              Open {confirm?.host}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
