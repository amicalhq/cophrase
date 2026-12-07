// SPDX-License-Identifier: AGPL-3.0-only

// Settings > Automations: the user's automations in the order they run (creation order), with
// on/off, mode, Run now and delete, and preset screens to add the common ones. The Daily brief has
// its own screen.
import {
  AI_COMMANDS,
  AutomationMode,
  RunAutomationResult,
  type Automation,
} from '@cophrase/contracts';
import { Badge, Button, buttonVariants, SkeletonRows, Switch, toast } from '@cophrase/ui';
import { IconBolt, IconPlayerPlay, IconPlus, IconSettings } from '@tabler/icons-react';
import { EmptyLine, FieldSelect, Row, RowDelete, Rows, Section } from '../parts.tsx';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useLabelPresets } from '../labels/page.tsx';
import { automationPresets, runAiCommand } from '../settings/api.ts';
import { useAppLabels, useAutomations } from '../settings/data.ts';
import { AiSetupNotice } from '../settings/gate.tsx';
import { useCapabilities } from '../../data.ts';
import { RuleBox } from '../compile/rule-box.tsx';
import { AutomationEditor, saveErrorText } from './editor.tsx';
import { MeetingPrepSetup } from './meeting-prep.tsx';
import { PresetForm } from './preset-form.tsx';
import { describeMode, describeSteps, describeTrigger, isDailyBrief } from './summary.ts';
import { asLink, useSettingsTarget } from '../../workspace/settings-links.ts';

const failed = (what: string) => (error: unknown) =>
  toast.error(what, { description: saveErrorText(error) });

function AutomationRow({
  automation,
  labelName,
}: {
  automation: Automation;
  labelName: (id: string) => string;
}) {
  const briefSettings = useSettingsTarget('daily-brief');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const update = (patch: object, what: string) => {
    setBusy(true);
    return runAiCommand(AI_COMMANDS.updateAutomation, { id: automation.id, ...patch })
      .catch(failed(what))
      .finally(() => setBusy(false));
  };
  // Meeting prep runs before each meeting; it has no "run now".
  const runnable =
    (automation.trigger.kind === 'schedule' &&
      automation.trigger.schedule.pattern.kind !== 'beforeEvent') ||
    automation.trigger.kind === 'manual';
  const changesMail = describeMode(automation) !== 'Runs by itself';
  const paused = automation.pausedReason !== null;
  return (
    <Row
      data-testid="automation-row"
      data-automation={automation.id}
      data-preset={automation.presetKey ?? ''}
      title={<span data-testid="automation-name">{automation.name}</span>}
      badges={
        paused ? (
          <Badge variant="warning" data-testid="automation-paused">
            Paused: hourly limit
          </Badge>
        ) : null
      }
      meta={`${describeTrigger(automation.trigger)}: ${describeSteps(automation.steps, labelName)}`}
      onOpen={() => setEditing((open) => !open)}
      openLabel={`Edit ${automation.name}`}
      openTestId="automation-edit"
      open={editing}
      below={<AutomationEditor automation={automation} onDone={() => setEditing(false)} />}
      actions={
        <>
          {runnable ? (
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={`Run ${automation.name} now`}
              title="Run now"
              data-testid="automation-run"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                runAiCommand(AI_COMMANDS.runAutomation, { id: automation.id })
                  .then((raw) => {
                    RunAutomationResult.parse(raw);
                    toast.success('Started');
                  })
                  .catch(failed('Couldn’t run the automation'))
                  .finally(() => setBusy(false));
              }}
            >
              <IconPlayerPlay stroke={1.75} />
            </Button>
          ) : null}
          {isDailyBrief(automation) ? (
            <Link
              {...asLink(briefSettings)}
              aria-label="Brief settings"
              title="Brief settings"
              className={buttonVariants({ size: 'icon-sm', variant: 'ghost' })}
            >
              <IconSettings stroke={1.75} />
            </Link>
          ) : null}
          <RowDelete
            ariaLabel={`Delete ${automation.name}`}
            title={`Delete “${automation.name}”?`}
            description="It stops running. What it already did stays, and Activity keeps its record."
            confirmLabel="Delete automation"
            onConfirm={() =>
              runAiCommand(AI_COMMANDS.deleteAutomation, { id: automation.id }).catch(
                (error: unknown) => {
                  failed('Couldn’t delete the automation')(error);
                  throw error;
                },
              )
            }
          />
        </>
      }
      trailing={
        <>
          {paused ? (
            <Button
              size="xs"
              variant="outline"
              data-testid="automation-resume"
              disabled={busy}
              onClick={() => void update({ enabled: true }, 'Couldn’t resume the automation')}
            >
              Resume
            </Button>
          ) : null}
          {changesMail && !isDailyBrief(automation) ? (
            <FieldSelect
              quiet
              aria-label={`${automation.name} mode`}
              data-testid="automation-mode"
              className="hidden sm:inline-flex"
              value={automation.mode}
              disabled={busy}
              onChange={(event) => {
                const mode = AutomationMode.safeParse(event.target.value);
                if (mode.success) void update({ mode: mode.data }, 'Couldn’t change the mode');
              }}
            >
              <option value="suggest">Suggests</option>
              <option value="auto">Acts by itself</option>
            </FieldSelect>
          ) : (
            <span className="hidden px-2 text-ui text-fg-tertiary sm:inline">
              {describeMode(automation)}
            </span>
          )}
          <Switch
            aria-label={`Turn ${automation.name} ${automation.enabled ? 'off' : 'on'}`}
            data-testid="automation-enabled"
            checked={automation.enabled && !paused}
            disabled={busy}
            onCheckedChange={(enabled) =>
              void update({ enabled }, 'Couldn’t change the automation')
            }
          />
        </>
      }
    />
  );
}

export function AutomationsPage() {
  const briefSettings = useSettingsTarget('daily-brief');
  const { automations, ready } = useAutomations();
  const { labels } = useAppLabels();
  const presets = useQuery({
    queryKey: ['ai', 'automation-presets'],
    queryFn: automationPresets,
    staleTime: 60_000,
  });
  const labelPresets = useLabelPresets();
  const [adding, setAdding] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const calendar = useCapabilities().data?.capabilities.calendar !== undefined;
  const labelName = (id: string) => labels.find((label) => label.id === id)?.name ?? 'a label';
  const hasBrief = automations.some(isDailyBrief);

  return (
    <>
      <AiSetupNotice />
      <Section
        title="Your automations"
        description="They run when mail arrives, when you send mail, or on a schedule, in this order. Changes to mail can wait for you."
        action={
          <Button
            size="sm"
            data-testid="automation-new"
            disabled={creating}
            onClick={() => setCreating(true)}
          >
            <IconPlus stroke={1.75} />
            New automation
          </Button>
        }
      >
        {creating ? (
          <div className="-mx-2 mb-2 rounded-md bg-hover/60 p-2">
            <AutomationEditor onDone={() => setCreating(false)} />
          </div>
        ) : null}
        {!ready ? (
          <SkeletonRows count={2} />
        ) : automations.length === 0 ? (
          creating ? null : (
            <EmptyLine
              data-testid="automations-empty"
              icon={<IconBolt stroke={1.5} />}
              title="No automations yet"
              action={
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="automation-new-empty"
                  onClick={() => setCreating(true)}
                >
                  <IconPlus aria-hidden />
                  New automation
                </Button>
              }
            >
              Describe one below or start from a preset.
            </EmptyLine>
          )
        ) : (
          <Rows>
            {automations.map((automation) => (
              <AutomationRow key={automation.id} automation={automation} labelName={labelName} />
            ))}
          </Rows>
        )}
      </Section>

      <Section
        title="Describe one"
        description="Say what should happen in a sentence. AI drafts it for you to review; nothing is saved until you do."
      >
        <RuleBox />
      </Section>

      <Section title="Presets">
        {presets.isError ? (
          <p role="alert" className="text-ui text-destructive" data-testid="presets-error">
            Couldn’t load the presets.
          </p>
        ) : !presets.data ? (
          <SkeletonRows count={2} />
        ) : (
          <Rows>
            {presets.data.presets.map((preset) => {
              const open = adding === preset.key;
              return (
                <Row
                  key={preset.key}
                  data-testid={open ? undefined : 'automation-preset'}
                  data-preset={preset.key}
                  title={preset.name}
                  meta={preset.description}
                  open={open}
                  below={
                    preset.key === 'meeting_prep' ? (
                      <MeetingPrepSetup
                        preset={preset}
                        calendar={calendar}
                        onDone={() => setAdding(null)}
                      />
                    ) : (
                      <PresetForm
                        preset={preset}
                        labels={labels}
                        labelPresets={labelPresets.data ?? []}
                        onDone={() => setAdding(null)}
                      />
                    )
                  }
                  trailing={
                    open ? null : preset.key === 'daily_brief' ? (
                      <Link
                        {...asLink(briefSettings)}
                        data-testid="preset-daily-brief"
                        className={buttonVariants({ size: 'xs', variant: 'outline' })}
                      >
                        {hasBrief ? 'Edit' : 'Set up'}
                      </Link>
                    ) : (
                      <Button
                        size="xs"
                        variant="outline"
                        data-testid="preset-setup"
                        disabled={adding !== null}
                        onClick={() => setAdding(preset.key)}
                      >
                        Set up
                      </Button>
                    )
                  }
                />
              );
            })}
          </Rows>
        )}
      </Section>
    </>
  );
}
