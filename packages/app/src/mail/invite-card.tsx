// SPDX-License-Identifier: AGPL-3.0-only

// The invitation card in the reader. What it shows and offers comes from the server's card
// (`GET /v1/calendar/invites/:id`): the provider's event over the mail's content, RSVP only when
// the server names a route, Remove and "Add to calendar" only when the server offers them. Only a
// verified invite has a card (`inviteCardShown`): an unverified one shows nothing, and the message
// itself (the organizer's own buttons, its `.ics` attachment) offers the invitation. Every change
// is a command sent on a click, with an undo toast where the server allows undo.
import {
  CalendarCommandError,
  calendarLink,
  floatingOf,
  inviteCardModel,
  inviteCardShown,
  inviteCommands,
  refusalText,
  type InviteCardModel,
} from '@cophrase/client';
import {
  INVITE_REFUSALS,
  type AddInviteToCalendarResult,
  type CalendarInvite,
  type CommandResponse,
  type InviteRefusal,
  type RespondToInviteResult,
  type RsvpResponse,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import {
  Button,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Skeleton,
  toast,
} from '@cophrase/ui';
import {
  IconCalendarEvent,
  IconCalendarPlus,
  IconCheck,
  IconChevronDown,
  IconTrash,
} from '@tabler/icons-react';
import { Link } from '@tanstack/react-router';
import type { ApiClient } from '@cophrase/client';
import { useEffect, useState } from 'react';
import { apiFor } from '../workspace/set.ts';
import { existingMailStore } from './store.ts';
import { besideMail, useInviteDetail } from '../calendar/beside-mail.ts';
import { whenText } from '../calendar/format.ts';
import { displayZone, useCalendarEntries, useCalendarSettings } from '../calendar/hooks.ts';
import { calendarStore } from '../calendar/store.ts';

const ANSWERS: { response: RsvpResponse; label: string; done: string }[] = [
  { response: 'accepted', label: 'Yes', done: 'Accepted' },
  { response: 'tentative', label: 'Maybe', done: 'Answered maybe' },
  { response: 'declined', label: 'No', done: 'Declined' },
];

class InviteCommandError extends Error {
  readonly reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.reason = reason;
  }
}

/** The client acting in the workspace of the mailbox an invitation came to. */
function inviteApi(mailboxId: string): ApiClient {
  return apiFor(existingMailStore()?.workspaces?.ofMailbox(mailboxId));
}

async function send(
  api: ApiClient,
  command: { type: string; payload: unknown },
  id: Id<'cmd'> = newId('cmd'),
) {
  const response: CommandResponse = await api.commands.send({ id, ...command });
  if (response.status !== 'applied') {
    const error = response.status === 'rejected' ? response.error : undefined;
    const reason = error?.details?.reason;
    throw new InviteCommandError(
      typeof reason === 'string' ? reason : (error?.code ?? 'failed'),
      error?.message ?? 'The change was refused',
    );
  }
  return { id, result: response.result };
}

function failureText(error: unknown): string {
  if (error instanceof InviteCommandError || error instanceof CalendarCommandError) {
    const reason = error instanceof InviteCommandError ? error.reason : error.code;
    if ((INVITE_REFUSALS as readonly string[]).includes(reason))
      return refusalText(reason as InviteRefusal);
  }
  if ((error as { code?: string } | null)?.code === 'network')
    return 'You’re offline. Try again when you’re back.';
  return 'Couldn’t change the invitation. Try again.';
}

async function undo(api: ApiClient, commandId: Id<'cmd'>) {
  try {
    const { result } = await send(api, {
      type: 'calendar.command.undo',
      payload: { commandIds: [commandId] },
    });
    const undone = (result as { undone?: number } | undefined)?.undone ?? 0;
    if (undone === 0) toast.error('That can’t be undone any more.', { id: 'invite-undo' });
    else toast('Undone', { id: 'invite-undo' });
  } catch (error) {
    toast.error(failureText(error), { id: 'invite-undo' });
  }
}

export function InviteCard({ invite }: { invite: CalendarInvite }) {
  const store = calendarStore();
  // The linked event's feed changes (an RSVP landing, a cancellation at the provider) refresh it.
  const [eventRevision, setEventRevision] = useState<number | undefined>(undefined);
  const detail = useInviteDetail(invite, eventRevision);
  const linkedId = detail.data?.event?.id ?? invite.eventId;
  useEffect(() => {
    if (!linkedId) return;
    const sub = store.events.subscribeChanges((changes) => {
      for (const change of changes) {
        if (change.key !== linkedId) continue;
        setEventRevision(change.type === 'delete' ? -1 : change.value.revision);
      }
    });
    return () => sub.unsubscribe();
  }, [store, linkedId]);

  if (detail.isError && !detail.data) {
    return (
      <section
        data-testid="invite-card"
        data-state="error"
        className="rounded-lg border border-border p-3 text-sm text-fg-tertiary"
      >
        Couldn’t load this invitation.{' '}
        <Button size="xs" variant="ghost" onClick={() => void detail.refetch()}>
          Retry
        </Button>
      </section>
    );
  }
  // Re-checked by the server just now: an invite that no longer verifies shows nothing.
  if (detail.data && !inviteCardShown(detail.data.invite)) return null;
  if (!detail.data) {
    return (
      <div aria-hidden className="flex flex-col gap-2 rounded-lg border border-border p-3">
        <Skeleton className="h-3 w-1/4" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    );
  }
  return (
    <InviteCardBody
      key={detail.data.invite.id}
      model={inviteCardModel(detail.data)}
      inviteId={invite.id}
      api={inviteApi(invite.mailboxId)}
      state={detail.data.state}
      onChanged={() => void detail.refetch()}
    />
  );
}

function InviteCardBody({
  model,
  inviteId,
  api,
  state,
  onChanged,
}: {
  model: InviteCardModel;
  inviteId: Id<'civ'>;
  api: ApiClient;
  state: string;
  onChanged: () => void;
}) {
  const settings = useCalendarSettings();
  const zone = displayZone(settings);
  const { entries } = useCalendarEntries();
  // An answer shows at once. The server keeps it (the linked event's response, or for one sent
  // by mail the invite's `repliedResponse`), so the card read again shows it too; one through the
  // event then follows the event (a revert or an undo changes its response, which replaces it).
  const [answered, setAnswered] = useState<{ response: RsvpResponse; route: 'event' | 'imip' }>();
  const [busy, setBusy] = useState(false);
  const eventResponse = model.rsvp?.response ?? null;
  useEffect(() => {
    setAnswered((current) => (current?.route === 'event' ? undefined : current));
  }, [eventResponse]);
  const current = answered?.response ?? eventResponse;
  const writable = entries.filter((e) => e.writable);

  const respond = async (answer: (typeof ANSWERS)[number]) => {
    setBusy(true);
    try {
      const { id, result } = await send(api, inviteCommands.respond(inviteId, answer.response));
      const outcome = result as RespondToInviteResult;
      setAnswered({ response: answer.response, route: outcome.route });
      if (outcome.route === 'imip') {
        toast(answer.done, {
          id: 'invite-command',
          description: 'Your reply is on its way to the organizer (it shows in Sent).',
        });
      } else {
        toast(answer.done, {
          id: 'invite-command',
          ...(outcome.event?.dueInSeconds && outcome.event.dueInSeconds > 2
            ? { description: `The organizer is told in ${outcome.event.dueInSeconds} s` }
            : {}),
          ...(outcome.event?.undoable === false
            ? {}
            : {
                action: {
                  label: 'Undo',
                  onClick: () =>
                    void undo(api, id).then(() => {
                      setAnswered(undefined);
                      onChanged();
                    }),
                },
              }),
        });
      }
      onChanged();
    } catch (error) {
      toast.error(failureText(error), { id: 'invite-command' });
    } finally {
      setBusy(false);
    }
  };

  const add = async (calendarId: Id<'cal'>, name: string) => {
    setBusy(true);
    try {
      const { result } = await send(api, inviteCommands.add(inviteId, calendarId));
      const added = result as AddInviteToCalendarResult;
      toast(added.created ? `Added to ${name}` : `Already on ${name}`, { id: 'invite-command' });
      onChanged();
    } catch (error) {
      toast.error(failureText(error), { id: 'invite-command' });
    } finally {
      setBusy(false);
    }
  };

  const addToDefault = async () => {
    const chosen =
      (await besideMail()
        .api.defaultCalendar()
        .catch(() => null)) ?? writable[0]?.calendar.id;
    const entry = writable.find((e) => e.calendar.id === chosen) ?? writable[0];
    if (entry) await add(entry.calendar.id, entry.calendar.name);
  };

  const remove = async () => {
    if (!model.eventId) return;
    setBusy(true);
    try {
      const { id, result } = await send(api, inviteCommands.remove(model.eventId));
      toast('Removed from your calendar', {
        id: 'invite-command',
        ...((result as { undoable?: boolean } | undefined)?.undoable === false
          ? {}
          : { action: { label: 'Undo', onClick: () => void undo(api, id).then(onChanged) } }),
      });
      onChanged();
    } catch (error) {
      toast.error(failureText(error), { id: 'invite-command' });
    } finally {
      setBusy(false);
    }
  };

  const allDay = model.start !== null && 'date' in model.start;
  const when =
    model.start && model.end
      ? whenText(floatingOf(model.start, zone), floatingOf(model.end, zone), allDay)
      : null;

  return (
    <section
      data-testid="invite-card"
      data-state={state}
      aria-label={`${model.heading}: ${model.title}`}
      className="flex flex-col gap-3 rounded-lg border border-border p-3"
    >
      <div className="flex items-start gap-3">
        <span
          aria-hidden
          className="flex size-9 shrink-0 items-center justify-center rounded-md bg-hover text-fg-secondary"
        >
          <IconCalendarEvent className="size-5" stroke={1.75} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-medium text-fg-tertiary" data-testid="invite-heading">
            {model.heading}
          </p>
          <p
            className={cn(
              'truncate text-sm font-medium text-fg',
              model.cancelled && 'line-through',
            )}
            data-testid="invite-title"
          >
            {model.title}
          </p>
          {when ? <p className="text-sm text-fg-secondary">{when}</p> : null}
          {model.location || model.organizer ? (
            <p className="truncate text-xs text-fg-tertiary">
              {[model.location, model.organizer ? `Organizer: ${model.organizer}` : null]
                .filter(Boolean)
                .join(' · ')}
            </p>
          ) : null}
        </div>
      </div>
      {model.rsvp ? (
        <div className="flex flex-wrap items-center gap-2" data-testid="invite-rsvp">
          <span className="text-sm text-fg-secondary">Going?</span>
          {ANSWERS.map((answer) => {
            const pressed = current === answer.response;
            return (
              <Button
                key={answer.response}
                size="sm"
                variant={pressed ? 'default' : 'outline'}
                aria-pressed={pressed}
                disabled={busy}
                onClick={() => void respond(answer)}
              >
                {pressed ? <IconCheck stroke={2} /> : null}
                {answer.label}
              </Button>
            );
          })}
        </div>
      ) : model.rsvpNote ? (
        <p className="text-sm text-fg-tertiary" data-testid="invite-rsvp-note">
          {model.rsvpNote}
        </p>
      ) : null}
      {model.addToCalendar || model.remove || model.eventId ? (
        <div className="flex flex-wrap items-center gap-2">
          {model.addToCalendar && writable.length > 1 ? (
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button size="sm" variant="outline" disabled={busy} />}>
                <IconCalendarPlus stroke={1.75} />
                Add to calendar
                <IconChevronDown stroke={1.75} />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                {writable.map((entry) => (
                  <DropdownMenuItem
                    key={entry.calendar.id}
                    onClick={() => void add(entry.calendar.id, entry.calendar.name)}
                  >
                    {entry.calendar.name}
                    <span className="ms-2 text-xs text-fg-tertiary">{entry.group}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : model.addToCalendar && writable.length === 1 ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void addToDefault()}>
              <IconCalendarPlus stroke={1.75} />
              Add to calendar
            </Button>
          ) : null}
          {model.remove ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void remove()}>
              <IconTrash stroke={1.75} />
              Remove from calendar
            </Button>
          ) : null}
          {model.eventId && model.start && !model.cancelled ? (
            <Link
              to="/calendar"
              search={calendarLink({ instanceKey: model.eventId, start: model.start }, zone)}
              className="text-sm text-fg-secondary underline-offset-4 hover:text-fg hover:underline"
            >
              Open in calendar
            </Link>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
