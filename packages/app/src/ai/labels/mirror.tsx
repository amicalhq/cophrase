// SPDX-License-Identifier: AGPL-3.0-only

// The label editor's "Show in Gmail" section: mirrors an app label to the owner's Gmail mailboxes
// as "AI › <name>" and shows how each mailbox's mirror is doing. Offered only for the user's own
// app labels and only when a Gmail mailbox is linked. The switch acts at once (it is a command
// of its own, not part of Save).
import { MAIL_COMMANDS, type Label } from '@cophrase/contracts';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Switch,
  toast,
} from '@cophrase/ui';
import { useId, useState } from 'react';
import { useMailboxes } from '../../mail/hooks.ts';
import { describeAiError, runAiCommand } from '../settings/api.ts';
import { PropertyRow } from '../parts.tsx';
import { canMirror, gmailLabelName, mirrorLine } from './mirror-logic.ts';

export function LabelMirrorSection({ label }: { label: Label }) {
  const id = useId();
  const { entries } = useMailboxes();
  const gmail = entries.filter((entry) => entry.mailbox.provider === 'gmail');
  const [busy, setBusy] = useState(false);
  const [confirmingOff, setConfirmingOff] = useState(false);
  if (!canMirror(label, gmail.length > 0)) return null;

  const change = async (syncToProvider: boolean) => {
    setBusy(true);
    try {
      await runAiCommand(MAIL_COMMANDS.updateLabel, { id: label.id, syncToProvider });
    } catch (error) {
      toast.error(syncToProvider ? 'Couldn’t turn on the Gmail label' : 'Couldn’t turn it off', {
        description: describeAiError(error),
      });
    } finally {
      setBusy(false);
    }
  };

  const names = new Map(gmail.map((entry) => [entry.mailbox.id, entry.name]));
  return (
    <PropertyRow label="Gmail" htmlFor={`${id}-mirror`} align="start" data-testid="label-mirror">
      <div className="flex items-center gap-2 pt-1 text-ui text-fg-secondary">
        <Switch
          id={`${id}-mirror`}
          data-testid="label-mirror-switch"
          checked={label.syncToProvider}
          disabled={busy}
          onCheckedChange={(checked) => (checked ? void change(true) : setConfirmingOff(true))}
        />
        Also show in Gmail
      </div>
      <p className="text-xs text-fg-tertiary" data-testid="label-mirror-explain">
        Shows as “{gmailLabelName(label.name)}” in each of your Gmail mailboxes. A rename there is
        renamed back; turning this off deletes nothing in Gmail.
      </p>
      <AlertDialog open={confirmingOff} onOpenChange={setConfirmingOff}>
        <AlertDialogContent data-testid="label-mirror-off-confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>Stop showing “{label.name}” in Gmail?</AlertDialogTitle>
            <AlertDialogDescription>
              CoPhrase takes “{gmailLabelName(label.name)}” off the messages in Gmail. Nothing is
              deleted: the empty label stays in Gmail until you delete it there.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <Button
              data-testid="label-mirror-off-accept"
              onClick={() => {
                setConfirmingOff(false);
                void change(false);
              }}
            >
              Turn off
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {label.syncToProvider ? (
        label.mirrors.length === 0 ? (
          <p className="text-ui text-fg-tertiary" data-testid="label-mirror-none">
            No Gmail mailbox of yours can carry this label.
          </p>
        ) : (
          <ul className="flex flex-col gap-0.5" data-testid="label-mirror-list">
            {label.mirrors.map((mirror) => {
              const line = mirrorLine(mirror, label.name);
              return (
                <li
                  key={mirror.mailboxId}
                  data-testid="label-mirror-status"
                  data-status={mirror.status}
                  data-code={mirror.errorCode ?? ''}
                  className={
                    line.tone === 'error'
                      ? 'flex gap-1.5 text-ui text-destructive'
                      : 'flex gap-1.5 text-ui text-fg-secondary'
                  }
                >
                  <span className="shrink-0 font-medium text-fg">
                    {names.get(mirror.mailboxId) ?? 'Mailbox'}
                  </span>
                  <span className="min-w-0">{line.text}</span>
                </li>
              );
            })}
          </ul>
        )
      ) : null}
    </PropertyRow>
  );
}
