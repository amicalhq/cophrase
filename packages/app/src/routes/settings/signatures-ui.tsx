// SPDX-License-Identifier: AGPL-3.0-only

// Small pieces shared by the Signatures, Templates and Identities screens: a row menu whose
// remove item asks first, and inline-editor focus (the editor's first field takes focus when it opens; the
// button that opened it gets focus back when it closes).
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  DropdownMenuItem,
  SettingsRowMenu,
} from '@cophrase/ui';
import { useCallback, useEffect, useRef, useState } from 'react';

interface ConfirmRemoveProps {
  title: string;
  description: string;
  confirmLabel: string;
  /** Resolves when done; a rejection keeps the dialog open (the caller shows the error). */
  onConfirm: () => Promise<unknown>;
}

/** Asks before removing something; opened from a row's menu. */
export function ConfirmRemoveDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  onConfirm,
}: ConfirmRemoveProps & { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [pending, setPending] = useState(false);
  const confirm = async () => {
    setPending(true);
    try {
      await onConfirm();
      onOpenChange(false);
    } catch {
      // Reported by the caller; the dialog stays so the user can retry or cancel.
    } finally {
      setPending(false);
    }
  };
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent data-testid="confirm-remove">
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <Button variant="destructive" disabled={pending} onClick={() => void confirm()}>
            {confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** A visible button that asks before removing. */
export function ConfirmRemoveButton({
  label,
  ariaLabel,
  ...remove
}: ConfirmRemoveProps & { label: string; ariaLabel: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" variant="ghost" aria-label={ariaLabel} onClick={() => setOpen(true)}>
        {label}
      </Button>
      <ConfirmRemoveDialog open={open} onOpenChange={setOpen} {...remove} />
    </>
  );
}

/**
 * A row's trailing "…" menu with an optional Edit item and a Remove item that asks first.
 * The trigger carries `data-edit-target`, so an inline editor opened from it hands focus back.
 */
export function RowActions({
  name,
  editTarget,
  onEdit,
  removeLabel,
  remove,
}: {
  /** What the row is called, for the menu's accessible name ("Actions for …"). */
  name: string;
  editTarget?: string;
  onEdit?: () => void;
  /** The menu item, e.g. "Delete…". */
  removeLabel: string;
  remove: ConfirmRemoveProps;
}) {
  const [confirming, setConfirming] = useState(false);
  return (
    <>
      <SettingsRowMenu label={`Actions for ${name}`} data-edit-target={editTarget}>
        {onEdit ? <DropdownMenuItem onClick={onEdit}>Edit</DropdownMenuItem> : null}
        <DropdownMenuItem variant="destructive" onClick={() => setConfirming(true)}>
          {removeLabel}
        </DropdownMenuItem>
      </SettingsRowMenu>
      <ConfirmRemoveDialog open={confirming} onOpenChange={setConfirming} {...remove} />
    </>
  );
}

/**
 * Which inline editor is open (a row's id, or a "new" key). Buttons that open one carry
 * `data-edit-target={key}`; closing the editor returns focus to that button.
 */
export function useInlineEditor<K extends string>() {
  const [editing, setEditing] = useState<K | null>(null);
  const opener = useRef<K | null>(null);
  useEffect(() => {
    if (editing !== null || opener.current === null) return;
    const key = opener.current;
    opener.current = null;
    document.querySelector<HTMLElement>(`[data-edit-target="${CSS.escape(key)}"]`)?.focus();
  }, [editing]);
  const open = useCallback((key: K) => {
    opener.current = key;
    setEditing(key);
  }, []);
  const close = useCallback(() => setEditing(null), []);
  return { editing, open, close };
}
