// SPDX-License-Identifier: AGPL-3.0-only

// Settings > Skills: the user's own skills (create, edit, duplicate, delete, export, import a
// SKILL.md and confirm it) and the built-in skills (turn on or off, model tier, open in the skill
// editor read-only except their override, export, "Duplicate to customize"). Custom skills are
// private.
import {
  BUILT_IN_SKILL_INFO,
  BUILT_IN_SKILL_KEYS,
  duplicateSlug,
  exportSkill,
  getBuiltInSkill,
  TIER_LABELS,
} from '@cophrase/client';
import {
  AI_COMMANDS,
  type AiSkill,
  type BuiltInSkillKey,
  type ModelTier,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import { Badge, Button, SkeletonRows, Switch, toast } from '@cophrase/ui';
import { IconCopy, IconDownload, IconPlus, IconUpload, IconWand } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { serverConnection } from '../../api.ts';
import { EditorBack, EmptyLine, FieldSelect, Row, RowDelete, Rows, Section } from '../parts.tsx';
import { AiSetupNotice } from '../settings/gate.tsx';
import { describeSkillError, runSkillCommand, useSkills } from './data.ts';
import { SkillEditor } from './editor.tsx';
import { SkillConfirmScreen, SkillImport } from './import.tsx';
import { userMessage } from '../../errors.ts';

type Panel =
  | { kind: 'list' }
  | { kind: 'new' }
  | { kind: 'edit'; id: Id<'skl'> }
  | { kind: 'builtin'; key: BuiltInSkillKey }
  | { kind: 'import' }
  | { kind: 'confirm'; id: Id<'skl'> };

/** Saves a skill's `SKILL.md` through the browser's download. */
async function downloadSkill(idOrKey: string): Promise<void> {
  try {
    const file = await exportSkill(serverConnection().api, idOrKey);
    const url = URL.createObjectURL(new Blob([file.text], { type: 'text/markdown' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = file.filename;
    link.dataset.testid = 'skill-export-link';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  } catch (error) {
    toast.error('Couldn’t export the skill', { description: describeSkillError(error) });
  }
}

/** "Duplicate to customize": a custom copy of the built-in, then its editor. */
async function duplicateBuiltIn(
  skillKey: BuiltInSkillKey,
  takenSlugs: ReadonlySet<string>,
): Promise<Id<'skl'> | null> {
  const id = newId('skl');
  try {
    await runSkillCommand(AI_COMMANDS.duplicateSkill, {
      builtInKey: skillKey,
      id,
      slug: duplicateSlug(skillKey, takenSlugs),
    });
    return id;
  } catch (error) {
    toast.error('Couldn’t duplicate the skill', {
      description: userMessage(error),
    });
    return null;
  }
}

function CustomRow({
  skill,
  onEdit,
  onConfirm,
}: {
  skill: AiSkill;
  onEdit: () => void;
  onConfirm: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const needsConfirm = skill.origin === 'imported' && !skill.confirmed;
  const meta = [`/${skill.slug}`, skill.description].filter(Boolean).join(' · ');
  return (
    <Row
      data-testid="skill-row"
      data-skill={skill.slug ?? ''}
      title={<span data-testid="skill-row-name">{skill.name}</span>}
      badges={
        <>
          {skill.origin === 'imported' && !needsConfirm ? (
            <Badge variant="secondary">Imported</Badge>
          ) : null}
          {skill.origin === 'duplicate' && skill.basedOn ? (
            <Badge variant="secondary">From {BUILT_IN_SKILL_INFO[skill.basedOn].name}</Badge>
          ) : null}
          {needsConfirm ? (
            <Badge variant="warning" data-testid="skill-needs-confirm">
              Needs your review
            </Badge>
          ) : null}
        </>
      }
      meta={meta}
      onOpen={onEdit}
      openLabel={`Edit ${skill.name}`}
      openTestId="skill-edit"
      actions={
        <>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={`Export ${skill.name}`}
            title="Export SKILL.md"
            data-testid="skill-export"
            onClick={() => void downloadSkill(skill.id)}
          >
            <IconDownload stroke={1.75} />
          </Button>
          <RowDelete
            ariaLabel={`Delete ${skill.name}`}
            title={`Delete “${skill.name}”?`}
            description="Its slash command stops working. Automations that use it stop at that step."
            confirmLabel="Delete skill"
            onConfirm={() =>
              runSkillCommand(AI_COMMANDS.deleteSkill, { id: skill.id }).catch((error: unknown) => {
                toast.error('Couldn’t delete the skill', {
                  description: userMessage(error),
                });
                throw error;
              })
            }
          />
        </>
      }
      trailing={
        <>
          {needsConfirm ? (
            <Button size="xs" variant="outline" data-testid="skill-review" onClick={onConfirm}>
              Review
            </Button>
          ) : null}
          <Switch
            aria-label={`Turn ${skill.name} ${skill.enabled ? 'off' : 'on'}`}
            data-testid="skill-row-enabled"
            checked={skill.enabled}
            disabled={busy || needsConfirm}
            onCheckedChange={(enabled) => {
              setBusy(true);
              runSkillCommand(AI_COMMANDS.updateSkill, {
                id: skill.id,
                expectedRevision: skill.revision,
                enabled,
              })
                .catch((error: unknown) =>
                  toast.error('Couldn’t change the skill', {
                    description: userMessage(error),
                  }),
                )
                .finally(() => setBusy(false));
            }}
          />
        </>
      }
    />
  );
}

/** A built-in in the skill editor (read-only except its override fields). */
function BuiltInEditor({
  skillKey,
  takenSlugs,
  onDuplicated,
  onDone,
}: {
  skillKey: BuiltInSkillKey;
  takenSlugs: ReadonlySet<string>;
  onDuplicated: (id: Id<'skl'>) => void;
  onDone: () => void;
}) {
  const view = useQuery({
    queryKey: ['ai', 'builtin-skill', skillKey],
    queryFn: () => getBuiltInSkill(serverConnection().api, skillKey),
    staleTime: 0,
    gcTime: 0,
  });
  if (view.isError)
    return <p className="text-sm text-fg-tertiary">{describeSkillError(view.error)}</p>;
  if (!view.data) return <SkeletonRows count={3} />;
  return (
    <SkillEditor
      key={skillKey}
      builtIn={view.data}
      onDuplicate={() =>
        void duplicateBuiltIn(skillKey, takenSlugs).then((id) => id && onDuplicated(id))
      }
      onDone={onDone}
    />
  );
}

function BuiltInRow({
  skillKey,
  override,
  takenSlugs,
  onDuplicated,
  onOpen,
}: {
  skillKey: BuiltInSkillKey;
  override: AiSkill | undefined;
  takenSlugs: ReadonlySet<string>;
  onDuplicated: (id: Id<'skl'>) => void;
  onOpen: () => void;
}) {
  const info = BUILT_IN_SKILL_INFO[skillKey];
  const [busy, setBusy] = useState(false);
  const setOverride = (patch: { enabled?: boolean; tier?: ModelTier }) => {
    setBusy(true);
    runSkillCommand(AI_COMMANDS.setSkillOverride, { skillKey, ...patch })
      .catch((error: unknown) =>
        toast.error('Couldn’t change the skill', {
          description: userMessage(error),
        }),
      )
      .finally(() => setBusy(false));
  };
  const tier = override?.config.tier;
  return (
    <Row
      data-testid="builtin-row"
      data-skill={skillKey}
      title={info.name}
      meta={info.description}
      onOpen={onOpen}
      openLabel={`Open ${info.name}`}
      openTestId="builtin-open"
      actions={
        <>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={`Duplicate ${info.name} to customize`}
            title="Duplicate to customize"
            data-testid="builtin-duplicate"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void duplicateBuiltIn(skillKey, takenSlugs)
                .then((id) => id && onDuplicated(id))
                .finally(() => setBusy(false));
            }}
          >
            <IconCopy stroke={1.75} />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={`Export ${info.name}`}
            title="Export SKILL.md"
            data-testid="builtin-export"
            onClick={() => void downloadSkill(skillKey)}
          >
            <IconDownload stroke={1.75} />
          </Button>
        </>
      }
      trailing={
        <>
          <FieldSelect
            aria-label={`${info.name} model`}
            data-testid="builtin-tier"
            quiet
            className="hidden sm:inline-flex"
            value={tier ?? ''}
            disabled={busy}
            onChange={(event) => {
              const value = event.target.value as ModelTier;
              if (value) setOverride({ tier: value });
            }}
          >
            <option value="">Default model</option>
            {(['fast', 'standard', 'strong'] as const).map((t) => (
              <option key={t} value={t}>
                {TIER_LABELS[t]}
              </option>
            ))}
          </FieldSelect>
          <Switch
            aria-label={`Turn ${info.name} ${override?.enabled === false ? 'on' : 'off'}`}
            data-testid="builtin-enabled"
            checked={override?.enabled !== false}
            disabled={busy}
            onCheckedChange={(enabled) => setOverride({ enabled })}
          />
        </>
      }
    />
  );
}

export function SkillsPage() {
  const { custom, overrides, ready } = useSkills();
  const [panel, setPanel] = useState<Panel>({ kind: 'list' });
  const back = () => setPanel({ kind: 'list' });
  const taken = new Set(custom.map((s) => s.slug ?? ''));

  if (panel.kind !== 'list') {
    const editing = panel.kind === 'edit' ? custom.find((s) => s.id === panel.id) : undefined;
    return (
      <div data-testid="skill-panel" className="flex flex-col gap-4">
        <EditorBack onClick={back}>All skills</EditorBack>
        {panel.kind === 'new' ? <SkillEditor onDone={back} /> : null}
        {panel.kind === 'edit' ? (
          editing ? (
            <SkillEditor key={editing.id} skill={editing} onDone={back} />
          ) : (
            <SkeletonRows count={3} />
          )
        ) : null}
        {panel.kind === 'builtin' ? (
          <BuiltInEditor
            skillKey={panel.key}
            takenSlugs={taken}
            onDuplicated={(id) => setPanel({ kind: 'edit', id })}
            onDone={back}
          />
        ) : null}
        {panel.kind === 'import' ? (
          <SkillImport onImported={(id) => setPanel({ kind: 'confirm', id })} onCancel={back} />
        ) : null}
        {panel.kind === 'confirm' ? <SkillConfirmScreen id={panel.id} onDone={back} /> : null}
      </div>
    );
  }

  return (
    <>
      <AiSetupNotice />
      <Section
        title="Your skills"
        description="Private to you. Run one as a /command in chat, from a thread, or in an automation."
        action={
          <>
            <Button
              size="sm"
              variant="ghost"
              data-testid="skill-import-open"
              onClick={() => setPanel({ kind: 'import' })}
            >
              <IconUpload stroke={1.75} />
              Import
            </Button>
            <Button size="sm" data-testid="skill-new" onClick={() => setPanel({ kind: 'new' })}>
              <IconPlus stroke={1.75} />
              New skill
            </Button>
          </>
        }
      >
        {!ready ? (
          <SkeletonRows count={2} />
        ) : custom.length === 0 ? (
          <EmptyLine
            data-testid="skills-empty"
            icon={<IconWand stroke={1.5} />}
            title="No skills yet"
            action={
              <Button
                size="sm"
                variant="outline"
                data-testid="skill-new-empty"
                onClick={() => setPanel({ kind: 'new' })}
              >
                <IconPlus aria-hidden />
                New skill
              </Button>
            }
          >
            Write one, import a SKILL.md, or duplicate a built-in.
          </EmptyLine>
        ) : (
          <Rows data-testid="skill-list">
            {custom.map((skill) => (
              <CustomRow
                key={skill.id}
                skill={skill}
                onEdit={() => setPanel({ kind: 'edit', id: skill.id })}
                onConfirm={() => setPanel({ kind: 'confirm', id: skill.id })}
              />
            ))}
          </Rows>
        )}
      </Section>
      <Section
        title="Built-in skills"
        description="Turn them on or off and pick their model. To change one’s instructions, duplicate it."
      >
        <Rows>
          {BUILT_IN_SKILL_KEYS.map((key) => (
            <BuiltInRow
              key={key}
              skillKey={key}
              override={overrides.get(key)}
              takenSlugs={taken}
              onDuplicated={(id) => setPanel({ kind: 'edit', id })}
              onOpen={() => setPanel({ kind: 'builtin', key })}
            />
          ))}
        </Rows>
      </Section>
    </>
  );
}
