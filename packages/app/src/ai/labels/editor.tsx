// SPDX-License-Identifier: AGPL-3.0-only

// The label editor: a name, how the label applies itself (by hand, by a filter on message facts, or
// by an AI instruction), "Show in sidebar" (a view over the label), and for an AI label a preview
// on recent mail with tick and cross, label-past-mail (backfill) and the threshold it applies at.
// Saving writes the name and the definition (an AI label keeps the examples and the scope the
// editor doesn't show), and adds, renames or removes the sidebar view.
import {
  DEFAULT_LABEL_THRESHOLD,
  MAIL_COMMANDS,
  type Label,
  type LabelDefinition,
  type LabelDefinitionKind,
  type LabelPreset,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import { Button, Input, Switch, Textarea, ToggleGroup, ToggleGroupItem, toast } from '@cophrase/ui';
import { IconHistory } from '@tabler/icons-react';
import { useId, useState } from 'react';
import {
  EditorActions,
  EditorForm,
  Properties,
  PropertyRow,
  SaveButton,
  TitleInput,
} from '../parts.tsx';
import { describeAiError, runAiCommand } from '../settings/api.ts';
import { BackfillDialog } from './backfill.tsx';
import { ConditionsEditor } from './conditions-editor.tsx';
import { emptyDraft, toConditions, toDraft, type ConditionDraft } from './conditions.ts';
import { LabelMirrorSection } from './mirror.tsx';
import { OtherWorkspaceDefinitions } from './other-definitions.tsx';
import { LabelPreviewPanel } from './preview.tsx';
import {
  useHideLabelFromSidebar,
  renameLabelView,
  showLabelInSidebar,
  useLabelViews,
} from './sidebar-view.ts';

/** What a new label starts as (a preset, or an empty label of one kind). */
export interface LabelStart {
  name: string;
  definition: LabelDefinition | null;
  /** Not shown in the sidebar by default. */
  hidden: boolean;
}

export function startFromKind(kind: LabelDefinitionKind): LabelStart {
  if (kind === 'ai')
    return {
      name: '',
      definition: {
        kind: 'ai',
        instruction: '',
        threshold: DEFAULT_LABEL_THRESHOLD,
        examples: [],
        appliesTo: 'received',
      },
      hidden: false,
    };
  if (kind === 'filter')
    return { name: '', definition: { kind: 'filter', match: [] }, hidden: false };
  return { name: '', definition: null, hidden: false };
}

export function startFromPreset(preset: LabelPreset): LabelStart {
  return { name: preset.name, definition: preset.definition, hidden: preset.hidden };
}

const kindOf = (definition: LabelDefinition | null): LabelDefinitionKind =>
  definition?.kind ?? 'none';

export function LabelEditor({
  label,
  start,
  onSaved,
  onDone,
}: {
  /** The label being edited; null for a new one. */
  label: Label | null;
  start: LabelStart;
  /** A new label was created (the editor then continues on it). */
  onSaved: (id: Id<'lbl'>) => void;
  onDone: () => void;
}) {
  const ids = useId();
  const { byLabel } = useLabelViews();
  const hideFromSidebar = useHideLabelFromSidebar();
  const view = label ? byLabel.get(label.id) : undefined;
  const initial = label ? label.definition : start.definition;
  const [name, setName] = useState(label?.name ?? start.name);
  const [kind, setKind] = useState<LabelDefinitionKind>(kindOf(initial));
  const [instruction, setInstruction] = useState(initial?.kind === 'ai' ? initial.instruction : '');
  const [threshold, setThreshold] = useState(
    initial?.kind === 'ai' ? initial.threshold : DEFAULT_LABEL_THRESHOLD,
  );
  const [drafts, setDrafts] = useState<ConditionDraft[]>(
    initial?.kind === 'filter'
      ? initial.match.length > 0
        ? initial.match.map(toDraft)
        : [emptyDraft('from')]
      : [],
  );
  const [sidebar, setSidebar] = useState(label ? view !== undefined : !start.hidden);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [backfill, setBackfill] = useState(false);

  const kept = initial?.kind === 'ai' ? initial : null;
  const built = (():
    { ok: true; definition: LabelDefinition | null } | { ok: false; error: string } => {
    if (kind === 'none') return { ok: true, definition: null };
    if (kind === 'filter') {
      const result = toConditions(drafts);
      return result.ok
        ? { ok: true, definition: { kind: 'filter', match: result.conditions } }
        : result;
    }
    if (instruction.trim() === '')
      return { ok: false, error: 'Describe which mail should get this label.' };
    return {
      ok: true,
      definition: {
        kind: 'ai',
        instruction: instruction.trim(),
        threshold,
        // Teaching adds examples; editing the instruction keeps them.
        examples: kept?.examples ?? [],
        appliesTo: kept?.appliesTo ?? 'received',
      },
    };
  })();
  const trimmed = name.trim();
  const stale =
    label === null ||
    JSON.stringify(built.ok ? built.definition : undefined) !== JSON.stringify(label.definition) ||
    trimmed !== label.name;
  const canSave = trimmed !== '' && built.ok && !busy;

  const save = async () => {
    if (!built.ok || trimmed === '') return;
    setBusy(true);
    setError(null);
    try {
      if (label) {
        await runAiCommand(MAIL_COMMANDS.updateLabel, {
          id: label.id,
          name: trimmed,
          definition: built.definition,
        });
        if (view && !sidebar) await hideFromSidebar(view);
        else if (!view && sidebar) await showLabelInSidebar(label.id, trimmed);
        else if (view) await renameLabelView(view, trimmed);
        toast.success('Label saved');
      } else {
        const id = newId('lbl');
        await runAiCommand(MAIL_COMMANDS.createLabel, {
          id,
          name: trimmed,
          definition: built.definition,
        });
        // The label exists now; a failing view is reported but doesn't undo it.
        if (sidebar) {
          await showLabelInSidebar(id, trimmed).catch((failure: unknown) =>
            toast.error('Couldn’t add it to the sidebar', {
              description: describeAiError(failure),
            }),
          );
        }
        toast.success('Label created');
        onSaved(id);
      }
    } catch (failure) {
      setError(describeAiError(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <EditorForm
      data-testid="label-editor"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <TitleInput
        id={`${ids}-name`}
        aria-label="Name"
        data-testid="label-name"
        value={name}
        maxLength={100}
        placeholder="Label name"
        onChange={(event) => setName(event.target.value)}
        autoFocus
      />

      <Properties>
        <PropertyRow label="Applied">
          <ToggleGroup
            aria-label="How the label is applied"
            data-testid="label-kind"
            variant="outline"
            size="sm"
            spacing={0}
            value={[kind]}
            onValueChange={(value: string[]) => {
              const next = value[0];
              if (next === 'none' || next === 'filter' || next === 'ai') {
                setKind(next);
                if (next === 'filter' && drafts.length === 0) setDrafts([emptyDraft('from')]);
              }
            }}
          >
            <ToggleGroupItem value="ai" className="px-2.5">
              By AI
            </ToggleGroupItem>
            <ToggleGroupItem value="filter" className="px-2.5">
              By a filter
            </ToggleGroupItem>
            <ToggleGroupItem value="none" className="px-2.5">
              By hand
            </ToggleGroupItem>
          </ToggleGroup>
        </PropertyRow>

        {kind === 'ai' ? (
          <>
            <PropertyRow
              label="Which mail"
              htmlFor={`${ids}-instruction`}
              align="start"
              hint={`Each new message is read once against all your AI labels. Tick or cross mail in the preview to teach it${
                kept && kept.examples.length > 0
                  ? ` (${kept.examples.length} ${kept.examples.length === 1 ? 'example' : 'examples'} so far)`
                  : ''
              }.`}
            >
              <Textarea
                id={`${ids}-instruction`}
                data-testid="label-instruction"
                rows={3}
                maxLength={500}
                value={instruction}
                placeholder="Receipts and order confirmations for things I bought."
                onChange={(event) => setInstruction(event.target.value)}
              />
            </PropertyRow>
            {label ? <OtherWorkspaceDefinitions label={label} /> : null}
            <PropertyRow label="Applies at" htmlFor={`${ids}-threshold`}>
              <div className="flex items-center gap-2 text-ui text-fg-tertiary">
                <Input
                  id={`${ids}-threshold`}
                  data-testid="label-threshold"
                  type="number"
                  min={50}
                  max={99}
                  step={1}
                  className="w-16"
                  value={Math.round(threshold * 100)}
                  onChange={(event) => {
                    const percent = Number(event.target.value);
                    if (Number.isFinite(percent))
                      setThreshold(Math.min(0.99, Math.max(0.5, Math.round(percent) / 100)));
                  }}
                />
                % confidence or more (70 is the default)
              </div>
            </PropertyRow>
          </>
        ) : null}

        {kind === 'filter' ? (
          <PropertyRow
            label="Matches"
            align="start"
            hint="New mail that matches all of these. No AI is used."
          >
            <ConditionsEditor drafts={drafts} onChange={setDrafts} />
          </PropertyRow>
        ) : null}

        <PropertyRow label="Sidebar" htmlFor={`${ids}-sidebar`}>
          <div className="flex items-center gap-2 text-ui text-fg-secondary">
            <Switch
              id={`${ids}-sidebar`}
              data-testid="label-sidebar"
              checked={sidebar}
              onCheckedChange={setSidebar}
            />
            Show in sidebar
          </div>
        </PropertyRow>

        {label ? <LabelMirrorSection label={label} /> : null}
      </Properties>

      {!built.ok && (kind === 'filter' || trimmed !== '' || instruction !== '') ? (
        <p role="status" data-testid="label-hint" className="text-ui text-fg-tertiary">
          {built.error}
        </p>
      ) : null}
      {error ? (
        <p role="alert" data-testid="label-error" className="text-ui text-destructive">
          {error}
        </p>
      ) : null}

      <EditorActions>
        <SaveButton disabled={!canSave} data-testid="label-save">
          {label ? 'Save' : 'Create label'}
        </SaveButton>
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>
          {label ? 'Close' : 'Cancel'}
        </Button>
        {label && kind === 'ai' && label.definition?.kind === 'ai' ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="ms-auto"
            data-testid="label-backfill"
            disabled={stale}
            onClick={() => setBackfill(true)}
          >
            <IconHistory stroke={1.75} />
            Label past mail
          </Button>
        ) : null}
      </EditorActions>

      {label && label.definition?.kind === 'ai' ? (
        <>
          <LabelPreviewPanel label={label} threshold={label.definition.threshold} stale={stale} />
          <BackfillDialog label={label} open={backfill} onOpenChange={setBackfill} />
        </>
      ) : null}
    </EditorForm>
  );
}
