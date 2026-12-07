// SPDX-License-Identifier: AGPL-3.0-only

// The skill editor: a custom skill's name, slash command, instructions and whole config (what it
// reads, the tools it may call with per-tool "always allow", its output, where it runs, the model
// tier and whether it loads memories). A `json` skill keeps the schema it came with (shown, not
// edited). Editing what an imported skill's confirmation covers asks for a new confirmation.
// A built-in opens here too, read-only except its override (on/off, model tier, "always allow"
// for its own tools), with "Duplicate to customize"; saving it unchanged writes nothing.
import {
  builtInFormOf,
  builtInOverrideOf,
  checkSkillForm,
  CONTEXT_KIND_LABELS,
  CONTEXT_KINDS,
  contextKindOf,
  defaultContext,
  emptySkillForm,
  needsReconfirmation,
  OUTPUT_LABELS,
  skillFormOf,
  skillUpdateOf,
  SURFACE_LABELS,
  TIER_LABELS,
  toolBlurb,
  toolTitle,
  type ContextKind,
  type SkillForm,
} from '@cophrase/client';
import {
  AI_COMMANDS,
  SKILL_SURFACES,
  type AiSkill,
  type BuiltInSkillView,
  type ContextSpec,
  type ModelTier,
  type SkillOutput,
} from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import { Button, InlineNotice, Input, Switch, Textarea, toast } from '@cophrase/ui';
import { IconPlus, IconX } from '@tabler/icons-react';
import { useId, useState } from 'react';
import {
  CheckLabel,
  EditorActions,
  EditorForm,
  EffectBadge,
  FieldSelect,
  Properties,
  PropertyRow,
  SaveButton,
  TitleInput,
} from '../parts.tsx';
import { runSkillCommand, useAiTools } from './data.ts';
import { userMessage } from '../../errors.ts';

const TIERS: readonly ModelTier[] = ['classify', 'fast', 'standard', 'strong'];

function ContextRow({
  spec,
  onChange,
  onRemove,
  disabled = false,
}: {
  spec: ContextSpec;
  onChange: (spec: ContextSpec) => void;
  onRemove: () => void;
  disabled?: boolean;
}) {
  const kind = contextKindOf(spec);
  return (
    <div data-testid="skill-context-row" className="flex flex-wrap items-center gap-2">
      <FieldSelect
        aria-label="Reads"
        data-testid="skill-context-kind"
        className="w-full sm:w-64"
        value={kind}
        disabled={disabled}
        onChange={(event) => onChange(defaultContext(event.target.value as ContextKind))}
      >
        {CONTEXT_KINDS.map((k) => (
          <option key={k} value={k}>
            {CONTEXT_KIND_LABELS[k]}
          </option>
        ))}
      </FieldSelect>
      {(spec.kind === 'search' || (spec.kind === 'messageSet' && 'query' in spec)) && (
        <Input
          aria-label="Search"
          data-testid="skill-context-query"
          className="min-w-48 flex-1"
          readOnly={disabled}
          value={spec.query}
          onChange={(event) => onChange({ ...spec, query: event.target.value })}
        />
      )}
      {spec.kind === 'availability' && (
        <Input
          aria-label="Days"
          type="number"
          min={1}
          max={14}
          className="w-20"
          readOnly={disabled}
          value={spec.days}
          onChange={(event) => onChange({ ...spec, days: Number(event.target.value) })}
        />
      )}
      {spec.kind === 'eventThreads' && (
        <>
          <Input
            aria-label="Days back"
            type="number"
            min={1}
            max={90}
            className="w-20"
            readOnly={disabled}
            value={spec.days}
            onChange={(event) => onChange({ ...spec, days: Number(event.target.value) })}
          />
          <Input
            aria-label="Threads"
            type="number"
            min={1}
            max={10}
            className="w-20"
            readOnly={disabled}
            value={spec.limit}
            onChange={(event) => onChange({ ...spec, limit: Number(event.target.value) })}
          />
        </>
      )}
      {disabled ? null : (
        <Button type="button" size="sm" variant="ghost" aria-label="Remove" onClick={onRemove}>
          <IconX aria-hidden />
        </Button>
      )}
    </div>
  );
}

export function SkillEditor({
  skill,
  builtIn,
  onDuplicate,
  onDone,
}: {
  /** The custom skill to edit; a new skill when absent. */
  skill?: AiSkill | undefined;
  /** A built-in to open read-only, except its override fields. */
  builtIn?: BuiltInSkillView | undefined;
  /** A built-in's "Duplicate to customize". */
  onDuplicate?: (() => void) | undefined;
  onDone: () => void;
}) {
  const readOnly = builtIn !== undefined;
  const ids = useId();
  // The skill as it was when the editor opened: the save is diffed against it and sends its
  // revision, so a change made elsewhere meanwhile is refused instead of overwritten.
  const [base, setBase] = useState<AiSkill | undefined>(() => skill);
  const [form, setForm] = useState<SkillForm>(() =>
    builtIn ? builtInFormOf(builtIn) : skill ? skillFormOf(skill) : emptySkillForm(),
  );
  const stale = base !== undefined && skill !== undefined && skill.revision !== base.revision;
  // "Always allow" is stored only once an imported skill is confirmed.
  const unconfirmedImport = base?.origin === 'imported' && !base.confirmed;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { tools, error: toolsError } = useAiTools();
  const set = (patch: Partial<SkillForm>) => {
    setError(null);
    setForm((current) => ({ ...current, ...patch }));
  };
  const usesTools = form.tools.length > 0;
  const outputs: SkillOutput[] = readOnly
    ? [form.output]
    : form.outputSchema
      ? ['json']
      : ['text', 'draft', 'actions'];
  // A built-in lists only its own tools.
  const shownTools = readOnly ? tools.filter((tool) => form.tools.includes(tool.key)) : tools;
  const reconfirm = base ? needsReconfirmation(base, form) : false;

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      if (builtIn) {
        const patch = builtInOverrideOf(builtIn, form);
        if (patch) await runSkillCommand(AI_COMMANDS.setSkillOverride, patch);
        toast.success(patch ? 'Saved' : 'No changes');
      } else if (!base) {
        const check = checkSkillForm(form, newId('skl'));
        if (!check.ok) return setError(check.error);
        await runSkillCommand(AI_COMMANDS.createSkill, check.payload);
        toast.success(`Created /${check.payload.slug}`);
      } else {
        const check = skillUpdateOf(base, form);
        if (!check.ok) return setError(check.error);
        if (check.payload) await runSkillCommand(AI_COMMANDS.updateSkill, check.payload);
        toast.success(check.payload ? 'Saved' : 'No changes');
      }
      onDone();
    } catch (failure) {
      setError(userMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  const field = (name: string) => `${ids}-${name}`;
  return (
    <EditorForm
      data-testid="skill-editor"
      data-builtin={builtIn?.key}
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      {builtIn ? (
        <InlineNotice
          data-testid="skill-builtin-notice"
          action={
            onDuplicate ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-testid="skill-duplicate"
                disabled={busy}
                onClick={onDuplicate}
              >
                Duplicate to customize
              </Button>
            ) : undefined
          }
        >
          A built-in skill. You can turn it on or off, pick its model and always allow its tools;
          duplicate it to change the rest.
        </InlineNotice>
      ) : null}
      <div className="flex flex-col gap-1">
        <TitleInput
          id={field('name')}
          aria-label="Name"
          data-testid="skill-name"
          placeholder="Skill name"
          readOnly={readOnly}
          autoFocus={!readOnly && !skill}
          value={form.name}
          onChange={(event) => set({ name: event.target.value })}
        />
        <input
          id={field('description')}
          aria-label="Description"
          data-testid="skill-description"
          placeholder="Add a description"
          readOnly={readOnly}
          className="w-full min-w-0 bg-transparent text-ui text-fg-secondary outline-none placeholder:text-fg-faint"
          value={form.description}
          onChange={(event) => set({ description: event.target.value })}
        />
      </div>

      <Properties>
        <PropertyRow label="Command" htmlFor={field('slug')}>
          <div className="flex items-center gap-1">
            <span className="text-ui text-fg-tertiary">/</span>
            <Input
              id={field('slug')}
              data-testid="skill-slug"
              placeholder="triage_note"
              className="sm:w-64"
              readOnly={readOnly}
              value={form.slug}
              onChange={(event) => set({ slug: event.target.value })}
            />
          </div>
        </PropertyRow>
        <PropertyRow
          label="Instructions"
          htmlFor={field('prompt')}
          align="start"
          hint="What it reads comes after these, marked as untrusted."
        >
          <Textarea
            id={field('prompt')}
            data-testid="skill-prompt"
            rows={5}
            readOnly={readOnly}
            value={form.prompt}
            onChange={(event) => set({ prompt: event.target.value })}
          />
        </PropertyRow>
        <PropertyRow label="Reads" align="start">
          {form.context.length === 0 ? (
            <p className="pt-1.5 text-ui text-fg-tertiary">
              Nothing more than your instructions and the message.
            </p>
          ) : null}
          {form.context.map((spec, index) => (
            <ContextRow
              key={index}
              spec={spec}
              onChange={(next) =>
                set({ context: form.context.map((s, i) => (i === index ? next : s)) })
              }
              onRemove={() => set({ context: form.context.filter((_, i) => i !== index) })}
              disabled={readOnly}
            />
          ))}
          <div hidden={readOnly}>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="-ms-2"
              data-testid="skill-context-add"
              disabled={form.context.length >= 10}
              onClick={() => set({ context: [...form.context, defaultContext('thread')] })}
            >
              <IconPlus aria-hidden />
              Add source
            </Button>
          </div>
        </PropertyRow>
        <PropertyRow
          label="Tools"
          align="start"
          hint={
            shownTools.length > 0
              ? 'Changes ask you first unless you always allow them here. Sending always asks.'
              : undefined
          }
        >
          {toolsError ? (
            <p role="alert" className="pt-1.5 text-ui text-destructive">
              Couldn’t load the tools.
            </p>
          ) : null}
          {readOnly && shownTools.length === 0 ? (
            <p className="pt-1.5 text-ui text-fg-tertiary">None.</p>
          ) : null}
          <ul className="flex flex-col gap-0.5 pt-1" data-testid="skill-tools">
            {shownTools.map((tool) => {
              const checked = form.tools.includes(tool.key);
              const always = form.alwaysAllow.includes(tool.key);
              const canAlways =
                tool.effect !== 'send' && tool.effect !== 'read' && !unconfirmedImport;
              return (
                <li
                  key={tool.key}
                  data-testid="skill-tool"
                  data-tool={tool.key}
                  className="flex flex-col py-1"
                >
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <CheckLabel
                      checked={checked}
                      disabled={readOnly}
                      onChange={(event) =>
                        set({
                          tools: event.currentTarget.checked
                            ? [...form.tools, tool.key]
                            : form.tools.filter((key) => key !== tool.key),
                          ...(event.currentTarget.checked ? { output: 'text' as const } : {}),
                        })
                      }
                    >
                      {toolTitle(tool.key)}
                    </CheckLabel>
                    <EffectBadge effect={tool.effect} />
                    {checked && canAlways ? (
                      <CheckLabel
                        data-testid="skill-tool-always"
                        className="ms-auto text-xs text-fg-secondary"
                        checked={always}
                        onChange={(event) =>
                          set({
                            alwaysAllow: event.currentTarget.checked
                              ? [...form.alwaysAllow, tool.key]
                              : form.alwaysAllow.filter((key) => key !== tool.key),
                          })
                        }
                      >
                        Always allow
                      </CheckLabel>
                    ) : null}
                  </div>
                  <p className="ps-5.5 text-xs text-fg-tertiary">
                    {toolBlurb(tool.key, tool.description)}
                  </p>
                </li>
              );
            })}
          </ul>
        </PropertyRow>
        <PropertyRow
          label="Answers with"
          htmlFor={field('output')}
          hint={
            usesTools
              ? 'A skill that uses tools answers with text.'
              : form.output === 'actions'
                ? 'AI picks actions on the thread (label, archive, snooze, mark read, remind, notify) and suggests them for you to accept.'
                : undefined
          }
        >
          <FieldSelect
            id={field('output')}
            data-testid="skill-output"
            className="sm:w-64"
            value={form.output}
            disabled={readOnly || usesTools || form.outputSchema !== undefined}
            onChange={(event) => set({ output: event.target.value as SkillOutput })}
          >
            {(usesTools && !readOnly ? (['text'] as SkillOutput[]) : outputs).map((output) => (
              <option key={output} value={output}>
                {OUTPUT_LABELS[output]}
              </option>
            ))}
          </FieldSelect>
          {form.outputSchema ? (
            <details className="text-xs" data-testid="skill-output-schema">
              <summary className="cursor-pointer text-fg-tertiary">
                Output schema, kept from where the skill came from
              </summary>
              <pre className="mt-1 max-h-60 overflow-auto rounded-md bg-hover p-2 font-mono text-xs text-fg-secondary">
                {JSON.stringify(form.outputSchema, null, 2)}
              </pre>
            </details>
          ) : null}
        </PropertyRow>
        <PropertyRow label="Model" htmlFor={field('tier')}>
          <FieldSelect
            id={field('tier')}
            data-testid="skill-tier"
            className="sm:w-64"
            value={form.tier}
            onChange={(event) => set({ tier: event.target.value as ModelTier })}
          >
            {TIERS.map((tier) => (
              <option key={tier} value={tier}>
                {TIER_LABELS[tier]}
              </option>
            ))}
          </FieldSelect>
        </PropertyRow>
        <PropertyRow label="Runs in" align="start">
          <div className="flex flex-wrap gap-x-4 gap-y-1.5 pt-1.5">
            {SKILL_SURFACES.map((surface) => (
              <CheckLabel
                key={surface}
                data-testid={`skill-surface-${surface}`}
                checked={form.surfaces.includes(surface)}
                disabled={readOnly}
                onChange={(event) =>
                  set({
                    surfaces: event.currentTarget.checked
                      ? [...form.surfaces, surface]
                      : form.surfaces.filter((s) => s !== surface),
                  })
                }
              >
                {SURFACE_LABELS[surface]}
              </CheckLabel>
            ))}
          </div>
        </PropertyRow>
        <PropertyRow label="Memories" htmlFor={field('memories')}>
          <div className="flex items-center gap-2 text-ui text-fg-secondary">
            <Switch
              id={field('memories')}
              data-testid="skill-memories"
              checked={form.memories}
              disabled={readOnly}
              onCheckedChange={(memories) => set({ memories })}
            />
            Use my memories and writing style
          </div>
        </PropertyRow>
        <PropertyRow label="On" htmlFor={field('enabled')}>
          <Switch
            id={field('enabled')}
            data-testid="skill-enabled"
            checked={form.enabled}
            onCheckedChange={(enabled) => set({ enabled })}
          />
        </PropertyRow>
      </Properties>

      {stale ? (
        <InlineNotice
          data-testid="skill-stale"
          action={
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="skill-reload"
              onClick={() => {
                setBase(skill);
                setForm(skillFormOf(skill));
                setError(null);
              }}
            >
              Reload
            </Button>
          }
        >
          This skill changed elsewhere. Reload it to see the change; your edits here are discarded.
        </InlineNotice>
      ) : null}
      {reconfirm ? (
        <InlineNotice data-testid="skill-reconfirm">
          This changes what you confirmed for this imported skill. It won’t run until you confirm it
          again.
        </InlineNotice>
      ) : null}
      {error ? (
        <p role="alert" data-testid="skill-error" className="text-ui text-destructive">
          {error}
        </p>
      ) : null}
      <EditorActions>
        <SaveButton disabled={busy} data-testid="skill-save">
          {skill || builtIn ? 'Save' : 'Create skill'}
        </SaveButton>
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </EditorActions>
    </EditorForm>
  );
}
