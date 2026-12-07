// SPDX-License-Identifier: AGPL-3.0-only

// Create and edit an event in one dialog: title first (Enter saves), then time, all day, repeat,
// guests (with contact suggestions), video call, location, calendar and description.
// ⌘/Ctrl+Enter saves from any field; Escape cancels.
import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import {
  RecipientField,
  type Recipient,
  type RecipientSuggestion,
} from '../composer/recipient-field.tsx';
import { Button } from '../ui/button.tsx';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog.tsx';
import { Input } from '../ui/input.tsx';
import { Kbd } from '../ui/kbd.tsx';
import { Switch } from '../ui/switch.tsx';
import { Textarea } from '../ui/textarea.tsx';
import { eventColor } from './colors.ts';
import { NativeSelect } from './native-select.tsx';
import {
  RecurrenceField,
  type RecurrencePresetValue,
  type RecurrenceRuleValue,
} from './recurrence-field.tsx';

export interface EventDraft {
  title: string;
  allDay: boolean;
  /** `YYYY-MM-DD` */
  startDate: string;
  /** `HH:MM` */
  startTime: string;
  endDate: string;
  endTime: string;
  calendarId: string;
  location: string;
  description: string;
  attendees: Recipient[];
  conference: boolean;
  recurrence: RecurrenceRuleValue | null;
}

export interface EventEditorCalendar {
  id: string;
  name: string;
  color: string;
  /** Account label for grouping ("Work"). */
  group: string;
  /** "Google Meet", "Microsoft Teams"; null when the calendar cannot add one. */
  conferenceLabel: string | null;
}

export interface EventEditorProps {
  open: boolean;
  mode: 'create' | 'edit';
  initial: EventDraft;
  calendars: readonly EventEditorCalendar[];
  recurrence: {
    presets: (startDate: string) => readonly RecurrencePresetValue[];
    describe: (rule: RecurrenceRuleValue) => string;
    validate: (rule: RecurrenceRuleValue, draft: EventDraft) => string | null;
    /** False when the series' rule cannot be edited here. */
    editable: boolean;
    readOnlyText?: string | null;
  };
  /** Contact suggestions for guests. */
  suggest?: (query: string) => Promise<readonly RecipientSuggestion[]>;
  /** Shown under the description ("Editing replaces its formatting"). */
  descriptionNotice?: string | null;
  /** Shown under the video-call switch ("A Teams meeting cannot be removed later"). */
  conferenceNotice?: string | null;
  error?: string | null;
  onSubmit: (draft: EventDraft) => void;
  onOpenChange: (open: boolean) => void;
}

/** The save shortcut as shown on the Save button. */
function saveKey(): string {
  const platform = typeof navigator === 'undefined' ? '' : navigator.platform;
  return /Mac|iPhone|iPad/.test(platform) ? '⌘↵' : 'Ctrl ↵';
}

/** Problems that keep Save off. */
export function draftProblem(draft: EventDraft): string | null {
  if (!draft.startDate || !draft.endDate) return 'Enter a date';
  if (draft.allDay) return draft.endDate < draft.startDate ? 'The end is before the start' : null;
  if (!draft.startTime || !draft.endTime) return 'Enter a time';
  const start = `${draft.startDate}T${draft.startTime}`;
  const end = `${draft.endDate}T${draft.endTime}`;
  return end <= start ? 'The end must be after the start' : null;
}

/** Inputs inside property rows: no box until hover or focus. */
const QUIET =
  'border-transparent bg-transparent text-ui shadow-none hover:border-transparent hover:bg-hover focus-visible:bg-transparent dark:border-transparent dark:bg-transparent dark:hover:bg-hover md:text-ui';

/** One property row: the label in tertiary on the left, the value inline beside it. */
function Field({
  label,
  children,
  htmlFor,
}: {
  label: string;
  children: React.ReactNode;
  htmlFor?: string;
}) {
  return (
    <div className="flex min-h-control items-start gap-2">
      <label
        htmlFor={htmlFor}
        className="flex h-control w-22 shrink-0 items-center text-xs text-fg-tertiary"
      >
        {label}
      </label>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

export function EventEditor({
  open,
  mode,
  initial,
  calendars,
  recurrence,
  suggest,
  descriptionNotice,
  conferenceNotice,
  error,
  onSubmit,
  onOpenChange,
}: EventEditorProps) {
  const id = React.useId();
  const [draft, setDraft] = React.useState(initial);
  React.useEffect(() => {
    if (open) setDraft(initial);
    // Reset when (re)opened with a new draft only.
  }, [open, initial]);
  const update = (patch: Partial<EventDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const calendar = calendars.find((c) => c.id === draft.calendarId);
  const problem =
    draftProblem(draft) ?? (draft.recurrence ? recurrence.validate(draft.recurrence, draft) : null);
  const latest = React.useRef({ draft, problem });
  latest.current = { draft, problem };
  const submit = () => {
    if (latest.current.problem) return;
    onSubmit(latest.current.draft);
  };

  const groups = [...new Set(calendars.map((c) => c.group))];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-svh gap-0 overflow-y-auto p-0 sm:max-w-lg"
        data-testid="event-editor"
      >
        <form
          className="flex flex-col"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              // Fields that commit on blur (a typed guest address) commit first, then save.
              (document.activeElement as HTMLElement | null)?.blur();
              setTimeout(submit, 0);
            }
          }}
        >
          <DialogHeader className="px-5 pt-4">
            <DialogTitle className="text-xs font-medium text-fg-tertiary">
              {mode === 'create' ? 'New event' : 'Edit event'}
            </DialogTitle>
          </DialogHeader>
          <div className="flex items-center gap-2.5 px-5 pt-1 pb-3">
            <span
              aria-hidden
              className={cn(
                'h-5 w-1 shrink-0 rounded-full',
                eventColor(calendar?.color ?? 'blue').solid,
              )}
            />
            <input
              aria-label="Title"
              placeholder="Add title"
              autoFocus
              className="h-9 min-w-0 flex-1 bg-transparent text-lg font-semibold text-fg outline-none placeholder:text-fg-faint"
              value={draft.title}
              onChange={(e) => update({ title: e.currentTarget.value })}
            />
          </div>
          <div className="flex flex-col gap-0.5 px-5 pb-3">
            <Field label="Starts" htmlFor={`${id}-start-date`}>
              <div className="flex flex-wrap gap-1">
                <Input
                  id={`${id}-start-date`}
                  type="date"
                  aria-label="Start date"
                  className={cn(QUIET, 'w-34')}
                  value={draft.startDate}
                  onChange={(e) => {
                    const startDate = e.currentTarget.value;
                    // Keep the length: move the end by as many days as the start moved.
                    const shift = Date.parse(startDate) - Date.parse(draft.startDate);
                    const endDate = Number.isFinite(shift)
                      ? new Date(Date.parse(draft.endDate) + shift).toISOString().slice(0, 10)
                      : draft.endDate;
                    update({ startDate, endDate });
                  }}
                />
                {!draft.allDay ? (
                  <Input
                    type="time"
                    aria-label="Start time"
                    className={cn(QUIET, 'w-30')}
                    step={300}
                    value={draft.startTime}
                    onChange={(e) => update({ startTime: e.currentTarget.value })}
                  />
                ) : null}
              </div>
            </Field>
            <Field label="Ends" htmlFor={`${id}-end-date`}>
              <div className="flex flex-wrap gap-1">
                <Input
                  id={`${id}-end-date`}
                  type="date"
                  aria-label="End date"
                  className={cn(QUIET, 'w-34')}
                  value={draft.endDate}
                  onChange={(e) => update({ endDate: e.currentTarget.value })}
                />
                {!draft.allDay ? (
                  <Input
                    type="time"
                    aria-label="End time"
                    className={cn(QUIET, 'w-30')}
                    step={300}
                    value={draft.endTime}
                    onChange={(e) => update({ endTime: e.currentTarget.value })}
                  />
                ) : null}
              </div>
            </Field>
            <Field label="All day">
              <div className="flex h-control items-center px-2">
                <Switch
                  aria-label="All day"
                  checked={draft.allDay}
                  onCheckedChange={(allDay) => update({ allDay })}
                />
              </div>
            </Field>
            <Field label="Repeat">
              <RecurrenceField
                value={draft.recurrence}
                startDate={draft.startDate}
                presets={recurrence.presets(draft.startDate)}
                describe={recurrence.describe}
                validate={(rule) => recurrence.validate(rule, draft)}
                editable={recurrence.editable}
                readOnlyText={recurrence.readOnlyText ?? null}
                onChange={(rule) => update({ recurrence: rule })}
              />
            </Field>
            {/* The guest field brings its own label; it lines up with the label column here. */}
            <div className="[&>div]:min-h-control [&>div]:gap-2 [&>div]:border-b-0 [&>div]:px-0 [&>div]:py-1 [&>div>label]:w-22 [&>div>label]:pt-0.5 [&>div>label]:text-xs [&>div>div]:ps-2">
              <RecipientField
                label="Guests"
                value={draft.attendees}
                onChange={(attendees) => update({ attendees })}
                {...(suggest ? { suggest } : {})}
                data-testid="event-guests"
              />
            </div>
            {/* A video call is added when the event is created (changes cannot add or remove one). */}
            {mode === 'create' && calendar?.conferenceLabel ? (
              <Field label="Video call">
                <div className="flex h-control items-center gap-2 px-2">
                  <Switch
                    aria-label={`Add ${calendar.conferenceLabel}`}
                    checked={draft.conference}
                    onCheckedChange={(conference) => update({ conference })}
                  />
                  <span className="text-ui text-fg-secondary">{calendar.conferenceLabel}</span>
                </div>
                {conferenceNotice ? (
                  <p className="px-2 pb-1 text-xs text-fg-tertiary">{conferenceNotice}</p>
                ) : null}
              </Field>
            ) : null}
            <Field label="Location" htmlFor={`${id}-location`}>
              <Input
                id={`${id}-location`}
                placeholder="Add location"
                className={QUIET}
                value={draft.location}
                onChange={(e) => update({ location: e.currentTarget.value })}
              />
            </Field>
            <Field label="Calendar" htmlFor={`${id}-calendar`}>
              <NativeSelect
                id={`${id}-calendar`}
                variant="quiet"
                className="w-full"
                value={draft.calendarId}
                disabled={mode === 'edit'}
                onChange={(e) => update({ calendarId: e.currentTarget.value })}
              >
                {groups.map((group) => (
                  <optgroup key={group} label={group}>
                    {calendars
                      .filter((c) => c.group === group)
                      .map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                  </optgroup>
                ))}
              </NativeSelect>
            </Field>
            <Field label="Description" htmlFor={`${id}-description`}>
              <Textarea
                id={`${id}-description`}
                placeholder="Add description"
                rows={3}
                className={cn(QUIET, 'min-h-16 resize-none')}
                value={draft.description}
                onChange={(e) => update({ description: e.currentTarget.value })}
              />
              {descriptionNotice ? (
                <p className="px-2 pt-1 text-xs text-fg-tertiary">{descriptionNotice}</p>
              ) : null}
            </Field>
          </div>
          <DialogFooter className="items-center border-t border-border px-5 py-3 sm:items-center">
            {error || problem ? (
              <p role="alert" className="me-auto text-xs text-destructive">
                {error ?? problem}
              </p>
            ) : null}
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={problem !== null}>
              Save
              <Kbd aria-hidden>{saveKey()}</Kbd>
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
