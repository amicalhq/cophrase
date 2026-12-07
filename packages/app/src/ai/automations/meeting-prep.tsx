// SPDX-License-Identifier: AGPL-3.0-only

// Meeting prep: the preset's set-up form (how many minutes before, how many other people, on
// now) with what can be missed, and the event line a meeting-prep brief shows in Briefs.
import { meetingPrepFormOf, meetingPrepPayload, type MeetingPrepForm } from '@cophrase/client';
import { AI_COMMANDS, type AiBrief, type AutomationPresetInfo } from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import { Button, Input, Switch } from '@cophrase/ui';
import { EditorActions, EditorForm, Properties, PropertyRow, SaveButton } from '../parts.tsx';
import { IconCalendarEvent } from '@tabler/icons-react';
import { useNavigate } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { openEvent } from '../../notifications/web-notifier.tsx';
import { runAiCommand } from '../settings/api.ts';
import { saveErrorText } from './editor.tsx';
import { MeetingPrepNotes } from './trigger-editor.tsx';

export function MeetingPrepSetup({
  preset,
  calendar,
  onDone,
}: {
  preset: AutomationPresetInfo;
  /** The server has the calendar module. */
  calendar: boolean;
  onDone: () => void;
}) {
  const ids = useId();
  const [form, setForm] = useState<MeetingPrepForm>(() => meetingPrepFormOf(preset));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      await runAiCommand(
        AI_COMMANDS.createAutomation,
        meetingPrepPayload(preset, form, newId('rul')),
      );
      onDone();
    } catch (failure) {
      setError(saveErrorText(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <EditorForm
      data-testid="meeting-prep-form"
      className="gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void create();
      }}
    >
      {calendar ? null : (
        <p className="text-ui text-fg-secondary" data-testid="meeting-prep-no-calendar">
          Meeting prep needs the calendar, which this server doesn’t offer.
        </p>
      )}
      <Properties>
        <PropertyRow label="When" align="start">
          <div className="flex flex-wrap items-center gap-2 text-ui text-fg-secondary">
            <Input
              id={`${ids}-minutes`}
              type="number"
              min={5}
              max={240}
              aria-label="Minutes before"
              data-testid="meeting-prep-minutes"
              className="w-20"
              value={form.minutesBefore}
              onChange={(event) => setForm({ ...form, minutesBefore: Number(event.target.value) })}
            />
            minutes before meetings with at least
            <Input
              type="number"
              min={1}
              max={50}
              aria-label="Other attendees"
              data-testid="meeting-prep-attendees"
              className="w-20"
              value={form.minAttendees}
              onChange={(event) => setForm({ ...form, minAttendees: Number(event.target.value) })}
            />
            other people
          </div>
          <MeetingPrepNotes />
        </PropertyRow>
        <PropertyRow label="Turn on now" htmlFor={`${ids}-enabled`}>
          <Switch
            id={`${ids}-enabled`}
            data-testid="meeting-prep-enabled"
            checked={form.enabled}
            onCheckedChange={(enabled) => setForm({ ...form, enabled })}
          />
        </PropertyRow>
      </Properties>
      {error ? (
        <p role="alert" data-testid="meeting-prep-error" className="text-ui text-destructive">
          {error}
        </p>
      ) : null}
      <EditorActions>
        <SaveButton disabled={busy || !calendar} data-testid="meeting-prep-create">
          Add automation
        </SaveButton>
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </EditorActions>
    </EditorForm>
  );
}

const eventTime = new Intl.DateTimeFormat(undefined, {
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

/** A meeting-prep brief's meeting, with a way to open it in the calendar. */
export function MeetingPrepEvent({ brief }: { brief: AiBrief }) {
  const navigate = useNavigate();
  const ref = brief.eventRef;
  if (brief.kind !== 'meeting_prep' || !ref) return null;
  const start = new Date(ref.start);
  const date = new Intl.DateTimeFormat('en-CA').format(start);
  return (
    <div
      data-testid="brief-event"
      className="flex flex-wrap items-center gap-2 rounded-md bg-hover px-3 py-2 text-sm text-fg-secondary"
    >
      <IconCalendarEvent aria-hidden className="size-4 text-fg-tertiary" />
      <span>Prep for the meeting at {eventTime.format(start)}</span>
      <Button
        size="xs"
        variant="outline"
        data-testid="brief-event-open"
        onClick={() => openEvent(navigate, { instanceKey: ref.instanceKey, date })}
      >
        Open in calendar
      </Button>
    </div>
  );
}
