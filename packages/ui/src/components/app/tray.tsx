// SPDX-License-Identifier: AGPL-3.0-only

// The bottom tray: a row of pills floating over the content frame's bottom right, stacked right to
// left (AI always last, the newest draft next to it, older ones further left), and the panel an
// item opens in its place. When the row runs out of room the pills shrink, then the oldest fold
// into "+N". Presentational only; the app owns what the items are and what opening one does.
//
// Keyboard: the strip is one tab stop. Arrow keys move between items, Home and End jump, Enter
// opens, Delete or Backspace closes the focused item (unless it opts out), Esc hands focus back
// (`onEscape`).
import { IconX } from '@tabler/icons-react';
import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu.tsx';

const ITEM = '[data-tray-item]';

export interface TrayEntry {
  /** Stable key; the item's wrapper carries it as `data-tray-key` (panels anchor to it). */
  id: string;
  icon: React.ReactNode;
  label: string;
  /** Secondary text (a recipient): in the tooltip and the "+N" menu, not on the pill. */
  hint?: string | undefined;
  /** Its panel is open. */
  active?: boolean | undefined;
  onOpen: () => void;
  /** Shows the close button; omitted, the item can't be closed from the tray. */
  onClose?: (() => void) | undefined;
  closeLabel?: string | undefined;
  /**
   * Delete and Backspace close it too (default). Off for items whose close can't be undone (an
   * AI conversation): those close only from their button.
   */
  keyboardClose?: boolean | undefined;
  /** Something needs attention (a draft that isn't saved): a dot and this text. */
  alert?: string | undefined;
  /** After the label (a count, see `TrayCount`). */
  badge?: React.ReactNode;
  /**
   * The panel it opens. While `active`, the item keeps that panel's width in the row, so the
   * panel sits in its place and the other pills move aside.
   */
  panel?: TrayPanelSize | undefined;
  /** A card floating above the row, at its end (a reply arriving, an action waiting). */
  notice?: React.ReactNode;
  testId?: string | undefined;
}

export type TrayPanelSize = 'compose' | 'chat';

/** A panel's width, also the room its item keeps in the row while it is open. */
const PANEL_WIDTH: Record<TrayPanelSize, string> = {
  compose: 'w-[min(35rem,calc(100vw-1rem))]',
  chat: 'w-[min(26.25rem,calc(100vw-1rem))]',
};

/**
 * The narrowest a start pill gets, with the gap: pills shrink from their full width (240px) down
 * to this before any folds into "+N", so overflow is exact.
 */
const ITEM_SPAN = 168;
/** The "+N" button (fixed width, two digits fit), with the gap. */
const MORE_SPAN = 64;

/**
 * How many start pills fit; an open panel's room (the active item's) is taken off first.
 * `openKey` (the item whose panel is open) re-measures when that changes.
 */
function useCapacity(
  ref: React.RefObject<HTMLElement | null>,
  openKey: string | undefined,
): number {
  const [capacity, setCapacity] = React.useState(Number.POSITIVE_INFINITY);
  React.useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => {
      const open = element.querySelector<HTMLElement>(':scope > [data-panel-open]');
      const room = element.clientWidth - (open?.offsetWidth ?? 0);
      setCapacity(Math.max(0, Math.floor(room / ITEM_SPAN)) + (open ? 1 : 0));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, openKey]);
  return capacity;
}

/**
 * Which start items show and which go behind "+N": the oldest (first) fold first, as the newest
 * sit next to AI. The active item always shows.
 */
export function splitTrayItems<T extends { active?: boolean | undefined }>(
  items: readonly T[],
  capacity: number,
): { shown: T[]; hidden: T[] } {
  if (items.length <= capacity) return { shown: [...items], hidden: [] };
  const room = Math.max(0, capacity - 1);
  const shown = room > 0 ? items.slice(-room) : [];
  const hidden = items.slice(0, items.length - room);
  const active = hidden.findIndex((item) => item.active);
  if (active >= 0 && room > 0) {
    // Swap the active item in for the oldest shown one.
    const [item] = hidden.splice(active, 1);
    hidden.push(shown.shift()!);
    hidden.sort((a, b) => items.indexOf(a) - items.indexOf(b));
    shown.unshift(item!);
  }
  return { shown, hidden };
}

export interface TrayBarProps extends Omit<React.ComponentProps<'div'>, 'children'> {
  /** Left side, in order (drafts). */
  items: readonly TrayEntry[];
  /** Right side (AI). */
  end?: readonly TrayEntry[];
  /** Esc while focus is in the tray. */
  onEscape?: () => void;
  /** Text of the "+N" menu's button. */
  moreLabel?: (count: number) => string;
}

/** The tray's contents: start items with overflow into "+N", and end items. */
export function TrayBar({
  items,
  end = [],
  onEscape,
  moreLabel = (count) => `${count} more`,
  className,
  ...props
}: TrayBarProps) {
  const rootRef = React.useRef<HTMLDivElement>(null);
  const startRef = React.useRef<HTMLDivElement>(null);
  const openKey = items.find((item) => item.active && item.panel)?.id;
  const capacity = useCapacity(startRef, openKey);
  // The "+N" button takes about a quarter of an item.
  const fits = Math.max(0, Math.floor((capacity * ITEM_SPAN - MORE_SPAN) / ITEM_SPAN) + 1);
  const { shown, hidden } = splitTrayItems(items, items.length <= capacity ? capacity : fits);
  const current = React.useRef<string | null>(null);

  // One tab stop: the last focused item, else the active one, else the first.
  React.useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const all = [...root.querySelectorAll<HTMLElement>(ITEM)];
    const pick =
      all.find((el) => el.dataset.trayItem === current.current) ??
      all.find((el) => el.dataset.active === 'true') ??
      all[0];
    for (const el of all) el.tabIndex = el === pick ? 0 : -1;
  });

  const onKeyDown = (event: React.KeyboardEvent) => {
    const root = rootRef.current;
    if (!root || event.nativeEvent.isComposing) return;
    // Only keys on the items themselves (not from the "+N" menu, which renders in a portal).
    if (!(event.target as Element).closest?.(ITEM)) return;
    const all = [...root.querySelectorAll<HTMLElement>(ITEM)];
    const at = all.indexOf(document.activeElement as HTMLElement);
    const move = (index: number) => {
      const next = all[(index + all.length) % all.length];
      if (!next) return;
      event.preventDefault();
      next.focus();
    };
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        move(at + 1);
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        move(at < 0 ? all.length - 1 : at - 1);
        break;
      case 'Home':
        move(0);
        break;
      case 'End':
        move(all.length - 1);
        break;
      case 'Escape':
        if (!onEscape) return;
        event.preventDefault();
        event.stopPropagation();
        onEscape();
        break;
      case 'Delete':
      case 'Backspace': {
        const key = (document.activeElement as HTMLElement | null)?.dataset.trayItem;
        const entry = [...items, ...end].find((item) => item.id === key);
        if (!entry?.onClose || entry.keyboardClose === false) return;
        event.preventDefault();
        // Focus stays in the tray: the next item, else the previous one.
        const neighbour = all[at + 1] ?? all[at - 1];
        current.current = neighbour?.dataset.trayItem ?? null;
        entry.onClose();
        requestAnimationFrame(() => {
          const target = root.querySelector<HTMLElement>(
            `${ITEM}[data-tray-item="${CSS.escape(current.current ?? '')}"]`,
          );
          (target ?? root.querySelector<HTMLElement>(ITEM))?.focus();
        });
        break;
      }
    }
  };

  // Notices float above the row, outside the toolbar, so their buttons are ordinary tab stops
  // and the toolbar stays one. Right-aligned with the row (AI's pills sit at its end).
  const notices = [...shown, ...end].filter(
    (entry) => entry.notice && !(entry.active && entry.panel),
  );
  return (
    <div data-slot="tray-row" className="relative flex min-w-0 flex-1 items-end justify-end">
      {notices.length > 0 ? (
        <div
          data-slot="tray-notices"
          className="pointer-events-none absolute end-0 bottom-full mb-2 flex flex-col items-end gap-2"
        >
          {notices.map((entry) => (
            <div key={entry.id} className="pointer-events-auto" data-notice-for={entry.id}>
              {entry.notice}
            </div>
          ))}
        </div>
      ) : null}
      <div
        ref={rootRef}
        role="toolbar"
        aria-label="Tray"
        aria-orientation="horizontal"
        data-slot="tray"
        data-testid="tray"
        className={cn('flex min-w-0 flex-1 items-end justify-end gap-2', className)}
        onKeyDown={onKeyDown}
        onFocus={(event) => {
          const key = (event.target as HTMLElement).dataset?.trayItem;
          if (key) current.current = key;
        }}
        {...props}
      >
        <div ref={startRef} className="flex min-w-0 flex-1 items-end justify-end gap-2">
          {hidden.length > 0 ? (
            <TrayMore entries={hidden} label={moreLabel(hidden.length)} />
          ) : null}
          {shown.map((entry) => (
            <TrayItem key={entry.id} entry={entry} />
          ))}
        </div>
        {end.length > 0 ? (
          <div className="flex shrink-0 items-end gap-2">
            {end.map((entry) => (
              <TrayItem key={entry.id} entry={entry} fit />
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** A pill: a little see-through, blurring what scrolls under it. */
const pillClass =
  'pointer-events-auto border border-border bg-overlay/75 shadow-sm backdrop-blur-md backdrop-saturate-150 dark:border-border-strong';

const itemClass = cn(
  pillClass,
  'flex h-11 min-w-0 items-center gap-2.5 rounded-full text-[0.9375rem] text-fg-secondary outline-none transition-colors hover:bg-overlay hover:text-fg focus-visible:ring-2 focus-visible:ring-ring data-[active=true]:text-fg',
);

/** One compact item; the close button shows on hover and focus. */
export function TrayItem({
  entry,
  fit = false,
}: {
  entry: TrayEntry;
  /** Sized to its content (end items) rather than the fixed start width. */
  fit?: boolean;
}) {
  const open = Boolean(entry.active && entry.panel);
  return (
    <div
      data-tray-key={entry.id}
      data-panel-open={open || undefined}
      className={cn(
        'group/tray-item relative flex items-center',
        open
          ? // Keeps the open panel's room; the panel covers the pill.
            cn('shrink-0 justify-end', PANEL_WIDTH[entry.panel!])
          : fit
            ? 'max-w-72 shrink-0'
            : 'max-w-60 min-w-40 flex-[1_1_15rem]',
      )}
    >
      <button
        type="button"
        data-tray-item={entry.id}
        data-active={entry.active ? 'true' : undefined}
        data-testid={entry.testId}
        aria-pressed={entry.active ?? false}
        aria-keyshortcuts={entry.onClose && entry.keyboardClose !== false ? 'Delete' : undefined}
        aria-description={entry.alert}
        title={[entry.label, entry.hint, entry.alert].filter(Boolean).join(' · ')}
        onClick={entry.onOpen}
        className={cn(
          itemClass,
          open ? 'w-60' : 'w-full',
          'ps-4',
          entry.onClose ? 'pe-10' : 'pe-4',
        )}
      >
        <span className="flex size-5 shrink-0 items-center justify-center text-fg-tertiary group-hover/tray-item:text-fg-secondary in-data-[active=true]:text-fg-secondary [&_svg]:size-5">
          {entry.icon}
        </span>
        {/* The label alone, cut with an ellipsis to the room there is; the hint is in the tooltip. */}
        <span className="min-w-0 flex-1 truncate text-start font-medium">{entry.label}</span>
        {entry.alert ? (
          <span
            aria-hidden
            data-testid={entry.testId ? `${entry.testId}-alert` : undefined}
            className="size-1.5 shrink-0 rounded-full bg-destructive"
          />
        ) : null}
        {entry.badge}
      </button>
      {entry.onClose ? (
        <button
          type="button"
          tabIndex={-1}
          aria-label={entry.closeLabel ?? `Close ${entry.label}`}
          data-testid={entry.testId ? `${entry.testId}-close` : undefined}
          onClick={entry.onClose}
          className="pointer-events-auto absolute end-2 flex size-7 items-center justify-center rounded-full text-fg-tertiary opacity-0 outline-none group-focus-within/tray-item:opacity-100 group-hover/tray-item:opacity-100 hover:bg-hover hover:text-fg"
        >
          <IconX className="size-4" stroke={2} />
        </button>
      ) : null}
    </div>
  );
}

function TrayMore({ entries, label }: { entries: readonly TrayEntry[]; label: string }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            data-tray-item="tray-more"
            data-tray-key="tray-more"
            data-testid="tray-more"
            aria-label={label}
            className={cn(itemClass, 'w-14 shrink-0 justify-center px-0 tabular-nums')}
          />
        }
      >
        +{entries.length}
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="w-64">
        {entries.map((entry) => (
          <DropdownMenuItem key={entry.id} onClick={entry.onOpen} data-testid={entry.testId}>
            <span className="text-fg-tertiary [&_svg]:size-3.5">{entry.icon}</span>
            <span className="min-w-0 truncate">{entry.label}</span>
            {entry.hint ? (
              <span className="ms-auto min-w-0 truncate text-xs text-fg-tertiary">
                {entry.hint}
              </span>
            ) : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A small count next to a tray item's label (approvals and suggestions waiting). */
export function TrayCount({ count, ...props }: { count: number } & React.ComponentProps<'span'>) {
  if (count <= 0) return null;
  return (
    <span
      className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-primary px-1.5 text-xs font-medium text-primary-foreground tabular-nums"
      {...props}
    >
      {count > 99 ? '99+' : count}
    </span>
  );
}

// ---- Panel ------------------------------------------------------------------------------------

export interface TrayPanelProps extends React.ComponentProps<'div'> {
  /**
   * The `data-tray-key` of the item it opens from; it sits in that item's place (bottom edges
   * level), which keeps the panel's room in the row (`TrayEntry.panel`).
   */
  anchor: string;
  /** `start` lines its left edge up with the item; `end` its right edge. */
  align: 'start' | 'end';
  /** `compose` is wide (a message); `chat` narrower. */
  size?: TrayPanelSize;
  /**
   * Covers the whole window instead (an expanded draft). The same element stays mounted, so
   * switching keeps its content's state.
   */
  fullscreen?: boolean | undefined;
  /** Where the panel is on screen (null once it closes or goes full screen). */
  onRectChange?: ((rect: DOMRect | null) => void) | undefined;
}

const EDGE = 8;
/** Where the row's pills sit above the window's bottom edge (the frame's margin and inset). */
const BOTTOM = 18;

function anchorElement(anchor: string): HTMLElement | null {
  return (
    document.querySelector<HTMLElement>(`[data-tray-key="${CSS.escape(anchor)}"]`) ??
    // Behind "+N": sit above that.
    document.querySelector<HTMLElement>('[data-tray-key="tray-more"]')
  );
}

const reducedMotion = () =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/** A static, inert copy of a panel for its fade-out: no ids, test ids or live frames. */
export function exitCopyOf(node: HTMLElement): HTMLElement {
  const copy = node.cloneNode(true) as HTMLElement;
  for (const el of [copy, ...copy.querySelectorAll<HTMLElement>('*')]) {
    el.removeAttribute('id');
    el.removeAttribute('data-testid');
    el.removeAttribute('data-composer-key');
    el.removeAttribute('data-draft-id');
  }
  for (const frame of copy.querySelectorAll('iframe')) {
    const box = document.createElement('div');
    box.className = frame.className;
    box.style.height = `${frame.offsetHeight || frame.clientHeight}px`;
    frame.replaceWith(box);
  }
  copy.setAttribute('aria-hidden', 'true');
  copy.inert = true;
  copy.dataset.exiting = '';
  return copy;
}

/**
 * Leaves a copy of the panel fading out where it was when it unmounts, so closing and
 * minimizing animate without keeping the real content (and its state) alive. None with reduced
 * motion, or when it covered the window.
 */
function useExitCopy(ref: React.RefObject<HTMLElement | null>, skip: React.RefObject<boolean>) {
  React.useLayoutEffect(() => {
    const node = ref.current;
    return () => {
      if (!node || skip.current || reducedMotion()) return;
      // Iframe heights are read now, while the node is still in the document.
      const copy = exitCopyOf(node);
      // After the commit: a remount (development double effects) keeps the node in place.
      queueMicrotask(() => {
        if (node.isConnected) return;
        // Inserted as it was (no entry transition from its starting style), then faded out.
        copy.style.transition = 'none';
        document.body.append(copy);
        void copy.offsetWidth;
        const remove = () => copy.remove();
        requestAnimationFrame(() => {
          copy.style.removeProperty('transition');
          copy.dataset.closing = '';
          copy.addEventListener('transitionend', remove, { once: true });
          setTimeout(remove, 400);
        });
      });
    };
  }, [ref, skip]);
}

/** A floating panel above the tray (a draft, the AI dock), or the whole window. Not modal. */
export function TrayPanel({
  anchor,
  align,
  size = 'compose',
  fullscreen = false,
  onRectChange,
  className,
  style,
  children,
  ...props
}: TrayPanelProps) {
  const ref = React.useRef<HTMLDivElement>(null);
  const [offset, setOffset] = React.useState<{ side: number; bottom: number } | null>(null);
  const report = React.useRef(onRectChange);
  report.current = onRectChange;
  const coversWindow = React.useRef(fullscreen);
  coversWindow.current = fullscreen;

  React.useLayoutEffect(() => {
    if (fullscreen) {
      report.current?.(null);
      return;
    }
    const place = () => {
      const panel = ref.current;
      if (!panel) return;
      const target = anchorElement(anchor)?.getBoundingClientRect();
      const width = panel.offsetWidth;
      const viewport = document.documentElement.clientWidth;
      const height = document.documentElement.clientHeight;
      // Never past either edge of the window.
      const side =
        align === 'start'
          ? Math.min(Math.max(target?.left ?? EDGE, EDGE), Math.max(EDGE, viewport - width - EDGE))
          : Math.min(
              Math.max(EDGE, viewport - (target?.right ?? viewport - EDGE)),
              Math.max(EDGE, viewport - width - EDGE),
            );
      const bottom = Math.max(EDGE, target ? height - target.bottom : BOTTOM);
      setOffset((current) =>
        current?.side === side && current.bottom === bottom ? current : { side, bottom },
      );
      report.current?.(panel.getBoundingClientRect());
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(document.documentElement);
    if (ref.current) observer.observe(ref.current);
    // The row reflowing (a pill added, removed or folded) moves the item without a resize.
    const tray = document.querySelector('[data-slot="tray"]');
    const mutations = new MutationObserver(place);
    if (tray)
      mutations.observe(tray, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-panel-open'],
      });
    window.addEventListener('resize', place);
    return () => {
      observer.disconnect();
      mutations.disconnect();
      window.removeEventListener('resize', place);
    };
  }, [anchor, align, fullscreen]);

  React.useEffect(() => () => report.current?.(null), []);
  useExitCopy(ref, coversWindow);

  return (
    <div
      ref={ref}
      data-slot="tray-panel"
      data-align={align}
      data-fullscreen={fullscreen || undefined}
      className={cn(
        'flex flex-col overflow-hidden text-fg',
        fullscreen
          ? // No transform here: the content may position itself against the window.
            'fixed inset-0 z-40 bg-panel'
          : [
              'fixed z-30 h-[min(40rem,calc(100dvh-5rem))] rounded-xl border border-border bg-overlay shadow-popover dark:border-border-strong',
              PANEL_WIDTH[size],
              align === 'start' ? 'origin-bottom-left' : 'origin-bottom-right',
              'transition-[opacity,translate,scale] duration-(--cp-duration-base) ease-(--cp-ease) starting:translate-y-2 starting:scale-98 starting:opacity-0',
              'data-closing:pointer-events-none data-closing:translate-y-2 data-closing:scale-98 data-closing:opacity-0 data-closing:duration-(--cp-duration-fast)',
            ],
        className,
      )}
      style={{
        ...(fullscreen
          ? {}
          : {
              bottom: offset?.bottom ?? BOTTOM,
              ...(align === 'start'
                ? { left: offset?.side ?? EDGE }
                : { right: offset?.side ?? EDGE }),
            }),
        ...style,
      }}
      {...props}
    >
      {children}
    </div>
  );
}

// ---- Notice -----------------------------------------------------------------------------------

export interface TrayNoticeProps extends Omit<React.ComponentProps<'div'>, 'title'> {
  /** Shown before the text (a pulsing dot while something is under way). */
  leading?: React.ReactNode;
  /** Buttons under the text. */
  actions?: React.ReactNode;
  /** Shows a close button. */
  onDismiss?: (() => void) | undefined;
  dismissLabel?: string;
}

/** A small card above a pill (`TrayEntry.notice`): a reply arriving, an action waiting. */
export function TrayNotice({
  leading,
  actions,
  onDismiss,
  dismissLabel = 'Dismiss',
  className,
  children,
  ...props
}: TrayNoticeProps) {
  return (
    <div
      role="status"
      className={cn(
        pillClass,
        'flex w-72 max-w-[calc(100vw-2rem)] flex-col gap-2 rounded-xl p-2.5 text-xs text-fg shadow-popover',
        'transition-[opacity,translate] duration-(--cp-duration-base) ease-(--cp-ease) starting:translate-y-1 starting:opacity-0',
        className,
      )}
      {...props}
    >
      <div className="flex items-start gap-2">
        {leading ? <span className="mt-1 flex shrink-0">{leading}</span> : null}
        <div className="line-clamp-3 min-w-0 flex-1 text-pretty">{children}</div>
        {onDismiss ? (
          <button
            type="button"
            aria-label={dismissLabel}
            onClick={onDismiss}
            className="-me-1 -mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full text-fg-tertiary outline-none hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring"
          >
            <IconX className="size-3" stroke={2} />
          </button>
        ) : null}
      </div>
      {actions ? <div className="flex justify-end gap-1.5">{actions}</div> : null}
    </div>
  );
}

/** A pulsing dot: something under way (a reply streaming). */
export function TrayPulse(props: React.ComponentProps<'span'>) {
  return (
    <span
      aria-hidden
      className="size-1.5 rounded-full bg-primary motion-safe:animate-pulse"
      {...props}
    />
  );
}
