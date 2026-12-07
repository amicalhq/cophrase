// SPDX-License-Identifier: AGPL-3.0-only

// The full automation editor: name, trigger, conditions (mail triggers), steps, mode and on/off.
// It opens any automation, including those made by the preset screens and the Daily brief, and a
// save writes only what changed (opening and saving unchanged writes nothing). A draft compiled
// from a sentence opens here too, with the labels it will create; saving creates those labels
// first, then the automation. New automations suggest by default.
import {
  automationErrorText,
  automationFieldsOf,
  automationUpdate,
  compiledSaveCommands,
  type AutomationFields,
} from '@cophrase/client';
import {
  AI_COMMANDS,
  CreateAutomationPayload,
  MAIL_COMMANDS,
  type Automation,
  type AutomationMode,
  type CompiledNewLabel,
  type MessageCondition,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import { Button, InlineNotice, Input, Switch, toast } from '@cophrase/ui';
import { IconPlus, IconX } from '@tabler/icons-react';
import {
  EditorActions,
  EditorForm,
  FieldSelect,
  Properties,
  PropertyRow,
  SaveButton,
  TitleInput,
} from '../parts.tsx';
import { useId, useRef, useState } from 'react';
import { useCapabilities } from '../../data.ts';
import { useLabels } from '../../mail/hooks.ts';
import { ConditionsEditor } from '../labels/conditions-editor.tsx';
import {
  describeCondition,
  toConditions,
  toDraft,
  type ConditionDraft,
} from '../labels/conditions.ts';
import { describeAiError, runAiCommand } from '../settings/api.ts';
import { refusalInfo } from '../../command-error.ts';
import { useAppLabels } from '../settings/data.ts';
import { useWebhooks } from '../settings/memory-webhook-data.ts';
import { useSkills } from '../skills/data.ts';
import { StepsEditor, type LabelChoice } from './steps-editor.tsx';
import { TriggerEditor } from './trigger-editor.tsx';

const NEW_FIELDS: AutomationFields = {
  name: '',
  enabled: true,
  trigger: { kind: 'mail.received' },
  conditions: [],
  steps: [{ kind: 'archive' }],
  mode: 'suggest',
};

function isMailTrigger(fields: AutomationFields): boolean {
  return fields.trigger.kind === 'mail.received' || fields.trigger.kind === 'mail.sent';
}

export function saveErrorText(error: unknown): string {
  const { code, reason } = refusalInfo(error);
  return automationErrorText(reason, code) ?? describeAiError(error);
}

export function AutomationEditor({
  automation,
  draft,
  newLabels = [],
  notes = [],
  onDone,
}: {
  /** The automation to edit; a new one when absent. */
  automation?: Automation | undefined;
  /** A compiled draft to start from (new automations only). */
  draft?: AutomationFields | undefined;
  newLabels?: readonly CompiledNewLabel[];
  notes?: readonly string[];
  onDone: (saved: boolean) => void;
}) {
  const ids = useId();
  // The automation as it was when the editor opened: the save is diffed against it and sends its
  // revision, so a change made elsewhere meanwhile is refused instead of overwritten.
  const [base, setBase] = useState<Automation | undefined>(() => automation);
  const [fields, setFields] = useState<AutomationFields>(() =>
    automation ? automationFieldsOf(automation) : (draft ?? NEW_FIELDS),
  );
  const stale =
    base !== undefined && automation !== undefined && automation.revision !== base.revision;
  // Labels a compiled draft's earlier, failed save already created (never created twice), and the
  // id a retry reuses.
  const createdLabels = useRef(new Set<string>());
  const newRuleId = useRef(newId('rul'));
  // Non-label conditions are edited as drafts; untouched, the stored ones are kept as they are.
  const [drafts, setDrafts] = useState<ConditionDraft[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const calendar = useCapabilities().data?.capabilities.calendar !== undefined;
  const { labels: appLabels } = useAppLabels();
  const providerLabels = useLabels();
  const { custom: skills } = useSkills();
  const { webhooks } = useWebhooks();

  const set = (patch: Partial<AutomationFields>) => {
    setError(null);
    setFields((current) => ({ ...current, ...patch }));
  };

  const pending: LabelChoice[] = newLabels.map((l) => ({
    id: l.tempId,
    name: l.name,
    pending: true,
  }));
  const stepLabels: LabelChoice[] = [
    ...pending,
    ...appLabels
      .filter((l) => l.ownerType !== 'organization')
      .map((l) => ({ id: l.id, name: l.name })),
  ];
  const conditionLabels: LabelChoice[] = [
    ...stepLabels,
    ...providerLabels.filter((l) => l.type === 'user').map((l) => ({ id: l.id, name: l.name })),
  ];
  const labelConditions = fields.conditions.filter(
    (c): c is Extract<MessageCondition, { kind: 'label' }> => c.kind === 'label',
  );
  const otherConditions = fields.conditions.filter((c) => c.kind !== 'label');

  /** The fields to save, or why they can't be saved yet. */
  const finalFields = (): { ok: true; fields: AutomationFields } | { ok: false; error: string } => {
    if (fields.name.trim() === '') return { ok: false, error: 'Give the automation a name.' };
    let conditions = fields.conditions;
    if (fields.steps.some((step) => step.kind === 'snooze' && (step.forMinutes ?? 15) < 15))
      return { ok: false, error: 'Snooze for at least 15 minutes.' };
    if (!isMailTrigger(fields)) conditions = base && !drafts ? fields.conditions : [];
    else if (drafts) {
      const others =
        drafts.length === 0 ? { ok: true as const, conditions: [] } : toConditions(drafts);
      if (!others.ok) return others;
      conditions = [...labelConditions, ...others.conditions];
    }
    return { ok: true, fields: { ...fields, name: fields.name.trim(), conditions } };
  };

  const save = async () => {
    const result = finalFields();
    if (!result.ok) return setError(result.error);
    setBusy(true);
    setError(null);
    try {
      const check = CreateAutomationPayload.safeParse({ ...result.fields, id: newRuleId.current });
      if (!check.success) {
        setError('Check the trigger and steps.');
        return;
      }
      if (base) {
        const update = automationUpdate(base, result.fields);
        if (update) await runAiCommand(AI_COMMANDS.updateAutomation, update);
        toast.success(update ? 'Saved' : 'No changes');
      } else {
        const commands = compiledSaveCommands(
          { draft: result.fields, newLabels: [...newLabels] },
          newRuleId.current,
          createdLabels.current,
        );
        for (const command of commands) {
          await runAiCommand(command.type, command.payload as object);
          if (command.type === MAIL_COMMANDS.createLabel)
            createdLabels.current.add((command.payload as { id: string }).id);
        }
        toast.success('Automation added');
      }
      onDone(true);
    } catch (failure) {
      setError(saveErrorText(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <EditorForm
      data-testid="automation-editor"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      {stale ? (
        <InlineNotice
          data-testid="automation-stale"
          action={
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="automation-reload"
              onClick={() => {
                setBase(automation);
                setFields(automationFieldsOf(automation));
                setDrafts(null);
                setError(null);
              }}
            >
              Reload
            </Button>
          }
        >
          This automation changed elsewhere. Reload it to see the change; your edits here are
          discarded.
        </InlineNotice>
      ) : null}
      {newLabels.length > 0 ? (
        <div className="flex flex-col gap-1.5" data-testid="automation-new-labels">
          <span className="text-ui font-medium text-fg">Labels it will create</span>
          {newLabels.map((label) => (
            <div
              key={label.tempId}
              data-testid="automation-new-label"
              className="rounded-md bg-hover px-3 py-2 text-ui"
            >
              <div className="font-medium text-fg">{label.name}</div>
              {label.definition.kind === 'ai' ? (
                <div className="text-xs text-fg-secondary">
                  AI label: “{label.definition.instruction}” (applied at{' '}
                  {Math.round(label.definition.threshold * 100)}% confidence or more)
                </div>
              ) : label.definition.kind === 'filter' ? (
                <div className="text-xs text-fg-secondary">
                  Filter label: mail that{' '}
                  {label.definition.match.map(describeCondition).join(' and ')}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
      {notes.length > 0 ? (
        <InlineNotice data-testid="automation-notes">
          <ul className="list-disc ps-4">
            {notes.map((note, i) => (
              <li key={i}>{note}</li>
            ))}
          </ul>
        </InlineNotice>
      ) : null}
      {base ? null : (
        <TitleInput
          id={`${ids}-name`}
          aria-label="Name"
          data-testid="automation-name-input"
          placeholder="Automation name"
          value={fields.name}
          onChange={(event) => set({ name: event.target.value })}
        />
      )}
      <Properties>
        {base ? (
          <PropertyRow label="Name" htmlFor={`${ids}-name`}>
            <Input
              id={`${ids}-name`}
              data-testid="automation-name-input"
              className="sm:w-72"
              value={fields.name}
              onChange={(event) => set({ name: event.target.value })}
            />
          </PropertyRow>
        ) : null}
        <TriggerEditor
          trigger={fields.trigger}
          calendar={calendar}
          onChange={(trigger) => set({ trigger })}
        />
        {isMailTrigger(fields) ? (
          <PropertyRow label="Only mail that" align="start" data-testid="automation-conditions">
            {labelConditions.map((condition, index) => (
              <div
                key={index}
                className="flex flex-wrap items-center gap-2"
                data-testid="label-condition"
              >
                <FieldSelect
                  aria-label="Has or doesn’t have"
                  className="w-36"
                  value={condition.negated ? 'not' : 'is'}
                  onChange={(event) =>
                    set({
                      conditions: fields.conditions.map((c) =>
                        c === condition
                          ? { ...condition, negated: event.target.value === 'not' }
                          : c,
                      ),
                    })
                  }
                >
                  <option value="is">has the label</option>
                  <option value="not">lacks the label</option>
                </FieldSelect>
                <FieldSelect
                  aria-label="Label"
                  data-testid="label-condition-label"
                  className="w-56"
                  value={condition.labelId}
                  onChange={(event) =>
                    set({
                      conditions: fields.conditions.map((c) =>
                        c === condition
                          ? { ...condition, labelId: event.target.value as Id<'lbl'> }
                          : c,
                      ),
                    })
                  }
                >
                  {conditionLabels.some((l) => l.id === condition.labelId) ? null : (
                    <option value={condition.labelId}>A label</option>
                  )}
                  {conditionLabels.map((label) => (
                    <option key={label.id} value={label.id}>
                      {label.pending ? `${label.name} (will be created)` : label.name}
                    </option>
                  ))}
                </FieldSelect>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Remove condition"
                  onClick={() =>
                    set({ conditions: fields.conditions.filter((c) => c !== condition) })
                  }
                >
                  <IconX aria-hidden />
                </Button>
              </div>
            ))}
            {drafts === null && otherConditions.length > 0 ? (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-ui text-fg-secondary" data-testid="other-conditions">
                  {otherConditions.map(describeCondition).join('; ')}
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => setDrafts(otherConditions.map(toDraft))}
                >
                  Edit
                </Button>
              </div>
            ) : drafts !== null ? (
              <ConditionsEditor drafts={drafts} onChange={setDrafts} />
            ) : null}
            <div className="-ms-2 flex flex-wrap gap-1">
              {conditionLabels[0] ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  data-testid="label-condition-add"
                  onClick={() =>
                    set({
                      conditions: [
                        ...fields.conditions,
                        {
                          kind: 'label',
                          labelId: conditionLabels[0]!.id as Id<'lbl'>,
                          negated: false,
                        },
                      ],
                    })
                  }
                >
                  <IconPlus aria-hidden />
                  Label condition
                </Button>
              ) : null}
              {drafts === null && otherConditions.length === 0 ? (
                <Button type="button" size="xs" variant="ghost" onClick={() => setDrafts([])}>
                  <IconPlus aria-hidden />
                  Other condition
                </Button>
              ) : null}
            </div>
          </PropertyRow>
        ) : null}
        <PropertyRow label="Then" align="start">
          <StepsEditor
            steps={fields.steps}
            labels={stepLabels}
            skills={skills}
            endpoints={webhooks}
            onChange={(steps) => set({ steps })}
          />
        </PropertyRow>
        <PropertyRow label="Changes to mail" htmlFor={`${ids}-mode`}>
          <FieldSelect
            id={`${ids}-mode`}
            data-testid="automation-editor-mode"
            className="sm:w-72"
            value={fields.mode}
            onChange={(event) => set({ mode: event.target.value as AutomationMode })}
          >
            <option value="suggest">Suggest them and let me decide</option>
            <option value="auto">Make them by itself</option>
          </FieldSelect>
        </PropertyRow>
        <PropertyRow label="On" htmlFor={`${ids}-enabled`}>
          <Switch
            id={`${ids}-enabled`}
            data-testid="automation-editor-enabled"
            checked={fields.enabled}
            onCheckedChange={(enabled) => set({ enabled })}
          />
        </PropertyRow>
      </Properties>
      {error ? (
        <p role="alert" data-testid="automation-editor-error" className="text-ui text-destructive">
          {error}
        </p>
      ) : null}
      <EditorActions>
        <SaveButton disabled={busy} data-testid="automation-save">
          {base ? 'Save' : 'Add automation'}
        </SaveButton>
        <Button type="button" size="sm" variant="ghost" onClick={() => onDone(false)}>
          Cancel
        </Button>
      </EditorActions>
    </EditorForm>
  );
}
