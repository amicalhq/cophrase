// SPDX-License-Identifier: AGPL-3.0-only

// Natural-language rules: the user describes an automation in a sentence, AI compiles it into a
// draft (always "suggest"), and the draft opens in the automation editor for review, with the
// labels it would create marked "will be created" and AI's notes. Compiling saves nothing; a
// refusal says why. Only the editor's save creates the labels and then the automation.
import { compileAutomation, compileRefusalText, isCompiled } from '@cophrase/client';
import type { CompiledAutomation } from '@cophrase/contracts';
import { Button, InlineNotice, Kbd, Textarea } from '@cophrase/ui';
import { IconSparkles } from '@tabler/icons-react';
import { useId, useState } from 'react';
import { serverConnection } from '../../api.ts';
import { aiErrorMessage, userMessage } from '../../errors.ts';
import { AutomationEditor } from '../automations/editor.tsx';
import { refusalInfo } from '../../command-error.ts';

function compileErrorText(error: unknown): string {
  const { code, reason } = refusalInfo(error);
  // The server's own sentence for a draft it couldn't use (`invalid_draft`).
  if (code === 'bad_request') {
    const text = userMessage(error);
    return reason === 'invalid_draft' || !reason ? `${text} Try saying it another way.` : text;
  }
  if (code === 'capability_unavailable') return aiErrorMessage(reason ?? 'not_configured');
  if (code === 'provider_error') return aiErrorMessage('provider_unavailable');
  if (code === 'rate_limited') return 'Too many requests. Try again in a moment.';
  if (code === 'network') return aiErrorMessage('network');
  return 'AI couldn’t turn that into an automation. Try again.';
}

export function RuleBox() {
  const ids = useId();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<{ text: string; notes: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [compiled, setCompiled] = useState<CompiledAutomation | null>(null);

  const compile = async () => {
    setBusy(true);
    setError(null);
    setRefusal(null);
    try {
      const result = await compileAutomation(serverConnection().api, text);
      if (isCompiled(result)) setCompiled(result);
      else setRefusal({ text: compileRefusalText(result.refused), notes: result.notes });
    } catch (failure) {
      setError(compileErrorText(failure));
    } finally {
      setBusy(false);
    }
  };

  if (compiled) {
    return (
      <div className="flex flex-col gap-2" data-testid="rule-review">
        <p className="text-ui text-fg-tertiary">
          Review what AI understood. Nothing is saved until you add it.
        </p>
        <AutomationEditor
          draft={compiled.draft}
          newLabels={compiled.newLabels}
          notes={compiled.notes}
          onDone={(saved) => {
            setCompiled(null);
            if (saved) setText('');
          }}
        />
      </div>
    );
  }

  return (
    <form
      data-testid="rule-box"
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        void compile();
      }}
    >
      <Textarea
        id={`${ids}-rule`}
        aria-label="Describe it"
        data-testid="rule-text"
        rows={2}
        maxLength={500}
        placeholder="When a receipt arrives, label it Receipts and archive it"
        value={text}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }}
        onChange={(event) => {
          setRefusal(null);
          setError(null);
          setText(event.target.value);
        }}
      />
      {refusal ? (
        <InlineNotice data-testid="rule-refused" role="alert">
          <div>{refusal.text}</div>
          {refusal.notes.length > 0 ? (
            <ul className="mt-1 list-disc ps-4 text-xs">
              {refusal.notes.map((note, i) => (
                <li key={i}>{note}</li>
              ))}
            </ul>
          ) : null}
        </InlineNotice>
      ) : null}
      {error ? (
        <p role="alert" data-testid="rule-error" className="text-ui text-destructive">
          {error}
        </p>
      ) : null}
      <div>
        <Button
          type="submit"
          size="sm"
          variant="outline"
          data-testid="rule-compile"
          disabled={busy || text.trim() === ''}
        >
          <IconSparkles aria-hidden />
          {busy ? 'Working…' : 'Draft it with AI'}
          <Kbd aria-hidden>⌘↵</Kbd>
        </Button>
      </div>
    </form>
  );
}
