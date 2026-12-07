// SPDX-License-Identifier: AGPL-3.0-only

import { IconGripVertical, type Icon } from '@tabler/icons-react';
import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import { Button } from '../ui/button.tsx';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select.tsx';

export interface CustomizeItem {
  id: string;
  label: string;
  icon: Icon;
  /** Always shown (e.g. the inbox); it can still be moved. */
  locked?: boolean;
}

export interface CustomizeGroup {
  id: string;
  label: string;
  /** In their current order. */
  items: CustomizeItem[];
}

export interface SidebarCustomizeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  groups: CustomizeGroup[];
  hidden: ReadonlySet<string>;
  onHiddenChange: (id: string, hidden: boolean) => void;
  /** A group's items in their new order. */
  onReorder: (groupId: string, ids: string[]) => void;
  onReset?: () => void;
}

/** Moves `ids[from]` to `to`. */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(Math.max(0, Math.min(next.length, to)), 0, item!);
  return next;
}

/**
 * Pointer drag to reorder a vertical list: press a handle, move, release. The list reorders as
 * the pointer crosses a neighbour's middle, so there is no separate drop preview.
 */
function useDragReorder(ids: string[], onReorder: (ids: string[]) => void) {
  const rows = React.useRef(new Map<string, HTMLElement>());
  const [dragging, setDragging] = React.useState<string | null>(null);
  const latest = React.useRef(ids);
  latest.current = ids;

  const register = (id: string) => (element: HTMLElement | null) => {
    if (element) rows.current.set(id, element);
    else rows.current.delete(id);
  };

  const handleProps = (id: string) => ({
    onPointerDown: (event: React.PointerEvent<HTMLElement>) => {
      if (event.button !== 0) return;
      // No text selection while dragging; keep the handle focused for the arrow keys.
      event.preventDefault();
      event.currentTarget.focus();
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragging(id);
    },
    onPointerMove: (event: React.PointerEvent<HTMLElement>) => {
      if (dragging !== id) return;
      const order = latest.current;
      const from = order.indexOf(id);
      let to = from;
      order.forEach((other, index) => {
        if (other === id) return;
        const rect = rows.current.get(other)?.getBoundingClientRect();
        if (!rect) return;
        const middle = rect.top + rect.height / 2;
        if (index < from && event.clientY < middle) to = Math.min(to, index);
        if (index > from && event.clientY > middle) to = Math.max(to, index);
      });
      if (to !== from) onReorder(moveItem(order, from, to));
    },
    onPointerUp: () => setDragging(null),
    onPointerCancel: () => setDragging(null),
  });

  return { register, handleProps, dragging };
}

function CustomizeList({
  group,
  hidden,
  onHiddenChange,
  onReorder,
}: {
  group: CustomizeGroup;
  hidden: ReadonlySet<string>;
  onHiddenChange: (id: string, hidden: boolean) => void;
  onReorder: (ids: string[]) => void;
}) {
  const ids = group.items.map((item) => item.id);
  const { register, handleProps, dragging } = useDragReorder(ids, onReorder);
  return (
    <section className="flex flex-col gap-1.5" aria-labelledby={`customize-${group.id}`}>
      <h3 id={`customize-${group.id}`} className="px-1 text-xs font-medium text-fg-tertiary">
        {group.label}
      </h3>
      <ul
        className="flex flex-col rounded-lg border border-border bg-panel p-1"
        data-testid={`customize-group-${group.id}`}
      >
        {group.items.map((item, index) => {
          const isHidden = hidden.has(item.id);
          return (
            <li
              key={item.id}
              ref={register(item.id)}
              data-testid="customize-item"
              data-item={item.id}
              className={cn(
                'flex h-9 items-center gap-2 rounded-md ps-1 pe-1 text-ui',
                dragging === item.id && 'bg-hover shadow-sm',
              )}
            >
              <button
                type="button"
                aria-label={`Move ${item.label}`}
                aria-describedby="customize-move-hint"
                className="flex size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded-sm text-fg-faint outline-none hover:text-fg-secondary focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
                onKeyDown={(event) => {
                  const delta = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
                  if (delta === 0) return;
                  event.preventDefault();
                  const to = index + delta;
                  if (to < 0 || to >= ids.length) return;
                  onReorder(moveItem(ids, index, to));
                }}
                {...handleProps(item.id)}
              >
                <IconGripVertical className="size-3.5" stroke={1.75} />
              </button>
              <item.icon
                aria-hidden
                className={cn('size-4 shrink-0 text-fg-tertiary', isHidden && 'opacity-50')}
                stroke={1.75}
              />
              <span
                className={cn('min-w-0 flex-1 truncate', isHidden ? 'text-fg-tertiary' : 'text-fg')}
              >
                {item.label}
              </span>
              <Select
                items={{ show: 'Show', hide: 'Hide' }}
                value={isHidden ? 'hide' : 'show'}
                disabled={item.locked}
                onValueChange={(value) => onHiddenChange(item.id, value === 'hide')}
              >
                <SelectTrigger
                  size="sm"
                  aria-label={`${item.label} in the sidebar`}
                  className="h-7 w-20 border-transparent bg-transparent text-xs text-fg-secondary shadow-none hover:bg-hover dark:bg-transparent"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end" alignItemWithTrigger={false}>
                  <SelectItem value="show">Show</SelectItem>
                  <SelectItem value="hide">Hide</SelectItem>
                </SelectContent>
              </Select>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Show, hide and reorder sidebar items, grouped by section. */
export function SidebarCustomizeDialog({
  open,
  onOpenChange,
  groups,
  hidden,
  onHiddenChange,
  onReorder,
  onReset,
}: SidebarCustomizeDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[85svh] grid-rows-[auto_minmax(0,1fr)_auto] gap-4 sm:max-w-md"
        data-testid="customize-sidebar"
      >
        <DialogHeader>
          <DialogTitle>Customize sidebar</DialogTitle>
          <DialogDescription id="customize-move-hint">
            Drag a handle, or focus it and use the arrow keys, to reorder.
          </DialogDescription>
        </DialogHeader>
        <div className="-mx-1 flex min-h-0 flex-col gap-4 overflow-y-auto px-1">
          {groups.map((group) => (
            <CustomizeList
              key={group.id}
              group={group}
              hidden={hidden}
              onHiddenChange={onHiddenChange}
              onReorder={(ids) => onReorder(group.id, ids)}
            />
          ))}
        </div>
        {onReset ? (
          <div className="flex">
            <Button
              variant="ghost"
              size="sm"
              className="-ms-2 text-fg-secondary"
              data-testid="customize-reset"
              onClick={onReset}
            >
              Reset to default
            </Button>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
