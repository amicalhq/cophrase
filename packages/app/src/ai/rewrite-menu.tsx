// SPDX-License-Identifier: AGPL-3.0-only

// The composer's Rewrite menu: rewrites the selected text with AI (shorter, clearer, friendlier,
// fix grammar, or a custom instruction), or runs one of the user's own composer skills on it, and
// puts the result in place of the selection, as one editor change (the editor's undo restores the
// original). The selection is captured when the menu opens; a selection edited meanwhile is left
// alone.
import {
  REWRITE_PRESET_LABELS,
  runAiTurn,
  surfaceSkills,
  type AiTurnResult,
} from '@cophrase/client';
import { REWRITE_PRESET_KEYS, type AiSkill, type RewritePresetKey } from '@cophrase/contracts';
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
  Input,
  toast,
} from '@cophrase/ui';
import type { ComposerEditorHandle } from '@cophrase/ui/composer';
import { IconSparkles } from '@tabler/icons-react';
import { useRef, useState } from 'react';
import { serverConnection } from '../api.ts';
import { useSkills } from './skills/data.ts';
import { refreshApprovals, useAiAvailable } from './store.ts';
import { aiErrorMessage } from '../errors.ts';

type Editor = NonNullable<ComposerEditorHandle['editor']>;

interface Captured {
  from: number;
  to: number;
  text: string;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (c) =>
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;',
  );
}

/** Plain text as editor HTML: blank lines split paragraphs, single line breaks stay breaks. */
export function textToParagraphs(text: string): string {
  return text
    .trim()
    .split(/\n{2,}/)
    .map((block) => `<p>${block.split('\n').map(escapeHtml).join('<br>')}</p>`)
    .join('');
}

function capture(editor: Editor | null | undefined): Captured | null {
  if (!editor) return null;
  const { from, to, empty } = editor.state.selection;
  if (empty) return null;
  const text = editor.state.doc.textBetween(from, to, '\n\n', '\n').trim();
  return text ? { from, to, text } : null;
}

/** Puts what `run` answers for the captured selection in its place (if it is unchanged). */
async function replaceSelection(
  editor: () => Editor | null | undefined,
  captured: Captured,
  run: () => Promise<AiTurnResult>,
  words: { busy: string; done: string; failed: string },
) {
  const id = `ai-rewrite-${captured.from}`;
  toast(words.busy, { id, duration: 60_000 });
  try {
    const result = await run();
    if (result.approvals.length > 0) {
      refreshApprovals();
      toast(`${words.failed}: it waits for your approval in the AI panel`, { id });
      return;
    }
    if (result.error || !result.text) {
      toast.error(words.failed, {
        id,
        description: aiErrorMessage(result.error ?? 'internal'),
      });
      return;
    }
    const current = editor();
    const still =
      current &&
      current.state.doc.textBetween(captured.from, captured.to, '\n\n', '\n').trim() ===
        captured.text;
    if (!current || !still) {
      toast.error('The text changed while AI was working on it, so it was left as it is', { id });
      return;
    }
    current
      .chain()
      .focus()
      .insertContentAt({ from: captured.from, to: captured.to }, textToParagraphs(result.text))
      .run();
    toast(words.done, { id, duration: 4000 });
  } catch {
    toast.error(words.failed, { id });
  }
}

function rewrite(
  editor: () => Editor | null | undefined,
  captured: Captured,
  preset: RewritePresetKey,
  instruction?: string,
) {
  return replaceSelection(
    editor,
    captured,
    () =>
      runAiTurn(serverConnection().api, {
        text: captured.text,
        skillKey: 'rewrite',
        rewrite: preset === 'custom' ? { preset, instruction: instruction ?? '' } : { preset },
      }),
    { busy: 'Rewriting…', done: 'Rewritten', failed: 'Couldn’t rewrite' },
  );
}

/** Runs one of the user's composer skills on the selection (surface `composer`). */
function runComposerSkill(
  editor: () => Editor | null | undefined,
  captured: Captured,
  skill: AiSkill,
) {
  return replaceSelection(
    editor,
    captured,
    () =>
      runAiTurn(serverConnection().api, {
        text: captured.text,
        skillKey: skill.slug!,
        surface: 'composer',
      }),
    { busy: `${skill.name}…`, done: `${skill.name}: done`, failed: `Couldn’t run ${skill.name}` },
  );
}

/** The user's own composer skills in the menu (text skills that read the selection). */
function ComposerSkillItems({
  editor,
  captured,
}: {
  editor: () => Editor | null | undefined;
  captured: Captured | null;
}) {
  const { custom } = useSkills();
  const mine = surfaceSkills(custom, 'composer');
  if (mine.length === 0) return null;
  return (
    <DropdownMenuGroup>
      <DropdownMenuLabel>Your skills</DropdownMenuLabel>
      {mine.map((skill) => (
        <DropdownMenuItem
          key={skill.id}
          data-testid="composer-skill"
          data-skill={skill.slug ?? ''}
          disabled={!captured}
          onClick={() => {
            if (captured) void runComposerSkill(editor, captured, skill);
          }}
        >
          {skill.name}
        </DropdownMenuItem>
      ))}
    </DropdownMenuGroup>
  );
}

/** The Rewrite button in the composer's footer. */
export function RewriteMenu({ editor }: { editor: () => Editor | null | undefined }) {
  const available = useAiAvailable();
  const [captured, setCaptured] = useState<Captured | null>(null);
  const [custom, setCustom] = useState<Captured | null>(null);
  const [instruction, setInstruction] = useState('');
  const field = useRef<HTMLInputElement>(null);
  if (!available) return null;
  return (
    <>
      <DropdownMenu
        onOpenChange={(open) => {
          if (open) setCaptured(capture(editor()));
        }}
      >
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="sm"
              data-testid="composer-rewrite"
              // Keep the editor's selection: the button must not take focus on mouse down.
              onMouseDown={(event) => event.preventDefault()}
              className="text-fg-tertiary hover:bg-hover hover:text-fg"
            />
          }
        >
          <IconSparkles stroke={1.75} />
          Rewrite
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" side="top">
          <DropdownMenuGroup>
            <DropdownMenuLabel>
              {captured ? 'Rewrite the selection' : 'Select text to rewrite'}
            </DropdownMenuLabel>
            {REWRITE_PRESET_KEYS.map((preset) => (
              <DropdownMenuItem
                key={preset}
                data-testid={`rewrite-${preset}`}
                disabled={!captured}
                onClick={() => {
                  if (!captured) return;
                  if (preset === 'custom') {
                    setInstruction('');
                    setCustom(captured);
                    return;
                  }
                  void rewrite(editor, captured, preset);
                }}
              >
                {REWRITE_PRESET_LABELS[preset]}
              </DropdownMenuItem>
            ))}
          </DropdownMenuGroup>
          <ComposerSkillItems editor={editor} captured={captured} />
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog
        open={custom !== null}
        onOpenChange={(open) => {
          if (!open) setCustom(null);
        }}
      >
        <DialogContent initialFocus={field}>
          <DialogHeader>
            <DialogTitle>Rewrite with your instruction</DialogTitle>
          </DialogHeader>
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              const text = instruction.trim();
              if (!custom || !text) return;
              const target = custom;
              setCustom(null);
              void rewrite(editor, target, 'custom', text);
            }}
          >
            <Input
              ref={field}
              aria-label="Instruction"
              data-testid="rewrite-instruction"
              placeholder="For example: more formal, in French"
              maxLength={500}
              value={instruction}
              onChange={(event) => setInstruction(event.target.value)}
            />
            <DialogFooter>
              <Button type="submit" disabled={!instruction.trim()} data-testid="rewrite-custom-go">
                Rewrite
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
