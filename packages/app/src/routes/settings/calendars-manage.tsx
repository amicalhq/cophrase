// SPDX-License-Identifier: AGPL-3.0-only

// Calendar management in Settings → Calendars: "New calendar" per account, rename, and delete,
// made at Google or Outlook (`calendar.calendar.create`, `.rename`, `.delete`). The list updates
// from the next calendar sync, which the commands schedule at once. Only for the account's owner;
// a grant without the full calendar scope offers the reconnect path; CalDAV accounts have none.
// Delete is offered only for a calendar the user owns that is not the primary one.
import { CALENDAR_COMMANDS, CALENDAR_NAME_MAX, type Mailbox } from '@cophrase/contracts';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenuItem,
  Input,
  Label,
  toast,
} from '@cophrase/ui';
import { IconPlus } from '@tabler/icons-react';
import { useId, useState } from 'react';
import type { CalendarEntry } from '../../calendar/hooks.ts';
import { useSession } from '../../data.ts';
import { reasonOf, refusalError, userMessage } from '../../errors.ts';
import { allowChanges } from '../../mail/allow-changes.ts';
import { apiFor } from '../../workspace/set.ts';

async function send(mailbox: Mailbox, type: string, payload: object): Promise<void> {
  const response = await apiFor(mailbox.organizationId).commands.send({ type, payload });
  if (response.status === 'rejected') throw refusalError(response.error);
}

function needsReconnect(error: unknown): boolean {
  const reason = reasonOf(error);
  return reason === 'no_write_access' || reason === 'reconnect_required';
}

/** Whether this account's calendars can be managed here, and whether the grant allows it. */
export function useManage(mailbox: Mailbox | undefined): 'none' | 'reconnect' | 'yes' {
  const selfId = useSession().data?.user.id;
  if (!mailbox || mailbox.provider === 'imap' || mailbox.status === 'removing') return 'none';
  if (mailbox.ownerUserId !== undefined && mailbox.ownerUserId !== selfId) return 'none';
  return mailbox.capabilities.calendarManage === true ? 'yes' : 'reconnect';
}

/** A calendar the user may delete: one they own, not the account's primary calendar. */
export function deletable(entry: CalendarEntry): boolean {
  return entry.calendar.accessRole === 'owner' && !entry.calendar.isPrimary;
}

function ReconnectDialog({
  mailbox,
  open,
  onOpenChange,
}: {
  mailbox: Mailbox;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent data-testid="calendar-reconnect-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>Allow managing calendars?</AlertDialogTitle>
          <AlertDialogDescription>
            Reconnect {mailbox.address} and allow CoPhrase full access to its calendars.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <Button
            onClick={() => {
              onOpenChange(false);
              void allowChanges(mailbox).catch(() =>
                toast.error('Couldn’t start sign-in. Try again.'),
              );
            }}
          >
            Reconnect
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** A name dialog for "New calendar" and "Rename". */
function NameDialog({
  title,
  description,
  initial,
  submitLabel,
  onSubmit,
  onClose,
}: {
  title: string;
  description: string;
  initial: string;
  submitLabel: string;
  onSubmit: (name: string) => Promise<void>;
  onClose: () => void;
}) {
  const id = useId();
  const [name, setName] = useState(initial);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmed = name.trim();
  const submit = async (event: { preventDefault(): void }) => {
    event.preventDefault();
    if (!trimmed) return;
    setPending(true);
    setError(null);
    try {
      await onSubmit(trimmed);
    } catch (caught) {
      setError(userMessage(caught));
    } finally {
      setPending(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-sm" data-testid="calendar-name-dialog">
        <form className="grid gap-4" onSubmit={(event) => void submit(event)}>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-name`} className="text-xs text-fg-secondary">
              Name
            </Label>
            <Input
              id={`${id}-name`}
              data-testid="calendar-name"
              autoFocus
              required
              maxLength={CALENDAR_NAME_MAX}
              value={name}
              onChange={(event) => setName(event.currentTarget.value)}
            />
          </div>
          {error ? (
            <p role="alert" className="text-ui text-destructive">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={pending || !trimmed || trimmed === initial.trim()}
              data-testid="calendar-name-save"
            >
              {pending ? 'Saving…' : submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const providerName = (mailbox: Mailbox) => (mailbox.provider === 'gmail' ? 'Google' : 'Outlook');

/** "New calendar" beside an account's heading. */
export function NewCalendarButton({ mailbox }: { mailbox: Mailbox | undefined }) {
  const manage = useManage(mailbox);
  const [open, setOpen] = useState(false);
  const [reconnect, setReconnect] = useState(false);
  if (manage === 'none' || !mailbox) return null;
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        data-testid="new-calendar"
        onClick={() => (manage === 'yes' ? setOpen(true) : setReconnect(true))}
      >
        <IconPlus stroke={1.75} />
        New calendar
      </Button>
      {open ? (
        <NameDialog
          title="New calendar"
          description={`Made in ${providerName(mailbox)} for ${mailbox.address}.`}
          initial=""
          submitLabel="Create"
          onClose={() => setOpen(false)}
          onSubmit={async (name) => {
            try {
              await send(mailbox, CALENDAR_COMMANDS.createCalendar, {
                mailboxId: mailbox.id,
                name,
              });
            } catch (error) {
              if (!needsReconnect(error)) throw error;
              setOpen(false);
              setReconnect(true);
              return;
            }
            setOpen(false);
            toast.success(`Created ${name}`, {
              description: 'It appears in the list in a moment.',
            });
          }}
        />
      ) : null}
      <ReconnectDialog mailbox={mailbox} open={reconnect} onOpenChange={setReconnect} />
    </>
  );
}

/** "Rename…" and "Delete…" in a calendar row's menu, with their dialogs. */
export function useCalendarActions(entry: CalendarEntry) {
  const { mailbox, calendar } = entry;
  const manage = useManage(mailbox);
  const [dialog, setDialog] = useState<'rename' | 'delete' | 'reconnect' | null>(null);
  const [pending, setPending] = useState(false);
  const owned = calendar.accessRole === 'owner';
  const show = manage !== 'none' && owned;
  const choose = (next: 'rename' | 'delete') => setDialog(manage === 'yes' ? next : 'reconnect');

  const remove = async () => {
    if (!mailbox) return;
    setPending(true);
    try {
      await send(mailbox, CALENDAR_COMMANDS.deleteCalendar, { calendarId: calendar.id });
      setDialog(null);
      toast.success(`Deleted ${calendar.name}`);
    } catch (error) {
      if (needsReconnect(error)) setDialog('reconnect');
      else toast.error('Couldn’t delete the calendar', { description: userMessage(error) });
    } finally {
      setPending(false);
    }
  };

  const items = show ? (
    <>
      <DropdownMenuItem data-testid="calendar-rename" onClick={() => choose('rename')}>
        Rename…
      </DropdownMenuItem>
      {deletable(entry) ? (
        <DropdownMenuItem
          data-testid="calendar-delete"
          variant="destructive"
          onClick={() => choose('delete')}
        >
          Delete…
        </DropdownMenuItem>
      ) : null}
    </>
  ) : null;

  const dialogs =
    show && mailbox ? (
      <>
        {dialog === 'rename' ? (
          <NameDialog
            title="Rename calendar"
            description={`Renamed in ${providerName(mailbox)} too.`}
            initial={calendar.name}
            submitLabel="Rename"
            onClose={() => setDialog(null)}
            onSubmit={async (name) => {
              try {
                await send(mailbox, CALENDAR_COMMANDS.renameCalendar, {
                  calendarId: calendar.id,
                  name,
                });
              } catch (error) {
                if (!needsReconnect(error)) throw error;
                setDialog('reconnect');
                return;
              }
              setDialog(null);
              toast.success(`Renamed to ${name}`);
            }}
          />
        ) : null}
        <AlertDialog open={dialog === 'delete'} onOpenChange={(open) => !open && setDialog(null)}>
          <AlertDialogContent data-testid="calendar-delete-dialog">
            <AlertDialogHeader>
              <AlertDialogTitle>Delete {calendar.name}?</AlertDialogTitle>
              <AlertDialogDescription>
                The calendar and all its events are deleted in {providerName(mailbox)}, for everyone
                it’s shared with. This can’t be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <Button
                variant="destructive"
                disabled={pending}
                data-testid="calendar-delete-confirm"
                onClick={() => void remove()}
              >
                {pending ? 'Deleting…' : 'Delete calendar'}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
        <ReconnectDialog
          mailbox={mailbox}
          open={dialog === 'reconnect'}
          onOpenChange={(open) => !open && setDialog(null)}
        />
      </>
    ) : null;

  return { items, dialogs };
}
