// SPDX-License-Identifier: AGPL-3.0-only

// Settings > Labels: the user's app labels (and the organization's, read-only), each plain, a
// filter or AI; new labels from a preset or from scratch; the editor opens in place.
import { MAIL_COMMANDS, MAX_AI_LABELS, type Label, type LabelPreset } from '@cophrase/contracts';
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  SkeletonRows,
  toast,
} from '@cophrase/ui';
import { IconFilter, IconPlus, IconSparkles, IconTag, IconTags } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { EditorBack, EmptyLine, Row, RowDelete, Rows, Section } from '../parts.tsx';
import { describeAiError, labelPresets, runAiCommand } from '../settings/api.ts';
import { useAppLabels } from '../settings/data.ts';
import { AiSetupNotice } from '../settings/gate.tsx';
import { describeCondition } from './conditions.ts';
import { LabelEditor, startFromKind, startFromPreset, type LabelStart } from './editor.tsx';
import { useHideLabelFromSidebar, useLabelViews } from './sidebar-view.ts';

/** A preset's name for a button: the two Newsletters presets differ in whether they use AI. */
export function presetTitle(preset: Pick<LabelPreset, 'name' | 'definition'>): string {
  return preset.definition.kind === 'filter' ? `${preset.name} (no AI)` : preset.name;
}

export function useLabelPresets() {
  return useQuery({ queryKey: ['ai', 'label-presets'], queryFn: labelPresets, staleTime: 60_000 });
}

/** The line under a label's name: how it applies itself. */
export function describeLabel(label: Label): string {
  const definition = label.definition;
  if (!definition) return 'Applied by hand';
  if (definition.kind === 'ai') return `AI: ${definition.instruction}`;
  return `Filter: ${definition.match.map(describeCondition).join(' and ')}`;
}

type Editing = { kind: 'new'; start: LabelStart } | { kind: 'label'; id: string };

/** "New label": the page's one action, with the kinds and the presets in its menu. */
function NewLabelMenu({
  onStart,
  presets,
}: {
  onStart: (start: LabelStart) => void;
  presets: readonly LabelPreset[] | undefined;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button size="sm" data-testid="label-new" />}>
        <IconPlus stroke={1.75} />
        New label
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuItem
          data-testid="label-new-ai"
          className="h-auto items-start py-1.5"
          onClick={() => onStart(startFromKind('ai'))}
        >
          <IconSparkles className="mt-0.5" />
          <span className="flex flex-col">
            AI label
            <span className="text-xs text-fg-tertiary">AI reads new mail and decides</span>
          </span>
        </DropdownMenuItem>
        <DropdownMenuItem
          data-testid="label-new-filter"
          className="h-auto items-start py-1.5"
          onClick={() => onStart(startFromKind('filter'))}
        >
          <IconFilter className="mt-0.5" />
          <span className="flex flex-col">
            Filter label
            <span className="text-xs text-fg-tertiary">Sender, subject or words match</span>
          </span>
        </DropdownMenuItem>
        <DropdownMenuItem
          data-testid="label-new-plain"
          className="h-auto items-start py-1.5"
          onClick={() => onStart(startFromKind('none'))}
        >
          <IconTag className="mt-0.5" />
          <span className="flex flex-col">
            Plain label
            <span className="text-xs text-fg-tertiary">You put it on by hand</span>
          </span>
        </DropdownMenuItem>
        {presets && presets.length > 0 ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel>From a preset</DropdownMenuLabel>
              {presets.map((preset) => (
                <DropdownMenuItem
                  key={preset.key}
                  data-testid="label-preset"
                  data-preset={preset.key}
                  onClick={() => onStart(startFromPreset(preset))}
                >
                  {presetTitle(preset)}
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function LabelsPage({ initialEdit }: { initialEdit?: string | undefined }) {
  const { labels, ready } = useAppLabels();
  const { byLabel, ready: viewsReady } = useLabelViews();
  const hideFromSidebar = useHideLabelFromSidebar();
  const presets = useLabelPresets();
  const [editing, setEditing] = useState<Editing | null>(
    initialEdit ? { kind: 'label', id: initialEdit } : null,
  );
  const aiCount = labels.filter(
    (label) => label.ownerType === 'user' && label.definition?.kind === 'ai',
  ).length;
  const mine = labels.filter((label) => label.ownerType !== 'organization');
  const shared = labels.filter((label) => label.ownerType === 'organization');

  if (editing) {
    const label = editing.kind === 'label' ? labels.find((l) => l.id === editing.id) : undefined;
    return (
      <div className="flex flex-col gap-4">
        <EditorBack onClick={() => setEditing(null)}>All labels</EditorBack>
        {editing.kind === 'new' ? (
          !viewsReady ? (
            <SkeletonRows count={2} />
          ) : (
            <LabelEditor
              key="new"
              label={null}
              start={editing.start}
              onSaved={(id) => setEditing({ kind: 'label', id })}
              onDone={() => setEditing(null)}
            />
          )
        ) : // A label just created reaches the list through the feed a moment later. The editor
        // reads "Show in sidebar" from the views, so it waits for them (Save would otherwise
        // drop a view).
        !label || !viewsReady ? (
          <SkeletonRows count={2} />
        ) : (
          <LabelEditor
            key={label.id}
            label={label}
            start={startFromKind('none')}
            onSaved={() => {}}
            onDone={() => setEditing(null)}
          />
        )}
      </div>
    );
  }

  return (
    <>
      <AiSetupNotice />
      <Section
        title="Your labels"
        description="They put themselves on mail by an AI instruction, a filter, or by hand. Your provider’s labels are left alone."
        action={
          <NewLabelMenu
            presets={presets.data}
            onStart={(start) => setEditing({ kind: 'new', start })}
          />
        }
      >
        {!ready ? (
          <SkeletonRows count={3} />
        ) : mine.length === 0 ? (
          <EmptyLine
            data-testid="labels-empty"
            icon={<IconTags stroke={1.5} />}
            title="No labels yet"
          >
            Start from a preset or make your own.
          </EmptyLine>
        ) : (
          <Rows>
            {mine.map((label) => (
              <Row
                key={label.id}
                data-testid="label-row"
                data-label={label.id}
                title={<span data-testid="label-row-name">{label.name}</span>}
                badges={
                  <>
                    {label.definition?.kind === 'ai' ? <Badge variant="secondary">AI</Badge> : null}
                    {byLabel.has(label.id) ? <Badge variant="outline">In sidebar</Badge> : null}
                  </>
                }
                meta={describeLabel(label)}
                onOpen={() => setEditing({ kind: 'label', id: label.id })}
                openLabel={`Edit ${label.name}`}
                actions={
                  <RowDelete
                    ariaLabel={`Delete ${label.name}`}
                    title={`Delete “${label.name}”?`}
                    description="It is taken off every message. Views that use it show nothing."
                    confirmLabel="Delete label"
                    onConfirm={async () => {
                      // Its sidebar view goes too, with its place in the layout setting.
                      const view = byLabel.get(label.id);
                      if (view) await hideFromSidebar(view).catch(() => {});
                      return runAiCommand(MAIL_COMMANDS.deleteLabel, { id: label.id }).catch(
                        (error: unknown) => {
                          toast.error('Couldn’t delete the label', {
                            description: describeAiError(error),
                          });
                          throw error;
                        },
                      );
                    }}
                  />
                }
              />
            ))}
          </Rows>
        )}
        {presets.isError ? (
          <p role="alert" className="pt-2 text-xs text-destructive" data-testid="presets-error">
            Couldn’t load the presets.
          </p>
        ) : null}
        <p className="pt-6 text-xs text-fg-tertiary" data-testid="ai-label-count">
          {aiCount} of {MAX_AI_LABELS} AI labels used.
        </p>
      </Section>

      {shared.length > 0 ? (
        <Section
          title="Workspace labels"
          description="Labels that belong to the workspace, not to you. They can’t be changed here."
        >
          <Rows>
            {shared.map((label) => (
              <Row
                key={label.id}
                data-testid="org-label-row"
                title={label.name}
                meta={describeLabel(label)}
              />
            ))}
          </Rows>
        </Section>
      ) : null}
    </>
  );
}
