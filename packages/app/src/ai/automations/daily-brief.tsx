// SPDX-License-Identifier: AGPL-3.0-only

// Settings > Daily brief: when it arrives (time and days) and what it includes. Saving writes one
// automation with a schedule and a brief step; there is no skill for the user to make.
import { AI_COMMANDS, type Automation, type Weekday } from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import {
  Button,
  buttonVariants,
  Card,
  CardRow,
  Input,
  SkeletonRows,
  Switch,
  ToggleGroup,
  ToggleGroupItem,
  toast,
  SettingsSection,
} from '@cophrase/ui';
import { Link } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { EditorActions, EditorForm, SaveButton } from '../parts.tsx';
import { describeAiError, runAiCommand } from '../settings/api.ts';
import { useAutomations } from '../settings/data.ts';
import { AiSetupNotice } from '../settings/gate.tsx';
import {
  briefAutomationFields,
  briefFormOf,
  DEFAULT_BRIEF_FORM,
  isDailyBrief,
  WEEKDAYS,
  type DailyBriefForm,
} from './summary.ts';

function BriefForm({ existing }: { existing: Automation | undefined }) {
  const ids = useId();
  const [form, setForm] = useState<DailyBriefForm>(
    existing ? briefFormOf(existing) : DEFAULT_BRIEF_FORM,
  );
  const [enabled, setEnabled] = useState(existing?.enabled ?? true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid =
    /^\d{2}:\d{2}$/.test(form.at) &&
    form.days.length > 0 &&
    (form.include.mail || form.include.calendar);

  const save = async () => {
    if (!valid) return;
    setBusy(true);
    setError(null);
    try {
      const fields = briefAutomationFields(form);
      if (existing) {
        await runAiCommand(AI_COMMANDS.updateAutomation, {
          id: existing.id,
          enabled,
          trigger: fields.trigger,
          steps: fields.steps,
        });
        toast.success('Daily brief saved');
      } else {
        await runAiCommand(AI_COMMANDS.createAutomation, {
          id: newId('rul'),
          name: 'Daily brief',
          enabled,
          presetKey: 'daily_brief',
          ...fields,
        });
        toast.success('Daily brief is on');
      }
    } catch (failure) {
      setError(describeAiError(failure));
    } finally {
      setBusy(false);
    }
  };

  const runNow = async () => {
    if (!existing) return;
    try {
      await runAiCommand(AI_COMMANDS.runAutomation, { id: existing.id });
      toast.success('Writing your brief', { description: 'It appears in Briefs when it’s ready.' });
    } catch (failure) {
      toast.error('Couldn’t run the brief', { description: describeAiError(failure) });
    }
  };

  return (
    <EditorForm
      data-testid="brief-form"
      className="gap-stack"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <SettingsSection
        title="Daily brief"
        description="A short summary of what needs you, delivered to Briefs with a notification."
      >
        <Card>
          <CardRow label="Send me a brief" htmlFor={`${ids}-enabled`}>
            <Switch
              id={`${ids}-enabled`}
              data-testid="brief-enabled"
              checked={enabled}
              onCheckedChange={setEnabled}
            />
          </CardRow>
          <CardRow
            label="Time"
            htmlFor={`${ids}-time`}
            description="In your time zone. If the app is closed then, it’s written when it opens."
          >
            <Input
              id={`${ids}-time`}
              data-testid="brief-time"
              type="time"
              className="w-32"
              value={form.at}
              onChange={(event) => setForm({ ...form, at: event.target.value })}
            />
          </CardRow>
          <CardRow label="Days">
            <ToggleGroup
              multiple
              aria-label="Days"
              data-testid="brief-days"
              variant="outline"
              size="sm"
              spacing={0}
              value={form.days}
              onValueChange={(value: string[]) =>
                setForm({
                  ...form,
                  days: WEEKDAYS.map((d) => d.key).filter((d) => value.includes(d)),
                })
              }
            >
              {WEEKDAYS.map((day) => (
                <ToggleGroupItem
                  key={day.key}
                  value={day.key satisfies Weekday}
                  aria-label={day.long}
                  className="px-2"
                >
                  {day.short}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </CardRow>
          <CardRow label="New mail" description="Since the last brief" htmlFor={`${ids}-mail`}>
            <Switch
              id={`${ids}-mail`}
              data-testid="brief-include-mail"
              checked={form.include.mail}
              onCheckedChange={(mail) => setForm({ ...form, include: { ...form.include, mail } })}
            />
          </CardRow>
          <CardRow label="Today’s calendar" htmlFor={`${ids}-calendar`}>
            <Switch
              id={`${ids}-calendar`}
              data-testid="brief-include-calendar"
              checked={form.include.calendar}
              onCheckedChange={(calendar) =>
                setForm({ ...form, include: { ...form.include, calendar } })
              }
            />
          </CardRow>
        </Card>
      </SettingsSection>
      {error ? (
        <p role="alert" data-testid="brief-error" className="text-ui text-destructive">
          {error}
        </p>
      ) : null}
      <EditorActions>
        <SaveButton disabled={busy || !valid} data-testid="brief-save">
          {existing ? 'Save' : 'Turn on the daily brief'}
        </SaveButton>
        {existing ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="brief-run"
            onClick={() => void runNow()}
          >
            Write one now
          </Button>
        ) : null}
        <Link
          to="/briefs"
          className={buttonVariants({ size: 'sm', variant: 'ghost', className: 'ms-auto' })}
        >
          Open Briefs
        </Link>
      </EditorActions>
    </EditorForm>
  );
}

export function DailyBriefPage() {
  const { automations, ready } = useAutomations();
  const existing = automations.find(isDailyBrief);
  return (
    <>
      <AiSetupNotice />
      {!ready ? (
        <SkeletonRows count={3} />
      ) : (
        <BriefForm key={existing?.id ?? 'new'} existing={existing} />
      )}
    </>
  );
}
