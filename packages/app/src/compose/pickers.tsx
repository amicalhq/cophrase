// SPDX-License-Identifier: AGPL-3.0-only

// Pickers the composer opens from its shortcuts and buttons: a filtered list in the command
// palette's dialog (templates, From, signature, send later, remind) and a custom date and time
// in the user's time zone.
import { customSnooze, fuzzyFilter, wallClock } from '@cophrase/client';
import {
  Button,
  CommandPalette,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  type PaletteItem,
} from '@cophrase/ui';
import { useEffect, useState } from 'react';

export interface PickerOption extends PaletteItem {
  keywords?: readonly string[];
}

export interface ListPickerProps {
  open: boolean;
  title: string;
  options: readonly PickerOption[];
  onChoose: (id: string) => void;
  onClose: () => void;
  /** Runs once the dialog closed and returned focus. */
  onClosed?: () => void;
}

/** A searchable list in a dialog; Enter chooses, Esc closes. */
export function ListPicker({ open, title, options, onChoose, onClose, onClosed }: ListPickerProps) {
  const [query, setQuery] = useState('');
  useEffect(() => {
    if (open) setQuery('');
  }, [open]);
  const items = fuzzyFilter(options, query, (o) => ({
    label: o.label,
    keywords: [...(o.keywords ?? []), ...(o.detail ? [o.detail] : [])],
  }));
  return (
    <CommandPalette
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      onOpenChangeComplete={(next) => {
        if (!next) onClosed?.();
      }}
      query={query}
      onQueryChange={setQuery}
      items={items}
      onSelect={(id) => onChoose(id)}
      placeholder={`${title}…`}
    />
  );
}

const pad = (n: number) => String(n).padStart(2, '0');

export interface CustomTimeDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirm: string;
  timeZone: string;
  onChoose: (at: Date) => void;
  onClose: () => void;
}

/** A date and time in `timeZone` (the user's general time zone). */
export function CustomTimeDialog({
  open,
  title,
  description,
  confirm,
  timeZone,
  onChoose,
  onClose,
}: CustomTimeDialogProps) {
  const [date, setDate] = useState('');
  const [time, setTime] = useState('08:00');
  useEffect(() => {
    if (!open) return;
    const tomorrow = wallClock(new Date(Date.now() + 86_400_000), timeZone);
    setDate(`${tomorrow.year}-${pad(tomorrow.month)}-${pad(tomorrow.day)}`);
    setTime('08:00');
  }, [open, timeZone]);
  const at = customSnooze(date, time, timeZone);
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent data-testid="custom-time-dialog" className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {description} Times are in {timeZone.replaceAll('_', ' ')}.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (at) onChoose(at);
          }}
        >
          <div className="grid grid-cols-2 gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="custom-date">Date</Label>
              <Input
                id="custom-date"
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                required
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="custom-time">Time</Label>
              <Input
                id="custom-time"
                type="time"
                value={time}
                onChange={(e) => setTime(e.target.value)}
                required
              />
            </div>
          </div>
          {!at ? (
            <p className="text-sm text-destructive" role="alert">
              Pick a time in the future.
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!at}>
              {confirm}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
