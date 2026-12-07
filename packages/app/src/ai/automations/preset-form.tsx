// SPDX-License-Identifier: AGPL-3.0-only

// Preset screens: auto-archive, follow-up nudge and auto-drafts. Each writes an ordinary automation
// (`presetKey` set) with only fields the full editor shows too: name, on/off, trigger,
// conditions, steps and mode. The label the automation needs is the user's pick (auto-archive) or
// a label made from a label preset (Expects reply, Needs reply) when the user has none yet.
import {
  AI_COMMANDS,
  MAIL_COMMANDS,
  type AutomationMode,
  type AutomationPresetInfo,
  type Label,
  type LabelPreset,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import { Button, Switch } from '@cophrase/ui';
import {
  EditorActions,
  EditorForm,
  FieldSelect,
  Properties,
  PropertyRow,
  SaveButton,
} from '../parts.tsx';
import { useId, useState } from 'react';
import { describeAiError, runAiCommand } from '../settings/api.ts';

/** The user's label that was made from a label preset (same AI instruction), if any. */
export function findLabelForPreset(
  labels: readonly Label[],
  preset: Pick<LabelPreset, 'definition'>,
): Label | undefined {
  const wanted = preset.definition;
  if (wanted.kind !== 'ai') return undefined;
  return labels.find(
    (label) =>
      label.ownerType !== 'organization' &&
      label.definition?.kind === 'ai' &&
      label.definition.instruction === wanted.instruction,
  );
}

const LABEL_PRESET_KEY = { expects_reply: 'expects_reply', needs_reply: 'needs_reply' } as const;

export function PresetForm({
  preset,
  labels,
  labelPresets,
  onDone,
}: {
  preset: AutomationPresetInfo;
  /** App labels the user can use. */
  labels: readonly Label[];
  labelPresets: readonly LabelPreset[];
  onDone: () => void;
}) {
  const ids = useId();
  const [labelId, setLabelId] = useState('');
  const [mode, setMode] = useState<AutomationMode>(preset.mode);
  const [enabled, setEnabled] = useState(preset.enabled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const needed = preset.labelPreset
    ? labelPresets.find((p) => p.key === LABEL_PRESET_KEY[preset.labelPreset!])
    : undefined;
  const existing = needed ? findLabelForPreset(labels, needed) : undefined;
  const ready = preset.picksLabel
    ? labelId !== ''
    : preset.labelPreset
      ? needed !== undefined
      : true;

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      let useLabel: string | undefined = preset.picksLabel ? labelId : existing?.id;
      if (!useLabel && needed) {
        useLabel = newId('lbl');
        await runAiCommand(MAIL_COMMANDS.createLabel, {
          id: useLabel,
          name: needed.name,
          definition: needed.definition,
        });
      }
      await runAiCommand(AI_COMMANDS.createAutomation, {
        id: newId('rul'),
        name: preset.name,
        enabled,
        trigger: preset.trigger,
        conditions: [
          ...(useLabel
            ? [{ kind: 'label' as const, labelId: useLabel as Id<'lbl'>, negated: false }]
            : []),
          ...preset.conditions.filter((condition) => condition.kind !== 'label'),
        ],
        steps: preset.steps,
        mode,
        presetKey: preset.key,
      });
      onDone();
    } catch (failure) {
      setError(describeAiError(failure));
    } finally {
      setBusy(false);
    }
  };

  const changesMail = preset.steps.some(
    (step) => step.kind !== 'notify' && !(step.kind === 'runSkill' && step.skillKey === 'brief'),
  );
  // Draft replies are created only when the user accepts, so a mode makes no sense for them.
  const draftsOnly = preset.steps.every(
    (step) => step.kind === 'runSkill' && step.skillKey === 'draft_reply',
  );

  return (
    <EditorForm
      data-testid="preset-form"
      data-preset={preset.key}
      className="gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void create();
      }}
    >
      <Properties>
        {preset.picksLabel ? (
          <PropertyRow label="Mail with label" htmlFor={`${ids}-label`}>
            <FieldSelect
              id={`${ids}-label`}
              data-testid="preset-label"
              className="sm:w-72"
              value={labelId}
              onChange={(event) => setLabelId(event.target.value)}
            >
              <option value="">Choose a label</option>
              {labels.map((label) => (
                <option key={label.id} value={label.id}>
                  {label.name}
                </option>
              ))}
            </FieldSelect>
            {labels.length === 0 ? (
              <p className="text-xs text-fg-tertiary" data-testid="preset-no-labels">
                You have no labels yet. Make one in Labels first.
              </p>
            ) : null}
          </PropertyRow>
        ) : preset.labelPreset && needed ? (
          <PropertyRow label="Label">
            <p className="text-ui text-fg-secondary" data-testid="preset-uses-label">
              Uses “{needed.name}”{existing ? '' : ', which is added for you'}.
            </p>
          </PropertyRow>
        ) : null}
        {changesMail && !draftsOnly ? (
          <PropertyRow label="When it matches" htmlFor={`${ids}-mode`}>
            <FieldSelect
              id={`${ids}-mode`}
              data-testid="preset-mode"
              className="sm:w-72"
              value={mode}
              onChange={(event) => setMode(event.target.value as AutomationMode)}
            >
              <option value="suggest">Suggest it and let me decide</option>
              <option value="auto">Do it by itself</option>
            </FieldSelect>
          </PropertyRow>
        ) : null}
        <PropertyRow label="Turn on now" htmlFor={`${ids}-enabled`}>
          <Switch
            id={`${ids}-enabled`}
            data-testid="preset-enabled"
            checked={enabled}
            onCheckedChange={setEnabled}
          />
        </PropertyRow>
      </Properties>
      {error ? (
        <p role="alert" data-testid="preset-error" className="text-ui text-destructive">
          {error}
        </p>
      ) : null}
      <EditorActions>
        <SaveButton disabled={busy || !ready} data-testid="preset-create">
          Add automation
        </SaveButton>
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </EditorActions>
    </EditorForm>
  );
}
