// SPDX-License-Identifier: AGPL-3.0-only

import { importTheme, themeContrastIssues, type Theme } from '@cophrase/theme';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Textarea,
  toast,
} from '@cophrase/ui';
import { IconAlertTriangle, IconFileUpload } from '@tabler/icons-react';
import { useId, useRef, useState } from 'react';
import { useAppearance } from '../../appearance.tsx';
import { reservedThemeIds, summarizeIssues, uniqueThemeId } from './appearance-logic.ts';
import { userMessage } from '../../errors.ts';

/** Largest theme file read from disk; real ones are a few KB. */
const MAX_FILE_BYTES = 64 * 1024;

/**
 * Import a theme from pasted JSON or a file. Only valid `oklch()` themes are accepted; one that
 * fails a contrast check asks before it is saved. The imported theme is selected.
 */
export function ImportThemeDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const textId = useId();
  const errorId = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const { customThemes, storedThemeIds, saveThemes } = useAppearance();
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<{ theme: Theme; lines: string[] } | null>(null);

  const close = (next: boolean) => {
    onOpenChange(next);
    if (!next) {
      setText('');
      setError(null);
      setWarning(null);
    }
  };

  const save = async (theme: Theme) => {
    try {
      await saveThemes([...customThemes, theme], theme.id);
    } catch (cause) {
      return setError(userMessage(cause));
    }
    close(false);
    toast(`Imported “${theme.name}”`);
  };

  const submit = () => {
    if (warning) return void save(warning.theme);
    const result = importTheme(text, {
      reservedIds: reservedThemeIds(storedThemeIds),
      newId: () => uniqueThemeId(storedThemeIds),
    });
    if (!result.ok) return setError(result.error);
    const issues = themeContrastIssues(result.theme);
    if (issues.length > 0)
      return setWarning({ theme: result.theme, lines: summarizeIssues(issues) });
    void save(result.theme);
  };

  const readFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) return setError('That file is too large to be a theme.');
    setText(await file.text());
    setError(null);
    setWarning(null);
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent data-testid="appearance-import-dialog" className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Import a theme</DialogTitle>
          <DialogDescription>
            Paste a theme’s JSON or choose a file. Colors must be written as oklch().
          </DialogDescription>
        </DialogHeader>
        <Textarea
          id={textId}
          aria-label="Theme JSON"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          data-testid="appearance-import-text"
          rows={9}
          spellCheck={false}
          placeholder={'{\n  "version": 1,\n  "id": "my-theme",\n  "name": "My theme",\n  …\n}'}
          className="max-h-64 font-mono text-xs"
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setError(null);
            setWarning(null);
          }}
        />
        {error ? (
          <p
            id={errorId}
            role="alert"
            data-testid="appearance-import-error"
            className="text-ui text-destructive"
          >
            {error}
          </p>
        ) : null}
        {warning ? (
          <div role="alert" data-testid="appearance-import-warning" className="flex gap-2 text-ui">
            <IconAlertTriangle
              size={16}
              stroke={1.75}
              className="mt-0.5 shrink-0 text-destructive"
            />
            <div className="flex flex-col gap-0.5">
              <p className="font-medium text-fg">Some text in this theme is hard to read</p>
              {warning.lines.map((line) => (
                <p key={line} className="text-xs text-fg-secondary">
                  {line}
                </p>
              ))}
            </div>
          </div>
        ) : null}
        <DialogFooter className="sm:justify-between">
          <Button variant="ghost" size="sm" onClick={() => fileRef.current?.click()}>
            <IconFileUpload size={16} stroke={1.75} />
            Choose file…
          </Button>
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            hidden
            data-testid="appearance-import-file"
            onChange={(event) => {
              void readFile(event.target.files?.[0]);
              event.target.value = '';
            }}
          />
          <div className="flex gap-2">
            <Button variant="ghost" size="sm" onClick={() => close(false)}>
              Cancel
            </Button>
            <Button
              size="sm"
              disabled={!text.trim()}
              data-testid="appearance-import-submit"
              onClick={submit}
            >
              {warning ? 'Import anyway' : 'Import'}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
