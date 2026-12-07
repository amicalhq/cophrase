// SPDX-License-Identifier: AGPL-3.0-only

// A short question with a few answers, for the calendar's "Edit recurring event" (this /
// following / all) and "Send updates to guests?" prompts. The first answer has focus; arrow
// keys move between answers; Escape cancels.
import * as React from 'react';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../ui/alert-dialog.tsx';
import { Button } from '../ui/button.tsx';

export interface Choice<T extends string> {
  id: T;
  label: string;
  /** The primary answer is filled; others are outlined. */
  primary?: boolean;
}

export interface ChoiceDialogProps<T extends string> {
  open: boolean;
  title: string;
  description?: string | null;
  choices: readonly Choice<T>[];
  /** Answers stack vertically (this / following / all) or sit in a row. */
  layout?: 'stack' | 'row';
  onChoose: (id: T) => void;
  onCancel: () => void;
  'data-testid'?: string;
}

export function ChoiceDialog<T extends string>({
  open,
  title,
  description,
  choices,
  layout = 'stack',
  onChoose,
  onCancel,
  'data-testid': testId,
}: ChoiceDialogProps<T>) {
  const refs = React.useRef<(HTMLButtonElement | null)[]>([]);
  const move = (from: number, step: number) => {
    const next = (from + step + choices.length) % choices.length;
    refs.current[next]?.focus();
  };
  const buttons = choices.map((choice, index) => (
    <Button
      key={choice.id}
      ref={(el: HTMLButtonElement | null) => {
        refs.current[index] = el;
      }}
      autoFocus={index === 0}
      variant={choice.primary ? 'default' : layout === 'stack' ? 'secondary' : 'outline'}
      className={layout === 'stack' ? 'h-9 justify-start px-3' : undefined}
      onKeyDown={(e: React.KeyboardEvent) => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
          e.preventDefault();
          move(index, 1);
        } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
          e.preventDefault();
          move(index, -1);
        }
      }}
      onClick={() => onChoose(choice.id)}
    >
      {choice.label}
    </Button>
  ));
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
    >
      <AlertDialogContent data-testid={testId} className="gap-5">
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          {description ? <AlertDialogDescription>{description}</AlertDialogDescription> : null}
        </AlertDialogHeader>
        {layout === 'stack' ? (
          <>
            <div className="flex flex-col gap-1.5" role="group" aria-label={title}>
              {buttons}
            </div>
            <AlertDialogFooter>
              <AlertDialogCancel variant="ghost">Cancel</AlertDialogCancel>
            </AlertDialogFooter>
          </>
        ) : (
          // In a row the answers sit with Cancel, the primary one last (rightmost).
          <AlertDialogFooter>
            <AlertDialogCancel variant="ghost" className="sm:me-auto">
              Cancel
            </AlertDialogCancel>
            <div
              className="flex flex-col-reverse gap-2 sm:flex-row-reverse"
              role="group"
              aria-label={title}
            >
              {buttons}
            </div>
          </AlertDialogFooter>
        )}
      </AlertDialogContent>
    </AlertDialog>
  );
}
