// SPDX-License-Identifier: AGPL-3.0-only

// Settings > Memories: what AI remembers about how you like to work, and your writing style. AI
// only proposes (from your own sent mail and your own chat turns); nothing counts until you
// accept it. A proposal shows where it came from and, when it needs a closer look, why. Accepting
// a writing style replaces the current one, so that asks first.
import { AI_COMMANDS, MEMORY_LIMITS, type AiMemory, type MemoryKind } from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Card,
  CardRow,
  SkeletonRows,
  Switch,
  Textarea,
  toast,
} from '@cophrase/ui';
import {
  IconAlertTriangle,
  IconBrain,
  IconCheck,
  IconPencil,
  IconSparkles,
} from '@tabler/icons-react';
import { useId, useState } from 'react';
import { ConfirmRemoveButton } from '../../routes/settings/signatures-ui.tsx';
import {
  EditorActions,
  EditorForm,
  EmptyLine,
  Row,
  RowDelete,
  Rows,
  SaveButton,
  Section,
} from '../parts.tsx';
import { describeAiError, runAiCommand } from './api.ts';
import { refusalInfo } from '../../command-error.ts';
import { useAiSettings } from './data.ts';
import { useMemories } from './memory-webhook-data.ts';
import {
  extractErrorText,
  memoriesOn,
  memorySourceText,
  orderedFlags,
  REVIEW_FLAG_TEXT,
} from './memory-webhook-logic.ts';

const limitOf = (kind: MemoryKind) =>
  kind === 'writing_style' ? MEMORY_LIMITS.writingStyleChars : MEMORY_LIMITS.memoryChars;

const report = (title: string) => (error: unknown) =>
  toast.error(title, { description: describeAiError(error) });

/** Reports a refusal and rethrows, so a confirm dialog stays open. */
const failing = (title: string) => (error: unknown) => {
  report(title)(error);
  throw error;
};

function useSplit() {
  const { memories, ready } = useMemories();
  return {
    ready,
    accepted: memories.filter((m) => m.kind === 'memory' && m.state === 'accepted'),
    proposed: memories.filter((m) => m.kind === 'memory' && m.state === 'proposed'),
    style: memories.find((m) => m.kind === 'writing_style' && m.state === 'accepted'),
    styleProposal: memories.find((m) => m.kind === 'writing_style' && m.state === 'proposed'),
  };
}

function Flags({ memory }: { memory: AiMemory }) {
  return (
    <>
      {orderedFlags(memory.reviewFlags).map((flag) => (
        <p
          key={flag}
          data-testid={`memory-flag-${flag}`}
          className="flex gap-1.5 text-xs text-event-amber-text"
        >
          <IconAlertTriangle aria-hidden className="mt-px size-3.5 shrink-0" stroke={1.75} />
          <span>{REVIEW_FLAG_TEXT[flag]}</span>
        </p>
      ))}
    </>
  );
}

/** A textarea with Save and Cancel, for adding or editing one memory or the style. */
function TextEditor({
  kind,
  initial,
  saveLabel,
  testId,
  onSave,
  onCancel,
  placeholder,
}: {
  kind: MemoryKind;
  initial: string;
  saveLabel: string;
  testId: string;
  onSave: (text: string) => Promise<void>;
  onCancel?: () => void;
  placeholder?: string;
}) {
  const ids = useId();
  const [text, setText] = useState(initial);
  const [busy, setBusy] = useState(false);
  const trimmed = text.trim();
  return (
    <EditorForm
      className="gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (trimmed === '') return;
        setBusy(true);
        onSave(trimmed)
          .then(() => setText(initial === '' ? '' : trimmed))
          .catch(() => undefined)
          .finally(() => setBusy(false));
      }}
    >
      <label htmlFor={`${ids}-text`} className="sr-only">
        {kind === 'writing_style' ? 'Writing style' : 'Memory'}
      </label>
      <Textarea
        id={`${ids}-text`}
        data-testid={`${testId}-text`}
        rows={kind === 'writing_style' ? 5 : 1}
        maxLength={limitOf(kind)}
        placeholder={placeholder}
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      <EditorActions>
        <SaveButton
          data-testid={`${testId}-save`}
          disabled={busy || trimmed === '' || trimmed === initial}
        >
          {saveLabel}
        </SaveButton>
        {onCancel ? (
          <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
      </EditorActions>
    </EditorForm>
  );
}

const addMemory = (kind: MemoryKind, text: string) =>
  runAiCommand(AI_COMMANDS.addMemory, { id: newId('amr'), kind, text });

/** An accepted memory: its text, Edit (a new row replaces it) and Delete. */
function AcceptedRow({ memory }: { memory: AiMemory }) {
  const [editing, setEditing] = useState(false);
  if (editing) {
    return (
      <li data-testid="memory-row" className="rounded-md bg-hover/60 p-2">
        <TextEditor
          kind="memory"
          initial={memory.text}
          saveLabel="Save"
          testId="memory-edit"
          onCancel={() => setEditing(false)}
          onSave={async (text) => {
            try {
              // No update command: the old row goes first (so the limit never blocks an edit),
              // then the new text is added; a refusal puts the old text back.
              await runAiCommand(AI_COMMANDS.deleteMemory, { id: memory.id });
              try {
                await addMemory('memory', text);
              } catch (failure) {
                await addMemory('memory', memory.text).catch(() => undefined);
                throw failure;
              }
              setEditing(false);
            } catch (error) {
              report('Couldn’t save the memory')(error);
              throw error;
            }
          }}
        />
      </li>
    );
  }
  return (
    <Row
      data-testid="memory-row"
      wrap
      title={<span data-testid="memory-text">{memory.text}</span>}
      onOpen={() => setEditing(true)}
      openLabel={`Edit memory: ${memory.text}`}
      actions={
        <RowDelete
          ariaLabel={`Delete memory: ${memory.text}`}
          title="Delete this memory?"
          description={memory.text}
          confirmLabel="Delete memory"
          onConfirm={() =>
            runAiCommand(AI_COMMANDS.deleteMemory, { id: memory.id }).catch(
              failing('Couldn’t delete the memory'),
            )
          }
        />
      }
    />
  );
}

/** A proposal: where it came from, why it needs a look, Accept (optionally edited) or Reject. */
function ProposalRow({
  memory,
  replacesStyle,
}: {
  memory: AiMemory;
  /** Accepting replaces a writing style already in use. */
  replacesStyle: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  const decide = async (accept: boolean, text?: string) => {
    setBusy(true);
    try {
      await runAiCommand(AI_COMMANDS.decideMemory, {
        id: memory.id,
        accept,
        ...(text !== undefined && text !== memory.text ? { text } : {}),
      });
      toast.success(accept ? 'Accepted' : 'Rejected');
      setConfirming(false);
    } catch (error) {
      report(accept ? 'Couldn’t accept it' : 'Couldn’t reject it')(error);
    } finally {
      setBusy(false);
    }
  };
  const [draft, setDraft] = useState(memory.text);
  const accept = (text?: string) => {
    if (replacesStyle) {
      setDraft(text ?? memory.text);
      setConfirming(true);
    } else void decide(true, text);
  };

  return (
    <li
      data-testid="proposal-row"
      data-kind={memory.kind}
      className="flex flex-col gap-1.5 rounded-md px-2 py-2"
    >
      {editing ? (
        <TextEditor
          kind={memory.kind}
          initial={memory.text}
          saveLabel="Accept edited text"
          testId="proposal-edit"
          onCancel={() => setEditing(false)}
          onSave={(text) => {
            accept(text);
            setEditing(false);
            return Promise.resolve();
          }}
        />
      ) : (
        <div className="flex items-start gap-3">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <p className="text-ui whitespace-pre-wrap text-fg" data-testid="proposal-text">
              {memory.text}
            </p>
            <span
              className="text-xs text-fg-tertiary"
              data-testid="proposal-source"
              data-source={memory.source}
            >
              {memorySourceText(memory.source)}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              size="xs"
              variant="ghost"
              data-testid="proposal-reject"
              disabled={busy}
              onClick={() => void decide(false)}
            >
              Reject
            </Button>
            <Button
              size="xs"
              variant="ghost"
              data-testid="proposal-edit-button"
              disabled={busy}
              onClick={() => setEditing(true)}
            >
              Edit
            </Button>
            <Button
              size="xs"
              variant="outline"
              data-testid="proposal-accept"
              disabled={busy}
              onClick={() => accept()}
            >
              <IconCheck aria-hidden />
              Accept
            </Button>
          </div>
        </div>
      )}
      <Flags memory={memory} />
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent data-testid="style-replace-confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>Replace your writing style?</AlertDialogTitle>
            <AlertDialogDescription>
              Accepting this replaces the writing style AI uses now. You can extract or write
              another any time.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep my current style</AlertDialogCancel>
            <Button
              data-testid="style-replace-accept"
              disabled={busy}
              onClick={() => void decide(true, draft)}
            >
              Replace it
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </li>
  );
}

function SettingCard() {
  const { value: settings, ready, patch } = useAiSettings();
  const on = memoriesOn(settings.memories.enabled);
  const ids = useId();
  return (
    <Card data-testid="memories-setting">
      <CardRow
        label="Use my memories and writing style"
        description="Skills that write for you read them. They shape only the text, never what AI may do."
        htmlFor={`${ids}-on`}
      >
        <Switch
          id={`${ids}-on`}
          data-testid="memories-enabled"
          checked={on}
          disabled={!ready}
          onCheckedChange={(checked) =>
            void patch({ memories: { enabled: checked } }).catch(report('Couldn’t save'))
          }
        />
      </CardRow>
    </Card>
  );
}

function StyleCard({
  style,
  proposal,
}: {
  style: AiMemory | undefined;
  proposal: AiMemory | undefined;
}) {
  const [extracting, setExtracting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);

  const extract = async () => {
    setExtracting(true);
    setError(null);
    try {
      await runAiCommand(AI_COMMANDS.extractMemories, { kind: 'writing_style' });
      toast.success('A writing style was proposed. Review it below.');
    } catch (failure) {
      const { code, reason } = refusalInfo(failure);
      setError(extractErrorText(code, reason));
    } finally {
      setExtracting(false);
    }
  };

  return (
    <Section
      data-testid="writing-style"
      title="Writing style"
      description="How you write, so drafts sound like you. AI reads only your own words in sent mail, never quoted or forwarded text."
      contentClassName="gap-3"
    >
      {style && !editing ? (
        <div className="flex flex-col gap-2" data-testid="style-current">
          <p
            className="rounded-md bg-hover px-3 py-2 text-ui whitespace-pre-wrap text-fg"
            data-testid="style-text"
          >
            {style.text}
          </p>
          <div className="flex gap-1">
            <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
              Edit style
            </Button>
            <ConfirmRemoveButton
              label="Delete style"
              ariaLabel="Delete writing style"
              title="Delete your writing style?"
              description="AI stops using it until you accept or write another."
              confirmLabel="Delete style"
              onConfirm={() =>
                runAiCommand(AI_COMMANDS.deleteMemory, { id: style.id }).catch(
                  failing('Couldn’t delete the style'),
                )
              }
            />
          </div>
        </div>
      ) : editing && style ? (
        <TextEditor
          kind="writing_style"
          initial={style.text}
          saveLabel="Save style"
          testId="style-edit"
          onCancel={() => setEditing(false)}
          onSave={async (text) => {
            try {
              await addMemory('writing_style', text);
              setEditing(false);
            } catch (failure) {
              report('Couldn’t save the style')(failure);
              throw failure;
            }
          }}
        />
      ) : (
        <EmptyLine
          data-testid="style-empty"
          icon={<IconPencil stroke={1.5} />}
          title="No writing style yet"
        >
          Extract it from your sent mail, or write it yourself.
        </EmptyLine>
      )}
      {proposal ? (
        <ul data-testid="style-proposal" className="-mx-2 rounded-md bg-hover/60">
          <ProposalRow memory={proposal} replacesStyle={style !== undefined} />
        </ul>
      ) : null}
      <div className="flex flex-wrap items-center gap-1">
        <Button
          size="sm"
          variant="outline"
          data-testid="style-extract"
          disabled={extracting}
          onClick={() => void extract()}
        >
          <IconSparkles aria-hidden />
          {extracting ? 'Reading your sent mail…' : 'Extract my writing style'}
        </Button>
        {style === undefined && !editing ? <StyleWriter /> : null}
      </div>
      {error ? (
        <p role="alert" data-testid="style-extract-error" className="text-ui text-destructive">
          {error}
        </p>
      ) : null}
    </Section>
  );
}

/** Write a style by hand when there is none yet. */
function StyleWriter() {
  const [open, setOpen] = useState(false);
  if (!open) {
    return (
      <Button size="sm" variant="ghost" data-testid="style-write" onClick={() => setOpen(true)}>
        Write it myself
      </Button>
    );
  }
  return (
    <div className="w-full">
      <TextEditor
        kind="writing_style"
        initial=""
        saveLabel="Save style"
        testId="style-write-form"
        onCancel={() => setOpen(false)}
        onSave={async (text) => {
          try {
            await addMemory('writing_style', text);
            setOpen(false);
          } catch (failure) {
            report('Couldn’t save the style')(failure);
            throw failure;
          }
        }}
      />
    </div>
  );
}

function ProposalsCard({ proposals }: { proposals: AiMemory[] }) {
  if (proposals.length === 0) return null;
  return (
    <Section
      data-testid="memory-proposals"
      title={`To review · ${proposals.length}`}
      description="AI proposed these from what you wrote. Nothing is used until you accept it."
    >
      <Rows>
        {proposals.map((memory) => (
          <ProposalRow key={memory.id} memory={memory} replacesStyle={false} />
        ))}
      </Rows>
    </Section>
  );
}

function AcceptedCard({ accepted }: { accepted: AiMemory[] }) {
  return (
    <Section
      data-testid="memory-list"
      title="Your memories"
      description={`Short notes on how you like to work. Up to ${MEMORY_LIMITS.acceptedMemories}, each at most ${MEMORY_LIMITS.memoryChars} characters.`}
      contentClassName="gap-3"
    >
      {accepted.length === 0 ? (
        <EmptyLine
          data-testid="memories-empty"
          icon={<IconBrain stroke={1.5} />}
          title="No memories yet"
        >
          Add a note below, or accept what AI proposes.
        </EmptyLine>
      ) : (
        <Rows>
          {accepted.map((memory) => (
            <AcceptedRow key={memory.id} memory={memory} />
          ))}
        </Rows>
      )}
      <TextEditor
        kind="memory"
        initial=""
        saveLabel="Add memory"
        placeholder="Prefers short replies, signs off with “Thanks”…"
        testId="memory-add"
        onSave={async (text) => {
          try {
            await addMemory('memory', text);
          } catch (failure) {
            report('Couldn’t add the memory')(failure);
            throw failure;
          }
        }}
      />
    </Section>
  );
}

export function MemoriesPage() {
  const { ready, accepted, proposed, style, styleProposal } = useSplit();
  if (!ready) return <SkeletonRows count={4} />;
  return (
    <>
      <SettingCard />
      <ProposalsCard proposals={proposed} />
      <AcceptedCard accepted={accepted} />
      <StyleCard style={style} proposal={styleProposal} />
    </>
  );
}
