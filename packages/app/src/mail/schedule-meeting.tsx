// SPDX-License-Identifier: AGPL-3.0-only

// "Schedule meeting" from a thread: the calendar's event editor, prefilled with the thread's
// subject and everyone on it but the user, on the default calendar. Saving creates the event
// like the calendar screen does (Google asks "Send invitations to guests?"; Outlook always
// emails and says so), with an undo toast.
import {
  CalendarCommandError,
  describeRule,
  meetingFromThread,
  recurrencePresets,
  validateRule,
  type MeetingSeed,
} from '@cophrase/client';
import type { Message, SendUpdates } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { ChoiceDialog, EventEditor, toast, type Choice, type EventDraft } from '@cophrase/ui';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useMemo, useState } from 'react';
import { suggestContactsAcross } from '../compose/contacts.ts';
import { besideMail, useCalendarAvailable } from '../calendar/beside-mail.ts';
import { useMailboxes } from './hooks.ts';
import { fieldsOf, newDraft, refusalMessage, seriesStartOf } from '../calendar/drafts.ts';
import {
  displayZone,
  useCalendarEntries,
  useCalendarSettings,
  useNow,
  type CalendarEntry,
} from '../calendar/hooks.ts';
import { calendarApi, calendarStore } from '../calendar/store.ts';
import { useShortcutAction } from '../keyboard/engine.ts';

const HALF_HOUR = 30 * 60_000;

type Prompt = {
  title: string;
  description: string;
  choices: Choice<string>[];
  testId: string;
  resolve: (choice: string | null) => void;
};

/** The editor's first draft: the next half hour, the default length, the seed's guests. */
export function meetingDraft(
  seed: MeetingSeed,
  nowFloating: number,
  minutes: number,
  calendarId: string,
): EventDraft {
  const start = Math.ceil(nowFloating / HALF_HOUR) * HALF_HOUR;
  return {
    ...newDraft(start, start + minutes * 60_000, false, calendarId),
    title: seed.title,
    attendees: seed.attendees.map((a) => ({ email: a.email, ...(a.name ? { name: a.name } : {}) })),
  };
}

export interface ScheduleMeetingProps {
  subject: string;
  messages: readonly Message[];
  myAddresses: ReadonlySet<string>;
}

/** Registers `thread.schedule_meeting` for the open thread and owns its editor. */
export function useScheduleMeeting({ subject, messages, myAddresses }: ScheduleMeetingProps) {
  const [seed, setSeed] = useState<MeetingSeed | null>(null);
  // From the accounts (not the calendar store, which only loads where calendar is offered).
  const calendarOffered = useCalendarAvailable();
  const { entries: mailboxes } = useMailboxes();
  const available =
    calendarOffered &&
    mailboxes.some(
      (e) =>
        e.mailbox.capabilities.calendar?.write === true &&
        (e.mailbox.services ?? ['mail']).includes('calendar'),
    );
  const open = () => setSeed(meetingFromThread(subject, messages, myAddresses));
  useShortcutAction('thread.schedule_meeting', open, { enabled: () => available });
  return {
    available,
    open,
    editor: seed ? <ScheduleMeetingEditor seed={seed} onClose={() => setSeed(null)} /> : null,
  };
}

function ScheduleMeetingEditor({ seed, onClose }: { seed: MeetingSeed; onClose: () => void }) {
  const navigate = useNavigate();
  const settings = useCalendarSettings();
  const zone = displayZone(settings);
  const now = useNow(zone);
  const { entries } = useCalendarEntries();
  const writable = useMemo(() => entries.filter((e) => e.writable), [entries]);
  const [draft, setDraft] = useState<EventDraft | null>(null);
  const [prompt, setPrompt] = useState<Prompt | null>(null);

  // The default calendar (the setting, else the first writable primary), then the editor opens.
  useEffect(() => {
    if (draft || writable.length === 0) return;
    let cancelled = false;
    void besideMail()
      .api.defaultCalendar()
      .catch(() => null)
      .then((id) => {
        if (cancelled) return;
        const chosen = writable.find((e) => e.calendar.id === id) ?? writable[0]!;
        setDraft(meetingDraft(seed, now, settings.defaultDurationMinutes, chosen.calendar.id));
      });
    return () => {
      cancelled = true;
    };
  }, [draft, writable, seed, now, settings.defaultDurationMinutes]);

  const ask = (p: Omit<Prompt, 'resolve'>) =>
    new Promise<string | null>((resolve) => setPrompt({ ...p, resolve }));
  const answer = (choice: string | null) => {
    const current = prompt;
    setPrompt(null);
    current?.resolve(choice);
  };

  const askUpdates = async (
    entry: CalendarEntry,
    guests: number,
  ): Promise<SendUpdates | 'cancel' | undefined> => {
    if (guests === 0) return undefined;
    if (entry.sendUpdatesChoice) {
      const choice = await ask({
        title: 'Send invitations to guests?',
        description: 'Guests will get an email about this event.',
        choices: [
          { id: 'all', label: 'Send', primary: true },
          { id: 'none', label: 'Don’t send' },
        ],
        testId: 'calendar-send-updates-dialog',
      });
      return (choice as SendUpdates | null) ?? 'cancel';
    }
    const ok = await ask({
      title: 'Guests will be notified',
      description: 'Outlook emails guests about every change to a meeting.',
      choices: [{ id: 'ok', label: 'Save and notify', primary: true }],
      testId: 'calendar-notify-dialog',
    });
    return ok ? undefined : 'cancel';
  };

  const save = async (saved: EventDraft) => {
    const entry = writable.find((e) => e.calendar.id === saved.calendarId);
    if (!entry) return;
    const updates = await askUpdates(entry, saved.attendees.length);
    if (updates === 'cancel') return;
    onClose();
    try {
      const outcome = await calendarStore().instances.create({
        calendarId: entry.calendar.id,
        mailboxId: entry.calendar.mailboxId,
        fields: fieldsOf(saved, zone),
        ...(saved.conference && entry.calendar.conferenceTypes[0]
          ? { conference: entry.calendar.conferenceTypes[0] }
          : {}),
        ...(updates ? { sendUpdates: updates } : {}),
      });
      const date = saved.startDate;
      const due = outcome.result?.dueInSeconds ?? 0;
      toast('Meeting scheduled', {
        id: 'schedule-meeting',
        description: due > 2 ? `Guests will be emailed in ${due} s` : `On ${entry.calendar.name}`,
        action: {
          label: 'Undo',
          onClick: () => void undoCreate(entry.calendar.id, outcome.commandId),
        },
        cancel: {
          label: 'Open',
          onClick: () =>
            void navigate({
              to: '/calendar',
              search: { event: String(outcome.eventId), date },
            }),
        },
      });
    } catch (error) {
      toast.error(
        refusalMessage(
          error instanceof CalendarCommandError
            ? error.code
            : (error as { code?: string } | null)?.code === 'network'
              ? 'network'
              : 'failed',
        ),
        { id: 'schedule-meeting' },
      );
    }
  };

  if (writable.length === 0 || !draft) return null;
  return (
    <>
      <EventEditor
        open={prompt === null}
        mode="create"
        initial={draft}
        calendars={writable.map((e) => ({
          id: e.calendar.id,
          name: e.calendar.name,
          color: e.color,
          group: e.group,
          conferenceLabel: e.conferenceLabel,
        }))}
        recurrence={{
          presets: (startDate) => recurrencePresets(startDate),
          describe: (rule) => describeRule(rule),
          validate: (rule, value) => validateRule(rule, seriesStartOf(value, zone)),
          editable: true,
        }}
        suggest={async (q) =>
          (await suggestContactsAcross(q, 8)).map((s) => ({
            email: s.address,
            ...(s.name ? { name: s.name } : {}),
          }))
        }
        conferenceNotice={
          writable.find((e) => e.calendar.id === draft.calendarId)?.calendar.conferenceTypes[0] ===
          'teams'
            ? 'A Teams meeting can’t be removed later.'
            : null
        }
        onSubmit={(saved) => {
          setDraft(saved);
          void save(saved);
        }}
        onOpenChange={(next) => {
          if (!next && prompt === null) onClose();
        }}
      />
      <ChoiceDialog
        open={prompt !== null}
        title={prompt?.title ?? ''}
        description={prompt?.description ?? null}
        choices={prompt?.choices ?? []}
        layout="row"
        data-testid={prompt?.testId}
        onChoose={(choice) => answer(choice)}
        onCancel={() => answer(null)}
      />
    </>
  );
}

/** Undoes the create in its calendar's workspace. */
async function undoCreate(calendarId: Id<'cal'>, commandId: Id<'cmd'>) {
  try {
    const response = await calendarApi(calendarId).commands.send({
      type: 'calendar.command.undo',
      payload: { commandIds: [commandId] },
    });
    const undone =
      response.status === 'applied' ? ((response.result as { undone?: number })?.undone ?? 0) : 0;
    if (undone === 0) toast.error('That can’t be undone any more.', { id: 'schedule-meeting' });
    else {
      calendarStore().instances.invalidate();
      toast('Undone', { id: 'schedule-meeting' });
    }
  } catch {
    toast.error('Couldn’t undo. Try again.', { id: 'schedule-meeting' });
  }
}
