// SPDX-License-Identifier: AGPL-3.0-only

// Keyboard surfaces: key caps, the command palette and the shortcut sheet. Presentational only;
// the app supplies items, bindings and what happens on select.
import { IconArrowLeft } from '@tabler/icons-react';
import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from '../ui/command.tsx';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog.tsx';
import { Kbd } from '../ui/kbd.tsx';

/** A binding to show: key caps per chord, and its spoken form for assistive tech. */
export interface ShortcutDisplay {
  keys: readonly (readonly string[])[];
  label: string;
}

/** Key caps for one binding: `⌘ K`, or `G then I` for a sequence. */
export function ShortcutKeys({
  shortcut,
  className,
}: {
  shortcut: ShortcutDisplay;
  className?: string;
}) {
  return (
    <span
      data-slot="shortcut-keys"
      className={cn('inline-flex items-center gap-1', className)}
      aria-label={shortcut.label}
      role="img"
    >
      {shortcut.keys.map((chord, i) => (
        <React.Fragment key={i}>
          {i > 0 ? (
            <span aria-hidden className="text-2xs text-fg-tertiary">
              then
            </span>
          ) : null}
          {chord.map((cap, j) => (
            <Kbd key={j} aria-hidden>
              {cap}
            </Kbd>
          ))}
        </React.Fragment>
      ))}
    </span>
  );
}

/** Several bindings of one action, joined by "or". */
export function ShortcutList({
  shortcuts,
  className,
}: {
  shortcuts: readonly ShortcutDisplay[];
  className?: string;
}) {
  return (
    <span className={cn('inline-flex flex-wrap items-center gap-1.5', className)}>
      {shortcuts.map((shortcut, i) => (
        <React.Fragment key={shortcut.label}>
          {i > 0 ? <span className="text-2xs text-fg-tertiary">or</span> : null}
          <ShortcutKeys shortcut={shortcut} />
        </React.Fragment>
      ))}
    </span>
  );
}

export interface PaletteItem {
  id: string;
  label: string;
  /** Heading the item is listed under; groups keep the order of their first item. */
  group: string;
  icon?: React.ReactNode;
  /** Muted text after the label. */
  detail?: string;
  shortcut?: ShortcutDisplay | undefined;
  checked?: boolean;
}

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** After the open or close transition (focus has returned when closed). */
  onOpenChangeComplete?: (open: boolean) => void;
  query: string;
  onQueryChange: (query: string) => void;
  /** Items to show, already filtered and ordered for `query`. */
  items: readonly PaletteItem[];
  onSelect: (id: string) => void;
  /** Title of a nested page (a picker); shows a back affordance. */
  page?: string | undefined;
  /** Leave the nested page: Escape, Backspace in an empty field, or the back button. */
  onBack?: (() => void) | undefined;
  placeholder?: string;
  loading?: boolean;
  emptyText?: string;
}

function grouped(items: readonly PaletteItem[]) {
  const groups = new Map<string, PaletteItem[]>();
  for (const item of items) {
    const list = groups.get(item.group);
    if (list) list.push(item);
    else groups.set(item.group, [item]);
  }
  return [...groups];
}

/**
 * The ⌘K palette: a combobox over a listbox of commands, filtered by the app. Arrow keys move,
 * Enter runs, Escape closes (or leaves a nested page).
 */
export function CommandPalette({
  open,
  onOpenChange,
  onOpenChangeComplete,
  query,
  onQueryChange,
  items,
  onSelect,
  page,
  onBack,
  placeholder = 'Type a command or search…',
  loading = false,
  emptyText = 'No results',
}: CommandPaletteProps) {
  const first = items[0]?.id ?? '';
  const [active, setActive] = React.useState(first);
  // A new query or page starts at the best match.
  React.useEffect(() => setActive(first), [first, query, page]);
  return (
    <CommandDialog
      open={open}
      onOpenChange={(next, details) => {
        if (!next && page && onBack && details.reason === 'escape-key') {
          details.cancel();
          onBack();
          return;
        }
        onOpenChange(next);
      }}
      {...(onOpenChangeComplete ? { onOpenChangeComplete } : {})}
      title={page ?? 'Command palette'}
      description="Search for an action, a view or a label"
      className="sm:max-w-xl"
    >
      <Command
        shouldFilter={false}
        loop
        value={active}
        onValueChange={setActive}
        data-testid="command-palette"
      >
        {page ? (
          <div className="flex items-center gap-1.5 px-4 pt-3 text-xs text-fg-tertiary">
            <button
              type="button"
              onClick={onBack}
              className="inline-flex items-center gap-1 rounded-sm outline-none hover:text-fg focus-visible:ring-2 focus-visible:ring-ring"
              aria-label="Back to all commands"
            >
              <IconArrowLeft className="size-3.5" />
            </button>
            <span data-testid="command-palette-page">{page}</span>
          </div>
        ) : null}
        <CommandInput
          value={query}
          onValueChange={onQueryChange}
          placeholder={placeholder}
          aria-label={page ?? 'Command'}
          onKeyDown={(event) => {
            if (event.key === 'Backspace' && query === '' && page && onBack) {
              event.preventDefault();
              onBack();
            }
          }}
        />
        <CommandList className="max-h-[min(24rem,60svh)]">
          {loading ? (
            <div className="py-6 text-center text-sm text-fg-tertiary">Loading…</div>
          ) : (
            <CommandEmpty>{emptyText}</CommandEmpty>
          )}
          {grouped(items).map(([group, entries]) => (
            <CommandGroup key={group} heading={group}>
              {entries.map((item) => (
                <CommandItem
                  key={item.id}
                  value={item.id}
                  onSelect={() => onSelect(item.id)}
                  data-checked={item.checked || undefined}
                  data-testid="command-palette-item"
                >
                  {item.icon}
                  <span className="truncate">{item.label}</span>
                  {item.detail ? (
                    <span className="truncate text-fg-tertiary">{item.detail}</span>
                  ) : null}
                  {item.shortcut ? (
                    <CommandShortcut className="tracking-normal">
                      <ShortcutKeys shortcut={item.shortcut} />
                    </CommandShortcut>
                  ) : null}
                </CommandItem>
              ))}
            </CommandGroup>
          ))}
        </CommandList>
      </Command>
    </CommandDialog>
  );
}

export interface ShortcutSheetGroup {
  title: string;
  entries: readonly { id: string; label: string; shortcuts: readonly ShortcutDisplay[] }[];
}

/** The `?` cheat sheet: every bound action, grouped. */
export function ShortcutSheet({
  open,
  onOpenChange,
  groups,
  description,
  footer,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  groups: readonly ShortcutSheetGroup[];
  description?: React.ReactNode;
  footer?: React.ReactNode;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => onOpenChange(next)}>
      <DialogContent className="max-h-[85svh] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
          {description ? <DialogDescription>{description}</DialogDescription> : null}
        </DialogHeader>
        <div
          data-testid="shortcut-sheet"
          className="-mx-5 grid min-h-0 gap-x-10 gap-y-6 overflow-y-auto px-5 sm:grid-cols-2"
        >
          {groups.map((group) => (
            <section key={group.title} aria-label={group.title}>
              <h3 className="mb-1 text-xs font-medium text-fg-tertiary">{group.title}</h3>
              <dl className="flex flex-col">
                {group.entries.map((entry) => (
                  <div
                    key={entry.id}
                    data-testid="shortcut-sheet-entry"
                    data-action={entry.id}
                    className="flex h-8 items-center justify-between gap-4"
                  >
                    <dt className="text-ui text-fg-secondary">{entry.label}</dt>
                    <dd>
                      <ShortcutList shortcuts={entry.shortcuts} />
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
        {footer ? <DialogFooter>{footer}</DialogFooter> : null}
      </DialogContent>
    </Dialog>
  );
}
