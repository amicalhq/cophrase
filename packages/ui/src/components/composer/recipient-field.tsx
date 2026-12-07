// SPDX-License-Identifier: AGPL-3.0-only

import { IconX } from '@tabler/icons-react';
import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import { SenderAvatar } from '../app/sender-avatar.tsx';

export interface Recipient {
  email: string;
  name?: string | undefined;
}

export interface RecipientSuggestion extends Recipient {
  /** Extra text after the address (e.g. "Sent 12 times"). */
  detail?: string;
}

const EMAIL = /^[^\s@<>(),;:"[\]]+@[^\s@<>(),;:"[\]]+\.[^\s@<>(),;:"[\]]+$/;

/** A plausible address (the server and the send path validate strictly). */
export function looksLikeEmail(value: string): boolean {
  return value.length <= 320 && EMAIL.test(value);
}

/**
 * Addresses typed or pasted into a recipient field: `a@b.example`, `Name <a@b.example>`,
 * `"Last, First" <a@b.example>`, separated by commas, semicolons or line breaks.
 */
export function parseRecipients(text: string): Recipient[] {
  const out: Recipient[] = [];
  const parts: string[] = [];
  let current = '';
  let quoted = false;
  let angle = false;
  for (const char of text) {
    if (char === '"') quoted = !quoted;
    else if (char === '<' && !quoted) angle = true;
    else if (char === '>' && !quoted) angle = false;
    if ((char === ',' || char === ';' || char === '\n') && !quoted && !angle) {
      parts.push(current);
      current = '';
    } else current += char;
  }
  parts.push(current);
  for (const raw of parts) {
    const part = raw.trim();
    if (!part) continue;
    const match = /^(.*?)<\s*([^<>]+?)\s*>\s*$/.exec(part);
    if (match) {
      const name = match[1]!
        .trim()
        .replace(/^"(.*)"$/, '$1')
        .trim();
      out.push({ email: match[2]!.trim(), ...(name ? { name } : {}) });
    } else out.push({ email: part.replace(/^mailto:/i, '') });
  }
  return out;
}

export interface RecipientFieldProps {
  /** "To", "Cc", "Bcc". */
  label: string;
  value: readonly Recipient[];
  onChange: (next: Recipient[]) => void;
  /** Suggestions for the typed text (contacts). */
  suggest?: (query: string) => Promise<readonly RecipientSuggestion[]>;
  /** Marks a chip as invalid (default: `looksLikeEmail`). */
  isValid?: (recipient: Recipient) => boolean;
  /** Small avatar for a chip or a suggestion; the monogram by default. */
  avatar?: (recipient: Recipient, place: 'chip' | 'suggestion') => React.ReactNode;
  autoFocus?: boolean;
  /** Trailing controls (e.g. "Cc Bcc" toggles). */
  trailing?: React.ReactNode;
  'data-testid'?: string;
  inputRef?: React.Ref<HTMLInputElement>;
  /** Classes for the row (layout inside a form or the composer). */
  className?: string;
  /** Classes for the label column. */
  labelClassName?: string;
}

/** A recipient's monogram (chips, suggestions, the composer's summary line). */
export function RecipientInitials({ recipient }: { recipient: Recipient }) {
  return <SenderAvatar email={recipient.email} name={recipient.name} size={16} />;
}

/** Recipient chips with an autocomplete input (combobox with a listbox of suggestions). */
export function RecipientField({
  label,
  value,
  onChange,
  suggest,
  isValid = (r) => looksLikeEmail(r.email),
  avatar,
  autoFocus,
  trailing,
  'data-testid': testId,
  inputRef,
  className,
  labelClassName,
}: RecipientFieldProps) {
  const id = React.useId();
  const [text, setText] = React.useState('');
  const [suggestions, setSuggestions] = React.useState<readonly RecipientSuggestion[]>([]);
  const [active, setActive] = React.useState(0);
  const [open, setOpen] = React.useState(false);
  const latest = React.useRef({ value, onChange });
  latest.current = { value, onChange };

  React.useEffect(() => {
    const query = text.trim();
    if (!suggest || query.length === 0) {
      setSuggestions([]);
      setOpen(false);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      suggest(query).then(
        (list) => {
          if (cancelled) return;
          const taken = new Set(latest.current.value.map((r) => r.email.toLowerCase()));
          const shown = list.filter((s) => !taken.has(s.email.toLowerCase()));
          setSuggestions(shown);
          setActive(0);
          setOpen(shown.length > 0);
        },
        () => {
          if (!cancelled) setSuggestions([]);
        },
      );
    }, 80);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [text, suggest]);

  const add = (recipients: readonly Recipient[]) => {
    const { value: current, onChange: change } = latest.current;
    const seen = new Set(current.map((r) => r.email.toLowerCase()));
    const next = [...current];
    for (const recipient of recipients) {
      const key = recipient.email.toLowerCase();
      if (!recipient.email || seen.has(key)) continue;
      seen.add(key);
      next.push(recipient);
    }
    change(next);
    setText('');
    setSuggestions([]);
    setOpen(false);
  };

  const commitText = () => {
    if (!text.trim()) return false;
    add(parseRecipients(text));
    return true;
  };

  const remove = (index: number) => {
    const next = [...latest.current.value];
    next.splice(index, 1);
    latest.current.onChange(next);
  };

  const listboxId = `${id}-listbox`;
  const showList = open && suggestions.length > 0;

  return (
    <div
      className={cn('relative flex min-h-9 items-start gap-2 px-4 py-1.5', className)}
      data-testid={testId}
    >
      <label
        htmlFor={`${id}-input`}
        className={cn('shrink-0 pt-1 text-sm text-fg-tertiary', labelClassName)}
      >
        {label}
      </label>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
        {value.map((recipient, index) => {
          const valid = isValid(recipient);
          return (
            <span
              key={`${recipient.email}-${index}`}
              data-testid="recipient-chip"
              data-invalid={valid ? undefined : 'true'}
              title={recipient.name ? `${recipient.name} <${recipient.email}>` : recipient.email}
              className={cn(
                'inline-flex h-6 max-w-full items-center gap-1.5 rounded-md ps-1 pe-0.5 text-ui',
                valid ? 'bg-hover text-fg' : 'bg-destructive/10 text-destructive',
              )}
            >
              {avatar ? avatar(recipient, 'chip') : <RecipientInitials recipient={recipient} />}
              <span className="truncate">{recipient.name || recipient.email}</span>
              <button
                type="button"
                aria-label={`Remove ${recipient.email}`}
                onClick={() => remove(index)}
                className="flex size-4.5 shrink-0 items-center justify-center rounded-sm text-fg-faint outline-none hover:bg-selected hover:text-fg focus-visible:ring-2 focus-visible:ring-ring"
              >
                <IconX className="size-3" stroke={2} />
              </button>
            </span>
          );
        })}
        <input
          id={`${id}-input`}
          ref={inputRef}
          autoFocus={autoFocus}
          role="combobox"
          aria-expanded={showList}
          aria-controls={listboxId}
          aria-autocomplete="list"
          aria-activedescendant={showList ? `${id}-option-${active}` : undefined}
          autoComplete="off"
          spellCheck={false}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onBlur={() => {
            // Commit what was typed when focus leaves the field.
            commitText();
          }}
          onPaste={(event) => {
            const pasted = event.clipboardData.getData('text');
            if (/[,;\n]/.test(pasted)) {
              event.preventDefault();
              add(parseRecipients(`${text}${pasted}`));
            }
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            const mod = event.metaKey || event.ctrlKey;
            if (showList && event.key === 'ArrowDown') {
              event.preventDefault();
              setActive((i) => Math.min(suggestions.length - 1, i + 1));
            } else if (showList && event.key === 'ArrowUp') {
              event.preventDefault();
              setActive((i) => Math.max(0, i - 1));
            } else if (
              !mod &&
              (event.key === 'Enter' || event.key === 'Tab') &&
              showList &&
              suggestions[active]
            ) {
              event.preventDefault();
              const choice = suggestions[active];
              add([{ email: choice.email, ...(choice.name ? { name: choice.name } : {}) }]);
            } else if (!mod && (event.key === 'Enter' || event.key === ',' || event.key === ';')) {
              if (commitText()) event.preventDefault();
              else if (event.key !== 'Enter') event.preventDefault();
            } else if (event.key === 'Tab' && !event.shiftKey) {
              commitText();
            } else if (event.key === 'Backspace' && text === '' && value.length > 0) {
              event.preventDefault();
              remove(value.length - 1);
            } else if (event.key === 'Escape' && showList) {
              // Close the suggestions only; the composer keeps Esc otherwise.
              event.preventDefault();
              event.stopPropagation();
              setOpen(false);
            }
          }}
          className="h-6 min-w-24 flex-1 bg-transparent text-ui text-fg outline-none placeholder:text-fg-faint"
        />
      </div>
      {trailing ? <div className="flex shrink-0 items-center gap-1 pt-0.5">{trailing}</div> : null}
      {showList ? (
        <ul
          id={listboxId}
          role="listbox"
          aria-label={`${label} suggestions`}
          data-testid="recipient-suggestions"
          className="absolute inset-x-4 top-full z-30 mt-1 max-h-64 overflow-y-auto rounded-lg border border-border bg-popover p-1 shadow-popover"
        >
          {suggestions.map((suggestion, index) => (
            <li
              key={suggestion.email}
              id={`${id}-option-${index}`}
              role="option"
              aria-selected={index === active}
              onMouseDown={(event) => {
                event.preventDefault();
                add([
                  {
                    email: suggestion.email,
                    ...(suggestion.name ? { name: suggestion.name } : {}),
                  },
                ]);
              }}
              onMouseEnter={() => setActive(index)}
              className={cn(
                'flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-ui',
                index === active ? 'bg-selected text-fg' : 'text-fg-secondary',
              )}
            >
              {avatar ? (
                avatar(suggestion, 'suggestion')
              ) : (
                <RecipientInitials recipient={suggestion} />
              )}
              <span className="truncate">{suggestion.name || suggestion.email}</span>
              {suggestion.name ? (
                <span className="truncate text-xs text-fg-tertiary">{suggestion.email}</span>
              ) : null}
              {suggestion.detail ? (
                <span className="ms-auto shrink-0 text-xs text-fg-faint">{suggestion.detail}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
