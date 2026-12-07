// SPDX-License-Identifier: AGPL-3.0-only

// Dialogs for workspaces: renaming a label that exists in several workspaces. Presentational: the
// app passes what to show and does the work in the callbacks. Each dialog starts fresh every time
// it opens (its inner body is keyed by the opening).
import { IconLoader2 } from '@tabler/icons-react';
import * as React from 'react';
import { Button } from '../ui/button.tsx';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog.tsx';
import { Input } from '../ui/input.tsx';
import { Label } from '../ui/label.tsx';
import type { WorkspaceSummary } from './workspaces.tsx';

interface DialogBaseProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** A key that changes each time `open` turns true, so a keyed body starts with fresh state. */
function useOpenKey(open: boolean): number {
  const [state, setState] = React.useState({ open, key: 0 });
  if (state.open !== open) setState({ open, key: open ? state.key + 1 : state.key });
  return state.key;
}

// ---- Label rename ----------------------------------------------------------------------------

export interface LabelRenameDialogProps extends DialogBaseProps {
  /** The label's current name. */
  name: string;
  /** Workspaces where the rename applies. */
  appliesIn: WorkspaceSummary[];
  /**
   * Workspaces that have the label but where you can't rename it: it splits into two labels,
   * and the dialog says so.
   */
  notIn?: WorkspaceSummary[];
  pending?: boolean;
  error?: React.ReactNode;
  onRename: (name: string) => void;
}

function workspaceList(workspaces: WorkspaceSummary[]): string {
  const names = workspaces.map((w) => w.name);
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** Rename a label merged across workspaces: says where it applies and warns of a split. */
export function LabelRenameDialog({ open, onOpenChange, ...props }: LabelRenameDialogProps) {
  const key = useOpenKey(open);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="label-rename-dialog">
        <LabelRenameBody key={key} onCancel={() => onOpenChange(false)} {...props} />
      </DialogContent>
    </Dialog>
  );
}

function LabelRenameBody({
  name,
  appliesIn,
  notIn = [],
  pending = false,
  error,
  onRename,
  onCancel,
}: Omit<LabelRenameDialogProps, 'open' | 'onOpenChange'> & { onCancel: () => void }) {
  const [value, setValue] = React.useState(name);
  const id = React.useId();
  const next = value.trim();
  const canSubmit = !pending && next !== '' && next !== name;
  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSubmit) onRename(next);
      }}
    >
      <DialogHeader>
        <DialogTitle>Rename “{name}”</DialogTitle>
        <DialogDescription data-testid="label-rename-applies">
          Renames it in {workspaceList(appliesIn)}.
        </DialogDescription>
      </DialogHeader>
      <div className="grid gap-1.5">
        <Label htmlFor={id}>Name</Label>
        <Input
          id={id}
          value={value}
          autoFocus
          aria-invalid={error ? true : undefined}
          onChange={(event) => setValue(event.target.value)}
        />
        {error ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </div>
      {notIn.length > 0 ? (
        <p
          data-testid="label-rename-split"
          className="rounded-md bg-warning-soft px-3 py-2 text-xs text-warning-text"
        >
          {workspaceList(notIn)} {notIn.length > 1 ? 'keep' : 'keeps'} “{name}”, so your sidebar
          will show two labels: “{next || name}” and “{name}”.
        </p>
      ) : null}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={!canSubmit} data-testid="label-rename-submit">
          {pending ? <IconLoader2 className="animate-spin" /> : null}
          Rename
        </Button>
      </DialogFooter>
    </form>
  );
}
