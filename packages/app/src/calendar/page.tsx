// SPDX-License-Identifier: AGPL-3.0-only

// The calendar screen: toolbar, mini-month and calendar list on the
// left, the day/week/month/agenda grid, and the event inspector on the right. The main sidebar
// stays as the user left it, as on every other screen.
import {
  CalendarCommandError,
  DAY_MS,
  dayKey,
  describeRule,
  endBefore,
  fromDayKey,
  fromFloating,
  isOccurrence,
  localeWeekStart,
  recurrencePresets,
  seriesKey,
  startOfDay,
  toGridEvents,
  validateRule,
  type CommandOutcome,
} from '@cophrase/client';
import type {
  CalendarEvent,
  CalendarEventPatch,
  CalendarInstance,
  EventTime,
  EditScope,
  RsvpResponse,
  SendUpdates,
} from '@cophrase/contracts';
import {
  AgendaView,
  Button,
  CalendarList,
  ChoiceDialog,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EventEditor,
  EventInspector,
  Input,
  Kbd,
  MiniMonth,
  MonthView,
  NativeSelect,
  Notice,
  Sheet,
  SheetContent,
  SheetTitle,
  TimeGrid,
  ToggleGroup,
  ToggleGroupItem,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  stepAnchor,
  toast,
  viewRange,
  type CalendarViewKind,
  type Choice,
  type EventDraft,
  type TimeRangeChange,
} from '@cophrase/ui';
import {
  IconCalendarMonth,
  IconCalendarOff,
  IconChevronLeft,
  IconChevronRight,
  IconCloudOff,
  IconPlus,
} from '@tabler/icons-react';
import { useNavigate } from '@tanstack/react-router';
import { AddressAvatar } from '../avatars/avatars.tsx';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { suggestContactsAcross } from '../compose/contacts.ts';
import { useShortcutAction, useShortcutHint, useShortcutScope } from '../keyboard/engine.ts';
import { classifyTarget } from '@cophrase/client';
import {
  draftOf,
  fieldsOf,
  movePatch,
  newDraft,
  patchOf,
  recurrenceEditable,
  refusalMessage,
  seriesPatch,
  seriesStartOf,
} from './drafts.ts';
import {
  calendarFormat,
  formatMonth,
  formatWeekdayNarrow,
  periodTitle,
  whenText,
  zoneLabel,
} from './format.ts';
import {
  displayZone,
  useCalendarEntries,
  useCalendarSettings,
  useEventDetail,
  useInstanceWindow,
  useNow,
  type CalendarEntry,
} from './hooks.ts';
import { CalendarAccountButtons } from '../routes/settings/accounts.tsx';
import { setCalendarPaletteEntries } from './palette.ts';
import { calendarApi, calendarStore, ownCalendar } from './store.ts';
import { setCalendarUndo } from './undo.ts';

export const CALENDAR_VIEWS = ['day', 'week', 'work_week', 'month', 'agenda'] as const;

export interface CalendarSearch {
  view?: CalendarViewKind;
  /** `YYYY-MM-DD` anchor in the display zone. */
  date?: string;
  /** Instance key to select. */
  event?: string;
}

export function validateCalendarSearch(search: Record<string, unknown>): CalendarSearch {
  const view = (CALENDAR_VIEWS as readonly string[]).includes(String(search.view))
    ? (search.view as CalendarViewKind)
    : undefined;
  const date =
    typeof search.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(search.date)
      ? search.date
      : undefined;
  const event =
    typeof search.event === 'string' && search.event.startsWith('cev_') ? search.event : undefined;
  return { ...(view ? { view } : {}), ...(date ? { date } : {}), ...(event ? { event } : {}) };
}

const WEEK_STARTS = { sunday: 0, monday: 1, saturday: 6 } as const;
const VIEW_LABELS: Record<CalendarViewKind, string> = {
  day: 'Day',
  week: 'Week',
  work_week: 'Work week',
  month: 'Month',
  agenda: 'Agenda',
};
const AGENDA_DAYS = 14;

/** An occurrence's own new times, for showing a whole-series change at once. */
type InstanceTimes = { start: EventTime; end: EventTime };

function useWide(query: string): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window === 'undefined' ? true : window.matchMedia(query).matches,
  );
  useEffect(() => {
    const list = window.matchMedia(query);
    const onChange = () => setMatches(list.matches);
    list.addEventListener('change', onChange);
    onChange();
    return () => list.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

type Prompt<T extends string> = {
  title: string;
  description?: string;
  choices: Choice<T>[];
  layout?: 'stack' | 'row';
  testId: string;
  resolve: (choice: T | null) => void;
};

const SCOPE_LABELS: Record<EditScope, string> = {
  this: 'This event',
  following: 'This and following events',
  all: 'All events',
};

export function CalendarPage({ view: viewParam, date, event: eventParam }: CalendarSearch) {
  const navigate = useNavigate();
  const store = calendarStore();
  const settings = useCalendarSettings();
  const zone = displayZone(settings);
  const weekStartsOn =
    settings.weekStart === 'locale' ? localeWeekStart() : WEEK_STARTS[settings.weekStart];
  const medium = useWide('(min-width: 768px)');
  const chosenView: CalendarViewKind = viewParam ?? settings.defaultView;
  // Narrow screens show one day where a week would be seven unreadable columns.
  const view: CalendarViewKind =
    !medium && (chosenView === 'week' || chosenView === 'work_week') ? 'day' : chosenView;
  const now = useNow(zone);
  const today = startOfDay(now);
  const anchor = date ? fromDayKey(date) : today;
  const range = useMemo(
    () =>
      viewRange(view, anchor, {
        weekStartsOn,
        agendaDays: AGENDA_DAYS,
        hideWeekends: !settings.showWeekends,
      }),
    [view, anchor, weekStartsOn, settings.showWeekends],
  );
  const from = fromFloating(range.visible.start, zone);
  const to = fromFloating(range.visible.end, zone);
  const snapshot = useInstanceWindow(from, to);
  const { entries, ready: calendarsReady } = useCalendarEntries();
  const byCalendar = useMemo(
    () => new Map(entries.map((e) => [e.calendar.id as string, e])),
    [entries],
  );
  const wide = useWide('(min-width: 1024px)');
  const [panelOpen, setPanelOpen] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(eventParam ?? null);
  // A link (a reminder click: `?event=<instance key>&date=<day>`) can arrive while the
  // calendar is already open; follow it.
  useEffect(() => {
    if (eventParam) setSelectedKey(eventParam);
  }, [eventParam]);
  const [editor, setEditor] = useState<
    | { mode: 'create'; draft: EventDraft }
    | { mode: 'edit'; draft: EventDraft; instance: CalendarInstance }
    | null
  >(null);
  const [prompt, setPrompt] = useState<Prompt<string> | null>(null);
  const [goToOpen, setGoToOpen] = useState(false);

  useShortcutScope('calendar');

  const grid = useMemo(
    () =>
      toGridEvents(snapshot.instances, {
        timeZone: zone,
        colorOf: (id) => byCalendar.get(id)?.color ?? 'blue',
        isVisible: (id) => byCalendar.get(id)?.visible ?? true,
        showDeclined: settings.showDeclined,
        showWorkingLocation: settings.showWorkingLocation,
        nameOf: (id) => {
          const entry = byCalendar.get(id);
          return entry ? `${entry.calendar.name} calendar` : undefined;
        },
      }),
    [snapshot.instances, zone, byCalendar, settings.showDeclined, settings.showWorkingLocation],
  );
  const instances = useMemo(
    () => new Map(snapshot.instances.map((i) => [i.instanceKey, i])),
    [snapshot.instances],
  );
  const selected = selectedKey ? instances.get(selectedKey) : undefined;
  const selectedEntry = selected ? byCalendar.get(selected.calendarId) : undefined;
  const detail = useEventDetail(selected?.eventId, selected?.revision);

  // ---- Navigation ----------------------------------------------------------------------------

  const go = useCallback(
    (next: Partial<CalendarSearch>) =>
      void navigate({
        to: '/calendar',
        search: (prev: CalendarSearch) => {
          const merged = { ...prev, ...next };
          return Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== undefined));
        },
        replace: true,
      }),
    [navigate],
  );
  const setAnchor = (day: number) => go({ date: day === today ? undefined : dayKey(day) });
  const step = (direction: 1 | -1) => setAnchor(stepAnchor(view, anchor, direction, AGENDA_DAYS));
  const setView = (next: CalendarViewKind) => go({ view: next });

  // ---- Prompts -------------------------------------------------------------------------------

  const ask = useCallback(
    <T extends string>(p: Omit<Prompt<T>, 'resolve'>) =>
      new Promise<T | null>((resolve) =>
        setPrompt({
          ...(p as Omit<Prompt<string>, 'resolve'>),
          resolve: resolve as (c: string | null) => void,
        }),
      ),
    [],
  );
  const answer = (choice: string | null) => {
    const current = prompt;
    setPrompt(null);
    current?.resolve(choice);
  };

  /** "This / following / all" for an occurrence; null when cancelled. */
  const askScope = async (
    instance: CalendarInstance,
    verb: 'Edit' | 'Delete',
    { seriesChange = false }: { seriesChange?: boolean } = {},
  ): Promise<EditScope | null> => {
    // An orphaned exception (its series is gone) is a standalone event: it only changes itself.
    if (isOrphan(instance)) return 'this';
    if (!isOccurrence(instance)) return 'all';
    const options: EditScope[] = seriesChange ? ['following', 'all'] : ['this', 'following', 'all'];
    return ask<EditScope>({
      title: `${verb} recurring event`,
      choices: options.map((id, i) => ({ id, label: SCOPE_LABELS[id], primary: i === 0 })),
      testId: 'calendar-scope-dialog',
    });
  };

  /** Guests are emailed about a change: Google asks; Outlook always emails (and says so). */
  const askUpdates = async (
    entry: CalendarEntry | undefined,
    guests: number,
    kind: 'create' | 'change' | 'delete',
  ): Promise<SendUpdates | 'cancel' | undefined> => {
    if (guests === 0) return undefined;
    if (entry?.sendUpdatesChoice) {
      const choice = await ask<SendUpdates>({
        title:
          kind === 'create'
            ? 'Send invitations to guests?'
            : kind === 'delete'
              ? 'Send cancellation to guests?'
              : 'Send updates to guests?',
        description:
          kind === 'delete'
            ? 'Guests will be told the event is cancelled.'
            : 'Guests will get an email about this event.',
        choices: [
          { id: 'all', label: 'Send', primary: true },
          { id: 'none', label: 'Don’t send' },
        ],
        layout: 'row',
        testId: 'calendar-send-updates-dialog',
      });
      return choice ?? 'cancel';
    }
    const ok = await ask<'ok'>({
      title: 'Guests will be notified',
      description: 'Outlook emails guests about every change to a meeting.',
      choices: [
        {
          id: 'ok',
          label: kind === 'delete' ? 'Delete and notify' : 'Save and notify',
          primary: true,
        },
      ],
      layout: 'row',
      testId: 'calendar-notify-dialog',
    });
    return ok ? undefined : 'cancel';
  };

  /** An exception whose series no longer exists (shown as a standalone event). */
  const isOrphan = (instance: CalendarInstance) => {
    const row = store.events.get(instance.eventId);
    return (
      row?.kind === 'exception' &&
      (row.recurringEventId === null || !store.events.has(row.recurringEventId))
    );
  };

  const guestCount = (instance: CalendarInstance) =>
    Math.max(0, instance.attendeeCount - (instance.selfResponse !== null ? 1 : 0));

  // ---- Command helpers -----------------------------------------------------------------------

  const undoAction = useCallback(async () => {
    try {
      const undone = await store.instances.undo();
      if (!undone) return;
      if (undone.result.undone === 0) {
        // Nothing changed back: say why (the provider already emailed guests, a later change…).
        toast.error(refusalMessage(undone.result.skipped[0]?.reason ?? 'failed'), {
          id: 'calendar-undo',
        });
        return;
      }
      toast('Undone', { id: 'calendar-undo' });
    } catch (error) {
      toast.error(
        refusalMessage(
          error instanceof CalendarCommandError
            ? error.code
            : (error as { code?: string } | null)?.code === 'network'
              ? 'network'
              : 'failed',
        ),
      );
    }
  }, [store]);

  const run = async (label: string, command: () => Promise<CommandOutcome>) => {
    try {
      const outcome = await command();
      const emailing = outcome.result?.dueInSeconds && outcome.result.dueInSeconds > 2;
      toast(label, {
        id: 'calendar-command',
        description: emailing
          ? `Guests will be emailed in ${outcome.result.dueInSeconds} s`
          : undefined,
        action:
          outcome.result?.undoable === false
            ? undefined
            : { label: 'Undo', onClick: () => void undoAction() },
      });
      return outcome;
    } catch (error) {
      const code =
        error instanceof CalendarCommandError
          ? error.code
          : (error as { code?: string } | null)?.code === 'network'
            ? 'network'
            : 'failed';
      toast.error(refusalMessage(code));
      return null;
    }
  };

  const moveInstance = async (instance: CalendarInstance, next: TimeRangeChange) => {
    const entry = byCalendar.get(instance.calendarId);
    const scope = await askScope(instance, 'Edit');
    if (!scope) return;
    const updates = await askUpdates(entry, guestCount(instance), 'change');
    if (updates === 'cancel') return;
    const shaped = await forScope(instance, scope, movePatch(instance, next, zone));
    if (!shaped) return;
    await run('Event moved', () =>
      store.instances.update({
        instance,
        scope,
        ...shaped,
        ...(updates ? { sendUpdates: updates } : {}),
      }),
    );
  };

  /** The series master of an occurrence: the synced row, else the event detail's series. */
  const masterOf = async (instance: CalendarInstance): Promise<CalendarEvent | null> => {
    const id = seriesKey(instance.instanceKey) as CalendarEvent['id'];
    const local = store.events.get(id);
    if (local?.kind === 'master') return local;
    try {
      const detail = await store.read.event(instance.eventId);
      return detail.series ?? (detail.event.kind === 'master' ? detail.event : null);
    } catch {
      return null;
    }
  };

  /**
   * A whole-series time change moves the master by the same amount (see `seriesPatch`), so the
   * master is needed; without it, or when switching between all-day and timed, it is refused
   * with a message rather than moving the series to this occurrence. Null: refused.
   */
  const forScope = async (
    instance: CalendarInstance,
    scope: EditScope,
    patch: CalendarEventPatch,
  ): Promise<{ patch: CalendarEventPatch; instanceTimes?: InstanceTimes } | null> => {
    if (scope !== 'all' || !isOccurrence(instance) || (!patch.start && !patch.end)) {
      return { patch };
    }
    const master = await masterOf(instance);
    if (!master) {
      toast.error('The series isn’t available right now, so all events can’t be moved.');
      return null;
    }
    const series = seriesPatch(patch, instance, master);
    if (!series) {
      toast.error(
        'To switch the whole series between all-day and timed, edit “This and following” from its first event.',
      );
      return null;
    }
    return {
      patch: series,
      instanceTimes: { start: patch.start ?? instance.start, end: patch.end ?? instance.end },
    };
  };

  /** "Delete this and following": end the series before this occurrence. */
  const endSeriesBefore = async (instance: CalendarInstance, updates: SendUpdates | undefined) => {
    const master = await masterOf(instance);
    const original = instance.originalStart ?? instance.start;
    const recurrence = master?.recurrence ? endBefore(master.recurrence, original) : null;
    if (!master || !recurrence) {
      toast.error(refusalMessage('series_not_editable'));
      return;
    }
    const first = 'date' in master.start ? master.start.date : master.start.instant;
    const at = 'date' in original ? original.date : original.instant;
    if (Date.parse(at) <= Date.parse(first)) {
      // From the first occurrence on is the whole series.
      await run('Event deleted', () =>
        store.instances.delete({
          instance,
          scope: 'all',
          ...(updates ? { sendUpdates: updates } : {}),
        }),
      );
      return;
    }
    await run('Events deleted', () =>
      store.instances.endSeries({
        instance,
        masterId: master.id,
        recurrence,
        ...(updates ? { sendUpdates: updates } : {}),
      }),
    );
  };

  const deleteInstance = async (instance: CalendarInstance) => {
    if (!instance.canEdit) {
      toast(
        instance.selfResponse
          ? 'Decline the invitation instead (N)'
          : 'This event can’t be deleted here.',
      );
      return;
    }
    const entry = byCalendar.get(instance.calendarId);
    const scope = await askScope(instance, 'Delete');
    if (!scope) return;
    const updates = await askUpdates(entry, guestCount(instance), 'delete');
    if (updates === 'cancel') return;
    if (selectedKey === instance.instanceKey) setSelectedKey(null);
    if (scope === 'following') {
      await endSeriesBefore(instance, updates);
      return;
    }
    await run('Event deleted', () =>
      store.instances.delete({ instance, scope, ...(updates ? { sendUpdates: updates } : {}) }),
    );
  };

  const respond = async (instance: CalendarInstance, response: RsvpResponse) => {
    if (instance.selfResponse === null) return;
    let scope: 'this' | 'all' = 'all';
    if (isOccurrence(instance)) {
      const choice = await ask<'this' | 'all'>({
        title: 'Answer recurring event',
        choices: [
          { id: 'this', label: SCOPE_LABELS.this, primary: true },
          { id: 'all', label: SCOPE_LABELS.all },
        ],
        testId: 'calendar-scope-dialog',
      });
      if (!choice) return;
      scope = choice;
    }
    const label =
      response === 'accepted'
        ? 'Accepted'
        : response === 'declined'
          ? 'Declined'
          : 'Answered maybe';
    await run(label, () => store.instances.respond({ instance, scope, response }));
  };

  const defaultCalendar = useMemo(() => {
    const writable = entries.filter((e) => e.writable);
    return (
      writable.find((e) => e.calendar.id === settings.defaultCalendarId) ??
      writable.find((e) => e.calendar.isPrimary) ??
      writable[0]
    );
  }, [entries, settings.defaultCalendarId]);

  const openCreate = (slot?: TimeRangeChange) => {
    if (!defaultCalendar) {
      if (calendarsReady) toast('Connect a Google or Microsoft account to add events.');
      return;
    }
    const duration = settings.defaultDurationMinutes * 60_000;
    let start: number;
    let end: number;
    let allDay = false;
    if (slot) {
      ({ start, end, allDay } = slot);
      if (!allDay && end - start <= 30 * 60_000 && duration > end - start) end = start + duration;
    } else {
      // Today's next half hour when today is shown, else 9:00 on the shown day.
      const inView = today >= range.visible.start && today < range.visible.end;
      const base = inView ? now : anchor + 9 * 3_600_000;
      start = Math.ceil(base / (30 * 60_000)) * 30 * 60_000;
      end = start + duration;
    }
    setEditor({ mode: 'create', draft: newDraft(start, end, allDay, defaultCalendar.calendar.id) });
  };

  const openEdit = (instance: CalendarInstance) => {
    if (!instance.canEdit) {
      toast('You can’t edit this event.');
      return;
    }
    setEditor({ mode: 'edit', instance, draft: draftOf(instance, detail.data, zone) });
  };

  const saveEditor = async (draft: EventDraft) => {
    const current = editor;
    if (!current) return;
    const entry = byCalendar.get(draft.calendarId);
    if (current.mode === 'create') {
      const fields = fieldsOf(draft, zone);
      const updates = await askUpdates(entry, draft.attendees.length, 'create');
      if (updates === 'cancel') return;
      setEditor(null);
      const outcome = await run('Event created', () =>
        store.instances.create({
          calendarId: draft.calendarId as CalendarInstance['calendarId'],
          mailboxId: entry!.calendar.mailboxId,
          fields,
          ...(draft.conference && entry?.calendar.conferenceTypes[0]
            ? { conference: entry.calendar.conferenceTypes[0] }
            : {}),
          ...(updates ? { sendUpdates: updates } : {}),
        }),
      );
      if (outcome && 'eventId' in outcome) setSelectedKey(String(outcome.eventId));
      return;
    }
    const patch = patchOf(current.draft, draft, current.instance, zone);
    if (!patch) {
      setEditor(null);
      return;
    }
    const scope = await askScope(current.instance, 'Edit', { seriesChange: 'recurrence' in patch });
    if (!scope) return;
    const guests = Math.max(guestCount(current.instance), draft.attendees.length);
    const updates = await askUpdates(entry, guests, 'change');
    if (updates === 'cancel') return;
    const shaped = await forScope(current.instance, scope, patch);
    if (!shaped) return;
    setEditor(null);
    await run('Event saved', () =>
      store.instances.update({
        instance: current.instance,
        scope,
        ...shaped,
        ...(updates ? { sendUpdates: updates } : {}),
      }),
    );
  };

  // ---- Selection and keyboard -----------------------------------------------------------------

  const ordered = grid;
  const select = (key: string | null) => {
    setSelectedKey(key);
    go({ event: key ?? undefined });
  };
  const stepEvent = (direction: 1 | -1) => {
    if (ordered.length === 0) return;
    const at = selectedKey ? ordered.findIndex((e) => e.key === selectedKey) : -1;
    const next =
      at < 0
        ? direction === 1
          ? (ordered.find((e) => e.end > now) ?? ordered[0])
          : ordered.at(-1)
        : ordered[(at + direction + ordered.length) % ordered.length];
    if (next) {
      select(next.key);
      document.querySelector<HTMLElement>(`[data-event-key="${CSS.escape(next.key)}"]`)?.focus();
    }
  };
  const join = (instance: CalendarInstance | undefined) => {
    const url = instance?.conference?.joinUrl;
    if (url) window.open(url, '_blank', 'noopener,noreferrer');
  };
  const nextMeeting = () =>
    snapshot.instances.find(
      (i) =>
        i.conference?.joinUrl &&
        Date.parse('instant' in i.end ? i.end.instant : `${i.end.date}T00:00:00Z`) > Date.now(),
    );

  useShortcutAction('calendar.today', () => setAnchor(today));
  useShortcutAction('calendar.next', () => step(1), { repeatable: true });
  useShortcutAction('calendar.previous', () => step(-1), { repeatable: true });
  useShortcutAction('calendar.view_day', () => setView('day'));
  useShortcutAction('calendar.view_week', () => setView('week'));
  useShortcutAction('calendar.view_month', () => setView('month'));
  useShortcutAction('calendar.view_agenda', () => setView('agenda'));
  useShortcutAction('calendar.go_to_date', () => setGoToOpen(true));
  useShortcutAction('calendar.create', () => openCreate());
  useShortcutAction('event.next', () => stepEvent(1), { repeatable: true });
  useShortcutAction('event.previous', () => stepEvent(-1), { repeatable: true });
  const hasSelection = () => selected !== undefined;
  useShortcutAction('event.open', () => selected && select(selected.instanceKey), {
    enabled: hasSelection,
  });
  useShortcutAction('event.edit', () => selected && openEdit(selected), {
    enabled: () => selected?.canEdit === true,
  });
  useShortcutAction('event.delete', () => selected && void deleteInstance(selected), {
    enabled: hasSelection,
  });
  const canRespond = () => selected !== undefined && selected.selfResponse !== null;
  useShortcutAction('event.respond_yes', () => selected && void respond(selected, 'accepted'), {
    enabled: canRespond,
  });
  useShortcutAction('event.respond_maybe', () => selected && void respond(selected, 'tentative'), {
    enabled: canRespond,
  });
  useShortcutAction('event.respond_no', () => selected && void respond(selected, 'declined'), {
    enabled: canRespond,
  });
  useShortcutAction('event.join', () => join(selected ?? nextMeeting()), {
    enabled: () => Boolean((selected ?? nextMeeting())?.conference?.joinUrl),
  });
  // Z: the shell's undo action runs the calendar's while this screen is open.
  useEffect(() => {
    setCalendarUndo({
      available: () => store.instances.peekUndo() !== undefined,
      run: () => void undoAction(),
    });
    return () => setCalendarUndo(null);
  }, [store, undoAction]);

  // Escape closes the inspector (outside fields, menus and dialogs).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || !selectedKey) return;
      const target = classifyTarget(e.target);
      if (target.text || target.overlay || prompt || editor || goToOpen) return;
      select(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // Palette: show or hide each calendar, join the next meeting.
  useEffect(() => {
    setCalendarPaletteEntries([
      ...entries.map((entry) => ({
        id: `calendar-visibility:${entry.calendar.id}`,
        label: `${entry.visible ? 'Hide' : 'Show'} calendar ${entry.calendar.name}`,
        detail: entry.group,
        run: () => toggleCalendar(entry, !entry.visible),
      })),
    ]);
    return () => setCalendarPaletteEntries([]);
  });

  const toggleCalendar = (entry: CalendarEntry, visible: boolean) => {
    const id = entry.calendar.id;
    // Written in the calendar's own workspace (the page reads a union with several).
    const own = ownCalendar(id);
    if (own.preferences.has(id)) {
      own.preferences.update(id, (draft) => {
        draft.visible = visible;
      });
    } else {
      void calendarApi(id)
        .session.get()
        .then((s) => {
          own.preferences.insert({
            calendarId: id,
            userId: s.user.id,
            visible,
            color: null,
            notifications: 'provider',
            includeInToday: true,
            useForAvailability: entry.calendar.accessRole === 'owner',
            revision: 0,
          });
        });
    }
  };

  // ---- Render --------------------------------------------------------------------------------

  const createHint = useShortcutHint('calendar.create');
  const title = periodTitle(view, range.active.start, range.active.end, anchor);
  // Offline, an empty list only means the calendars haven't loaded yet.
  const noCalendars = calendarsReady && entries.length === 0 && !snapshot.offline;
  const todayLabel = calendarFormat.dayLong(today);
  const groups = useMemo(() => {
    const out: {
      id: string;
      label: string;
      calendars: Parameters<typeof CalendarList>[0]['groups'][number]['calendars'];
    }[] = [];
    for (const entry of entries) {
      let group = out.find((g) => g.id === entry.calendar.mailboxId);
      if (!group)
        out.push((group = { id: entry.calendar.mailboxId, label: entry.group, calendars: [] }));
      group.calendars.push({
        id: entry.calendar.id,
        name: entry.calendar.name,
        color: entry.color,
        visible: entry.visible,
        accessLabel: entry.accessLabel,
        status:
          entry.calendar.status === 'unavailable'
            ? 'Unavailable'
            : entry.calendar.status === 'error'
              ? 'Sync error'
              : null,
      });
    }
    return out;
  }, [entries]);

  const side = (
    <div className="flex flex-col gap-5">
      <MiniMonth
        selected={anchor}
        range={view === 'agenda' ? null : range.visible}
        now={now}
        weekStartsOn={weekStartsOn}
        formatMonth={formatMonth}
        formatWeekdayNarrow={formatWeekdayNarrow}
        formatDayLong={(day) => calendarFormat.dayLong(day)}
        onSelect={(day) => {
          setAnchor(day);
          setPanelOpen(false);
        }}
      />
      <CalendarList
        groups={groups}
        onToggle={(id, visible) => {
          const entry = byCalendar.get(id);
          if (entry) toggleCalendar(entry, visible);
        }}
      />
    </div>
  );

  const onChange = (key: string, next: TimeRangeChange) => {
    const instance = instances.get(key);
    if (instance) void moveInstance(instance, next);
  };
  const onCreate = (next: TimeRangeChange) => openCreate(next);

  const inspector = selected ? (
    <EventInspector
      title={selected.busyOnly ? 'Busy' : selected.summary || '(No title)'}
      color={selectedEntry?.color ?? 'blue'}
      when={whenText(
        grid.find((g) => g.key === selected.instanceKey)?.start ?? 0,
        grid.find((g) => g.key === selected.instanceKey)?.end ?? 0,
        'date' in selected.start,
      )}
      recurrence={isOrphan(selected) ? null : inspectorRecurrence(selected, detail.data, zone)}
      location={selected.location}
      calendar={selectedEntry ? `${selectedEntry.calendar.name} · ${selectedEntry.group}` : ''}
      conference={
        selected.conference
          ? {
              label:
                selected.conference.provider === 'meet'
                  ? 'Google Meet'
                  : selected.conference.provider === 'teams'
                    ? 'Microsoft Teams'
                    : 'meeting',
              url: selected.conference.joinUrl,
              pending: selected.conference.pending,
            }
          : null
      }
      attendees={(detail.data?.event.attendees ?? []).map((a) => ({
        name: a.name,
        email: a.email,
        response: a.response,
        organizer: a.organizer,
        self: a.self,
        optional: a.optional,
      }))}
      attendeeAvatar={(a) => <AddressAvatar email={a.email} name={a.name} size={16} />}
      descriptionHtml={detail.data?.descriptionHtml ?? null}
      selfResponse={selected.selfResponse}
      canRespond={selected.selfResponse !== null && !selected.readThrough}
      canEdit={selected.canEdit}
      loading={detail.isLoading}
      notices={inspectorNotices(selected, detail.data, snapshot.offline)}
      onEdit={() => openEdit(selected)}
      {...(selected.canEdit ? { onDelete: () => void deleteInstance(selected) } : {})}
      onRespond={(r) => void respond(selected, r)}
      onJoin={() => join(selected)}
      onClose={() => select(null)}
      className={wide ? 'w-80 shrink-0 border-s border-border' : 'h-full'}
    />
  ) : null;

  const views: CalendarViewKind[] = ['day', 'week', 'month', 'agenda'];
  const days = range.days;

  return (
    <div className="flex h-full min-w-0 flex-col" data-testid="calendar-page" data-view={view}>
      <header data-app-region="drag" className="flex h-11 shrink-0 items-center gap-1 px-gutter">
        {!medium ? (
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-fg-tertiary hover:text-fg"
            aria-label="Calendars"
            onClick={() => setPanelOpen(true)}
          >
            <IconCalendarMonth stroke={1.75} />
          </Button>
        ) : null}
        <h1
          className="ms-1 min-w-0 truncate text-ui font-medium text-fg"
          data-testid="calendar-title"
        >
          {title}
        </h1>
        <div className="flex-1" />
        {snapshot.offline ? (
          <span
            className="hidden items-center gap-1 px-1.5 text-xs text-fg-tertiary sm:flex"
            data-testid="calendar-offline"
          >
            <IconCloudOff className="size-3.5" stroke={1.75} /> Offline
          </span>
        ) : null}
        <div className="flex items-center">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setAnchor(today)}
                  aria-keyshortcuts="t"
                />
              }
            >
              Today
            </TooltipTrigger>
            <TooltipContent side="bottom">
              {todayLabel} <Kbd>T</Kbd>
            </TooltipContent>
          </Tooltip>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Previous period"
            onClick={() => step(-1)}
          >
            <IconChevronLeft stroke={1.75} />
          </Button>
          <Button variant="ghost" size="icon-sm" aria-label="Next period" onClick={() => step(1)}>
            <IconChevronRight stroke={1.75} />
          </Button>
        </div>
        {medium ? (
          <ToggleGroup
            variant="segmented"
            size="sm"
            value={[view === 'work_week' ? 'week' : view]}
            onValueChange={(value: string[]) => {
              const next = value[0] as CalendarViewKind | undefined;
              if (next) setView(next);
            }}
            aria-label="View"
            className="mx-1"
          >
            {views.map((v) => (
              <ToggleGroupItem key={v} value={v} aria-label={`${VIEW_LABELS[v]} view`}>
                {VIEW_LABELS[v]}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        ) : (
          <NativeSelect
            aria-label="View"
            variant="quiet"
            className="w-24"
            value={view === 'work_week' ? 'week' : view}
            onChange={(e) => setView(e.currentTarget.value as CalendarViewKind)}
          >
            {views.map((v) => (
              <option key={v} value={v}>
                {VIEW_LABELS[v]}
              </option>
            ))}
          </NativeSelect>
        )}
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="sm"
                aria-label="New event"
                onClick={() => openCreate()}
                disabled={!defaultCalendar}
              />
            }
          >
            <IconPlus stroke={2} />
            <span className="hidden sm:inline">New event</span>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            New event {createHint ? <Kbd>{createHint.label}</Kbd> : null}
          </TooltipContent>
        </Tooltip>
      </header>
      {snapshot.offline || snapshot.partial ? (
        <div
          role="status"
          data-testid="calendar-notice"
          className="mx-2 mb-2 flex items-center gap-2 rounded-md bg-hover py-1 ps-3 pe-1 text-xs text-fg-secondary sm:mx-3"
        >
          <IconCloudOff className="size-3.5 shrink-0 text-fg-tertiary" stroke={1.75} />
          <span className="min-w-0 flex-1">
            {snapshot.offline
              ? snapshot.instances.length > 0
                ? 'You’re offline. Showing the events loaded earlier; changes may be missing.'
                : 'You’re offline. Events for this period haven’t been loaded yet.'
              : 'Some events in this period couldn’t be loaded from the provider (offline). They’ll appear when you’re back online.'}
          </span>
          <Button variant="ghost" size="xs" onClick={() => void store.instances.refresh()}>
            Retry
          </Button>
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1 border-t border-border">
        {medium ? (
          <aside
            className="flex w-60 shrink-0 flex-col overflow-y-auto border-e border-border px-2 py-3"
            aria-label="Calendars"
          >
            {side}
          </aside>
        ) : null}
        <main className="flex min-w-0 flex-1 flex-col" aria-label={title}>
          {noCalendars ? (
            <Notice
              icon={<IconCalendarOff stroke={1.5} />}
              title="No calendar yet"
              data-testid="calendar-no-account"
            >
              <p>Connect an account that has a calendar.</p>
              <CalendarAccountButtons size="sm" className="mt-4 w-64" />
            </Notice>
          ) : view === 'month' ? (
            <MonthView
              days={days}
              month={range.active}
              events={grid}
              now={now}
              selectedKey={selectedKey}
              format={calendarFormat}
              onSelect={select}
              onChange={onChange}
              onCreate={onCreate}
              onShowDay={(day) => go({ view: 'day', date: dayKey(day) })}
            />
          ) : view === 'agenda' ? (
            <AgendaView
              days={days}
              events={grid}
              now={now}
              selectedKey={selectedKey}
              format={calendarFormat}
              onSelect={select}
            />
          ) : (
            <TimeGrid
              days={days}
              events={grid}
              now={now}
              selectedKey={selectedKey}
              format={calendarFormat}
              zoneLabel={zoneLabel(zone, Date.now())}
              secondaryZone={secondaryZoneColumn(settings.secondaryTimeZone, zone)}
              onSelect={select}
              onChange={onChange}
              onCreate={onCreate}
            />
          )}
        </main>
        {wide ? inspector : null}
      </div>
      {!wide ? (
        <Sheet open={selected !== undefined} onOpenChange={(open) => !open && select(null)}>
          <SheetContent side="right" className="w-full p-0 sm:max-w-sm" showCloseButton={false}>
            <SheetTitle className="sr-only">Event details</SheetTitle>
            {inspector}
          </SheetContent>
        </Sheet>
      ) : null}
      {!medium ? (
        <Sheet open={panelOpen} onOpenChange={setPanelOpen}>
          <SheetContent side="left" className="w-72 overflow-y-auto px-2 py-3">
            <SheetTitle className="sr-only">Calendars</SheetTitle>
            {side}
          </SheetContent>
        </Sheet>
      ) : null}
      {editor ? (
        <EventEditor
          open
          mode={editor.mode}
          initial={editor.draft}
          calendars={entries
            .filter((e) => e.writable)
            .map((e) => ({
              id: e.calendar.id,
              name: e.calendar.name,
              color: e.color,
              group: e.group,
              conferenceLabel: e.conferenceLabel,
            }))}
          recurrence={{
            presets: (startDate) => recurrencePresets(startDate),
            describe: (rule) => describeRule(rule),
            validate: (rule, draft) => validateRule(rule, seriesStartOf(draft, zone)),
            editable: editor.mode === 'create' || recurrenceEditable(editor.instance, detail.data),
            readOnlyText:
              editor.mode === 'edit' && editor.instance.recurring
                ? 'Repeats (change the rule in the provider’s calendar)'
                : null,
          }}
          suggest={async (q) =>
            (await suggestContactsAcross(q, 8)).map((s) => ({
              email: s.address,
              ...(s.name ? { name: s.name } : {}),
            }))
          }
          descriptionNotice={
            editor.mode === 'edit' && detail.data?.descriptionFormatted
              ? 'Editing replaces its formatting.'
              : null
          }
          conferenceNotice={
            byCalendar.get(editor.draft.calendarId)?.calendar.conferenceTypes[0] === 'teams'
              ? 'A Teams meeting can’t be removed later.'
              : null
          }
          onSubmit={(draft) => void saveEditor(draft)}
          onOpenChange={(open) => !open && setEditor(null)}
        />
      ) : null}
      <ChoiceDialog
        open={prompt !== null}
        title={prompt?.title ?? ''}
        description={prompt?.description ?? null}
        choices={prompt?.choices ?? []}
        layout={prompt?.layout ?? 'stack'}
        data-testid={prompt?.testId}
        onChoose={(choice) => answer(choice)}
        onCancel={() => answer(null)}
      />
      <GoToDateDialog
        open={goToOpen}
        initial={dayKey(anchor)}
        onClose={() => setGoToOpen(false)}
        onGo={(day) => {
          setGoToOpen(false);
          setAnchor(fromDayKey(day));
        }}
      />
    </div>
  );
}

function GoToDateDialog({
  open,
  initial,
  onClose,
  onGo,
}: {
  open: boolean;
  initial: string;
  onClose: () => void;
  onGo: (day: string) => void;
}) {
  const [value, setValue] = useState(initial);
  useEffect(() => {
    if (open) setValue(initial);
  }, [open, initial]);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-xs" data-testid="calendar-go-to-date">
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (/^\d{4}-\d{2}-\d{2}$/.test(value)) onGo(value);
          }}
        >
          <DialogHeader>
            <DialogTitle>Go to date</DialogTitle>
          </DialogHeader>
          <Input
            type="date"
            aria-label="Date"
            autoFocus
            value={value}
            onChange={(e) => setValue(e.currentTarget.value)}
          />
          <DialogFooter>
            <Button type="submit">Go</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function inspectorRecurrence(
  instance: CalendarInstance,
  detail: ReturnType<typeof useEventDetail>['data'],
  zone: string,
): string | null {
  if (!instance.recurring) return null;
  if (!instance.seriesEditable || detail?.seriesEditable === false)
    return 'Repeats (shown as the provider expands it)';
  if (!detail) return 'Repeats';
  const draft = draftOf(instance, detail, zone);
  return draft.recurrence ? describeRule(draft.recurrence) : 'Repeats';
}

function inspectorNotices(
  instance: CalendarInstance,
  detail: ReturnType<typeof useEventDetail>['data'],
  offline: boolean,
): string[] {
  const out: string[] = [];
  if (instance.pendingFields.length > 0 || instance.revision === 0) out.push('Saving…');
  if (detail?.event.providerDraft) out.push('Has changes not sent from Outlook');
  if (instance.readThrough)
    out.push(offline ? 'Loaded from the provider earlier' : 'Loaded from the provider');
  if (!instance.canEdit && !instance.busyOnly) out.push('Read-only');
  return out;
}

/** Hour labels of a second zone for the 24 rows of the display zone (today's offsets). */
function secondaryZoneColumn(secondary: string | null, zone: string) {
  if (!secondary || secondary === zone) return null;
  const now = Date.now();
  try {
    const offset = (tz: string) => {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
      }).formatToParts(now);
      const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
      return (
        Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute')) -
        Math.floor(now / 60_000) * 60_000
      );
    };
    const diff = offset(secondary) - offset(zone);
    const hour = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', hour: 'numeric' });
    return {
      label: zoneLabel(secondary, now),
      hours: Array.from({ length: 24 }, (_, h) => hour.format(h * 3_600_000 + diff + DAY_MS)),
    };
  } catch {
    return null;
  }
}
