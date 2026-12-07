// SPDX-License-Identifier: AGPL-3.0-only

// Chat pieces: message bubbles, plain model text with citation markers, source chips, the prompt
// with slash-command suggestions and Send/Stop. Model text is only ever rendered as text nodes
// (never HTML, links or images).
import { IconArrowUp, IconPlayerStopFilled } from '@tabler/icons-react';
import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import { Button } from '../ui/button.tsx';

export interface AiMessageProps extends React.ComponentProps<'div'> {
  role: 'user' | 'assistant';
}

/** One turn: the user's on the right, the assistant's on the left. */
export function AiMessage({ role, className, children, ...props }: AiMessageProps) {
  return (
    <div
      data-slot="ai-message"
      data-role={role}
      className={cn('flex w-full', role === 'user' ? 'justify-end' : 'justify-start', className)}
      {...props}
    >
      <div
        className={cn(
          'flex max-w-[90%] min-w-0 flex-col gap-2 rounded-lg px-3 py-2 text-sm',
          role === 'user' ? 'bg-selected text-fg' : 'bg-hover text-fg',
        )}
      >
        {children}
      </div>
    </div>
  );
}

export type AiTextSegment = { kind: 'text'; text: string } | { kind: 'cite'; index: number };

export interface AiPlainTextProps extends React.ComponentProps<'div'> {
  segments: readonly AiTextSegment[];
  /** Renders a citation marker (1-based number shown). */
  renderCite?: (index: number) => React.ReactNode;
}

/**
 * Model output as plain text (line breaks kept), with citation markers in place. A marker is kept
 * on the line of the word before it and the punctuation after it, so it never wraps alone.
 */
export function AiPlainText({
  segments: given,
  renderCite,
  className,
  ...props
}: AiPlainTextProps) {
  let segments = given;
  const nodes: React.ReactNode[] = [];
  // Text still to place; its last word may be glued to a marker that follows.
  let pending = '';
  let key = 0;
  const cite = (index: number) => (
    <React.Fragment key={`c${key++}`}>
      {renderCite ? renderCite(index) : `[${index + 1}]`}
    </React.Fragment>
  );
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    if (segment.kind === 'text') {
      pending += segment.text;
      continue;
    }
    // The word before the marker, without the space models often put between them
    // ("final at 42k [1]." reads "final at 42k¹."; the marker keeps its own small margin).
    const tail = /(\S*)[^\S\n]*$/.exec(pending);
    const word = tail?.[1] ?? '';
    const before = pending.slice(0, pending.length - (tail?.[0].length ?? 0));
    if (before) nodes.push(before);
    pending = '';
    const glued: React.ReactNode[] = [word, cite(segment.index)];
    // Further markers right after it, then the punctuation that closes the sentence.
    while (segments[i + 1]?.kind === 'cite') {
      const next = segments[++i] as { kind: 'cite'; index: number };
      glued.push(cite(next.index));
    }
    const after = segments[i + 1];
    if (after?.kind === 'text') {
      const punctuation = /^[.,;:!?)\]»”’]+/.exec(after.text)?.[0] ?? '';
      if (punctuation) {
        glued.push(punctuation);
        segments = [
          ...segments.slice(0, i + 1),
          { kind: 'text', text: after.text.slice(punctuation.length) },
          ...segments.slice(i + 2),
        ];
      }
    }
    nodes.push(
      <span key={`g${key++}`} className="whitespace-nowrap">
        {glued}
      </span>,
    );
  }
  if (pending) nodes.push(pending);
  return (
    <div
      data-slot="ai-text"
      className={cn('leading-relaxed break-words whitespace-pre-wrap', className)}
      {...props}
    >
      {nodes}
    </div>
  );
}

export interface AiCitationMarkProps extends React.ComponentProps<'button'> {
  /** 1-based. */
  number: number;
  /** What it cites (the tooltip and accessible name). */
  label: string;
}

/**
 * A citation marker inside model text: a small numbered chip that sits in the line and opens
 * its source. Disabled when the source is the page already open.
 */
export function AiCitationMark({ number, label, className, ...props }: AiCitationMarkProps) {
  return (
    <button
      type="button"
      data-slot="ai-citation-mark"
      title={label}
      aria-label={`Source ${number}: ${label}`}
      className={cn(
        'ms-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-sm bg-selected px-1 align-text-top text-2xs leading-none font-medium text-fg-secondary tabular-nums outline-none hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:hover:bg-selected disabled:hover:text-fg-secondary',
        className,
      )}
      {...props}
    >
      {number}
    </button>
  );
}

export interface AiCitationChipProps extends React.ComponentProps<'button'> {
  /** 1-based. */
  number: number;
  label: string;
}

/** A source the answer cites; clicking opens it. */
export function AiCitationChip({ number, label, className, ...props }: AiCitationChipProps) {
  return (
    <button
      type="button"
      data-slot="ai-citation"
      className={cn(
        'inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-panel px-1.5 py-0.5 align-baseline text-xs text-fg-secondary outline-none hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60',
        className,
      )}
      {...props}
    >
      <span className="font-medium text-fg-tertiary">{number}</span>
      <span className="truncate">{label}</span>
    </button>
  );
}

/** "Thinking…" while a turn has started but no text has arrived. */
export function AiThinking({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      role="status"
      className={cn('animate-pulse text-sm text-fg-tertiary', className)}
      {...props}
    >
      Thinking…
    </div>
  );
}

export interface AiSuggestion {
  id: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

export interface AiPromptInputProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onStop?: () => void;
  /** A turn is streaming: Send becomes Stop. */
  busy?: boolean;
  placeholder?: string;
  suggestions?: readonly AiSuggestion[];
  onPickSuggestion?: (id: string) => void;
  /** Escape in the empty prompt (minimize). */
  onEscape?: () => void;
  textareaRef?: React.Ref<HTMLTextAreaElement>;
  disabled?: boolean;
}

/** The prompt: Enter sends, Shift+Enter is a new line; slash commands are suggested above it. */
export function AiPromptInput({
  value,
  onChange,
  onSubmit,
  onStop,
  busy = false,
  placeholder = 'Ask about your mail, or type / for commands',
  suggestions = [],
  onPickSuggestion,
  onEscape,
  textareaRef,
  disabled = false,
}: AiPromptInputProps) {
  const [active, setActive] = React.useState(0);
  const shown = suggestions.filter((s) => !s.disabled);
  React.useEffect(() => setActive(0), [suggestions.length]);
  return (
    <div className="flex flex-col gap-1">
      {suggestions.length > 0 ? (
        <ul role="listbox" aria-label="Commands" className="flex flex-col gap-0.5">
          {suggestions.map((s) => {
            const index = shown.indexOf(s);
            return (
              <li key={s.id}>
                <button
                  type="button"
                  role="option"
                  aria-selected={index === active}
                  disabled={s.disabled}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => onPickSuggestion?.(s.id)}
                  className={cn(
                    'flex w-full items-baseline gap-2 rounded-md px-2 py-1 text-left text-sm outline-none hover:bg-hover disabled:opacity-50',
                    index === active && 'bg-hover',
                  )}
                >
                  <span className="font-medium text-fg">{s.label}</span>
                  {s.description ? (
                    <span className="truncate text-xs text-fg-tertiary">{s.description}</span>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
      <div className="flex items-end gap-1.5">
        <textarea
          ref={textareaRef}
          aria-label="Message AI"
          data-testid="ai-prompt"
          rows={1}
          value={value}
          disabled={disabled}
          placeholder={placeholder}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (shown.length > 0 && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
              event.preventDefault();
              setActive(
                (i) => (i + (event.key === 'ArrowDown' ? 1 : shown.length - 1)) % shown.length,
              );
              return;
            }
            if (
              shown.length > 0 &&
              (event.key === 'Tab' || event.key === 'Enter') &&
              !event.shiftKey
            ) {
              event.preventDefault();
              onPickSuggestion?.(shown[Math.min(active, shown.length - 1)]!.id);
              return;
            }
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              if (!busy && value.trim()) onSubmit();
              return;
            }
            if (event.key === 'Escape' && onEscape) {
              event.preventDefault();
              event.stopPropagation();
              onEscape();
            }
          }}
          className="field-sizing-content max-h-40 min-h-9 flex-1 resize-none rounded-lg border border-input bg-transparent px-2.5 py-2 text-sm outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
        />
        {busy ? (
          <Button
            size="icon"
            variant="outline"
            aria-label="Stop"
            data-testid="ai-stop"
            onClick={onStop}
          >
            <IconPlayerStopFilled />
          </Button>
        ) : (
          <Button
            size="icon"
            aria-label="Send"
            data-testid="ai-send"
            disabled={disabled || !value.trim()}
            onClick={onSubmit}
          >
            <IconArrowUp />
          </Button>
        )}
      </div>
    </div>
  );
}
