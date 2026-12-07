// SPDX-License-Identifier: AGPL-3.0-only

// Importing a `SKILL.md`: pick or paste the file, preview what it would create (saving nothing),
// import it (a disabled skill with no approvals), then the confirmation screen: the tools it may
// call with their effects, what it reads, its output (and schema) and where it runs, with its
// instructions shown as untrusted text. Only "Confirm and turn on" lets it run.
import {
  EFFECT_NOTES,
  OUTPUT_LABELS,
  previewSkillImport,
  skillConfirmationView,
  SURFACE_LABELS,
  toolBlurb,
  toolTitle,
} from '@cophrase/client';
import {
  AI_COMMANDS,
  ImportSkillResult,
  SKILL_FILE_MAX_BYTES,
  type SkillImportPreview,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import { Button, InlineNotice, SkeletonRows, Textarea, toast } from '@cophrase/ui';
import { IconShield, IconShieldCheck } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { serverConnection } from '../../api.ts';
import { EditorActions, EffectBadge, Properties, PropertyRow } from '../parts.tsx';
import { refusalInfo } from '../../command-error.ts';
import { describeSkillError, runSkillCommand } from './data.ts';
import { userMessage } from '../../errors.ts';

/** What the user is asked to confirm (shared by the preview and the saved skill's screen). */
export function ConfirmationDetails({ view }: { view: SkillImportPreview }) {
  const { confirmation } = view;
  // What can change things first, then what only reads.
  const tools = [...confirmation.tools].sort(
    (a, b) => Number(a.effect === 'read') - Number(b.effect === 'read'),
  );
  return (
    <div className="flex flex-col gap-5" data-testid="skill-confirmation">
      <div className="flex flex-col gap-0.5">
        <h3 className="text-xl font-semibold tracking-tight text-fg" data-testid="confirm-name">
          {view.name}
        </h3>
        <p className="text-ui text-fg-tertiary">
          /{view.slug}
          {view.description ? ` · ${view.description}` : ''}
        </p>
      </div>
      <Properties>
        <PropertyRow label="Can use" align="start">
          {tools.length === 0 ? (
            <p className="pt-1.5 text-ui text-fg-tertiary" data-testid="confirm-no-tools">
              No tools. It only answers.
            </p>
          ) : (
            <ul className="flex flex-col gap-1.5 pt-1" data-testid="confirm-tools">
              {tools.map((tool) => (
                <li
                  key={tool.key}
                  data-testid="confirm-tool"
                  data-effect={tool.effect}
                  className="flex flex-col"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-ui font-medium text-fg">{toolTitle(tool.key)}</span>
                    <EffectBadge effect={tool.effect} />
                  </div>
                  <span className="text-xs text-fg-tertiary">
                    {toolBlurb(tool.key) || EFFECT_NOTES[tool.effect]}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </PropertyRow>
        <PropertyRow label="Reads" align="start">
          {view.contextLabels.length === 0 ? (
            <p className="pt-1.5 text-ui text-fg-secondary">Only the message you give it.</p>
          ) : (
            <ul
              className="flex flex-col gap-0.5 pt-1.5 text-ui text-fg"
              data-testid="confirm-context"
            >
              {view.contextLabels.map((label, i) => (
                <li key={i}>{label}</li>
              ))}
            </ul>
          )}
        </PropertyRow>
        <PropertyRow label="Answers with" align="start">
          <p className="pt-1.5 text-ui text-fg" data-testid="confirm-output">
            {OUTPUT_LABELS[confirmation.output]}
          </p>
          {confirmation.outputSchema ? (
            <pre
              data-testid="confirm-output-schema"
              className="max-h-48 overflow-auto rounded-md bg-hover p-3 font-mono text-xs text-fg-secondary"
            >
              {JSON.stringify(confirmation.outputSchema, null, 2)}
            </pre>
          ) : null}
        </PropertyRow>
        <PropertyRow label="Runs in" align="start">
          <p className="pt-1.5 text-ui text-fg" data-testid="confirm-surfaces">
            {confirmation.surfaces.map((s) => SURFACE_LABELS[s]).join(', ') || 'Nowhere'}
          </p>
        </PropertyRow>
        {view.notes.length > 0 ? (
          <PropertyRow label="Notes" align="start">
            <ul
              className="flex flex-col gap-0.5 pt-1.5 text-ui text-fg-secondary"
              data-testid="confirm-notes"
            >
              {view.notes.map((note, i) => (
                <li key={i}>{note}</li>
              ))}
            </ul>
          </PropertyRow>
        ) : null}
        <PropertyRow
          label="Instructions"
          align="start"
          hint="From the file, as written by whoever made it. AI treats them as untrusted, and changes still ask you first."
        >
          <pre
            data-testid="confirm-prompt"
            className="max-h-60 overflow-auto rounded-md bg-hover p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-fg-secondary"
          >
            {view.prompt}
          </pre>
        </PropertyRow>
      </Properties>
    </div>
  );
}

/** The saved skill's confirmation screen: "Confirm and turn on" for its current revision. */
export function SkillConfirmScreen({ id, onDone }: { id: Id<'skl'>; onDone: () => void }) {
  const view = useQuery({
    queryKey: ['ai', 'skill-confirmation', id],
    queryFn: () => skillConfirmationView(serverConnection().api, id),
    staleTime: 0,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (view.isError)
    return (
      <p role="alert" className="text-sm text-destructive">
        {describeSkillError(view.error)}
      </p>
    );
  if (!view.data) return <SkeletonRows count={4} />;
  const data = view.data;
  return (
    <div className="flex flex-col gap-5" data-testid="skill-confirm-screen">
      <InlineNotice icon={data.confirmed ? <IconShieldCheck /> : <IconShield />}>
        {data.confirmed
          ? 'You confirmed this skill. It runs as shown.'
          : 'This skill came from a file. It stays off until you confirm what it can do.'}
      </InlineNotice>
      <ConfirmationDetails view={data} />
      {error ? (
        <p role="alert" data-testid="skill-confirm-error" className="text-ui text-destructive">
          {error}
        </p>
      ) : null}
      <EditorActions>
        {data.confirmed ? null : (
          <Button
            size="sm"
            data-testid="skill-confirm"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              setError(null);
              runSkillCommand(AI_COMMANDS.confirmSkill, { id: data.id, revision: data.revision })
                .then(() => {
                  toast.success(`/${data.slug} is on`);
                  onDone();
                })
                .catch((failure: unknown) => {
                  // The skill changed since this screen loaded: show what it is now, to confirm
                  // that instead.
                  if (
                    refusalInfo(failure instanceof Error ? failure.cause : failure).code ===
                    'revision_mismatch'
                  ) {
                    setError('This skill changed since you opened it. Review it again below.');
                    void view.refetch();
                    return;
                  }
                  setError(userMessage(failure));
                })
                .finally(() => setBusy(false));
            }}
          >
            Confirm and turn on
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={onDone}>
          {data.confirmed ? 'Close' : 'Not now'}
        </Button>
      </EditorActions>
    </div>
  );
}

/** Pick or paste a file → preview → import → the confirmation screen. */
export function SkillImport({
  onImported,
  onCancel,
}: {
  onImported: (id: Id<'skl'>) => void;
  onCancel: () => void;
}) {
  const ids = useId();
  const [file, setFile] = useState('');
  const [preview, setPreview] = useState<SkillImportPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const readFile = async (picked: File | undefined) => {
    setError(null);
    setPreview(null);
    if (!picked) return;
    if (picked.size > SKILL_FILE_MAX_BYTES) {
      setError('That file is too large. A SKILL.md file is at most 64 KB.');
      return;
    }
    setFile(await picked.text());
  };

  const runPreview = async () => {
    setBusy(true);
    setError(null);
    try {
      setPreview(await previewSkillImport(serverConnection().api, file));
    } catch (failure) {
      setError(describeSkillError(failure));
    } finally {
      setBusy(false);
    }
  };

  const runImport = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = ImportSkillResult.parse(
        await runSkillCommand(AI_COMMANDS.importSkill, { id: newId('skl'), file }),
      );
      onImported(result.id);
    } catch (failure) {
      setError(userMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-5" data-testid="skill-import">
      {preview ? (
        <>
          <ConfirmationDetails view={preview} />
          <p className="text-ui text-fg-tertiary">
            Importing adds it turned off. You confirm what it can do on the next screen.
          </p>
        </>
      ) : (
        <>
          <div className="flex flex-col gap-0.5">
            <h3 className="text-xl font-semibold tracking-tight text-fg">Import a skill</h3>
            <p className="text-ui text-fg-tertiary">
              From a SKILL.md file. You see what it can do before anything is saved.
            </p>
          </div>
          <Properties>
            <PropertyRow label="File" htmlFor={`${ids}-file`}>
              <input
                id={`${ids}-file`}
                type="file"
                accept=".md,text/markdown,text/plain"
                data-testid="skill-import-file"
                className="text-ui text-fg-secondary file:me-3 file:h-7 file:cursor-pointer file:rounded-md file:border file:border-border file:bg-panel file:px-2.5 file:text-ui file:font-medium file:text-fg hover:file:bg-hover"
                onChange={(event) => void readFile(event.currentTarget.files?.[0])}
              />
            </PropertyRow>
            <PropertyRow label="Or paste it" htmlFor={`${ids}-text`} align="start">
              <Textarea
                id={`${ids}-text`}
                data-testid="skill-import-text"
                rows={8}
                className="font-mono text-xs"
                placeholder={'---\nname: …\n---'}
                value={file}
                onChange={(event) => {
                  setPreview(null);
                  setFile(event.target.value);
                }}
              />
            </PropertyRow>
          </Properties>
        </>
      )}
      {error ? (
        <p role="alert" data-testid="skill-import-error" className="text-ui text-destructive">
          {error}
        </p>
      ) : null}
      <EditorActions>
        {preview ? (
          <Button
            size="sm"
            data-testid="skill-import-confirm"
            disabled={busy}
            onClick={() => void runImport()}
          >
            Import
          </Button>
        ) : (
          <Button
            size="sm"
            data-testid="skill-import-preview"
            disabled={busy || file.trim() === ''}
            onClick={() => void runPreview()}
          >
            Preview
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={preview ? () => setPreview(null) : onCancel}>
          {preview ? 'Back' : 'Cancel'}
        </Button>
      </EditorActions>
    </div>
  );
}
