// SPDX-License-Identifier: AGPL-3.0-only AND MIT
// Pointer gestures for the calendar grids: move, resize (either edge) and drag-to-create, across
// the hour grid (minute-precise day columns) and day cells (month grid, all-day row). A press
// becomes a drag only after a few pixels, so a click stays a click; Escape cancels.
//
// Adapted from ReUI's Event Calendar (event-calendar-dnd.tsx, https://reui.io): the activation
// policy, the surface model (day columns and cells measured once at activation, read from data
// attributes), grab offsets that keep an event from jumping to the pointer, and the create
// anchor. Changed: no zone math (floating times), no store or validation funnel (the caller
// commits), no touch long-press or auto-scroll.
//
// MIT License
//
// Copyright (c) 2025 Keenthemes Inc
//
// Permission is hereby granted, free of charge, to any person obtaining a copy of this software
// and associated documentation files (the "Software"), to deal in the Software without
// restriction, including without limitation the rights to use, copy, modify, merge, publish,
// distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the
// Software is furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all copies or
// substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING
// BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
// NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
// DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
import * as React from 'react';
import { DAY, DAY_MINUTES, MINUTE, isBar, startOfDay, type LayoutEvent } from './layout.ts';

const ACTIVATION = { movePx: 5, createPx: 4 } as const;

export type GestureKind = 'move' | 'resize-start' | 'resize-end' | 'create';

/** What a gesture would commit right now (drawn as a ghost while dragging). */
export interface Proposal {
  kind: GestureKind;
  /** The event being moved or resized; null while creating. */
  key: string | null;
  start: number;
  end: number;
  allDay: boolean;
}

export interface GestureCommit {
  kind: GestureKind;
  key: string | null;
  start: number;
  end: number;
  allDay: boolean;
}

interface Column {
  day: number;
  rect: DOMRect;
}

interface Surface {
  columns: Column[];
  cells: Column[];
  viewport: HTMLElement | null;
  startScrollTop: number;
}

function collectSurface(origin: Element): Surface {
  const root = origin.closest('[data-slot=calendar-grid]');
  const columns: Column[] = [];
  const cells: Column[] = [];
  if (root) {
    for (const el of root.querySelectorAll<HTMLElement>('[data-cal-time-day]')) {
      columns.push({ day: Number(el.dataset.calTimeDay), rect: el.getBoundingClientRect() });
    }
    for (const el of root.querySelectorAll<HTMLElement>('[data-cal-cell-day]')) {
      cells.push({ day: Number(el.dataset.calCellDay), rect: el.getBoundingClientRect() });
    }
  }
  const viewport = root?.querySelector<HTMLElement>('[data-cal-scroll]') ?? null;
  return { columns, cells, viewport, startScrollTop: viewport?.scrollTop ?? 0 };
}

function findColumn(surface: Surface, x: number): Column | undefined {
  let best: Column | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const col of surface.columns) {
    if (x >= col.rect.left && x < col.rect.right) return col;
    const distance = Math.min(Math.abs(x - col.rect.left), Math.abs(x - col.rect.right));
    if (distance < bestDistance) {
      bestDistance = distance;
      best = col;
    }
  }
  return best;
}

function findCell(surface: Surface, x: number, y: number): Column | undefined {
  const inside = surface.cells.find(
    (c) => x >= c.rect.left && x < c.rect.right && y >= c.rect.top && y < c.rect.bottom,
  );
  if (inside) return inside;
  // Past the edge of a row (the all-day row is one line): the cell in the same column.
  return surface.cells.find((c) => x >= c.rect.left && x < c.rect.right);
}

function pointerMinutes(surface: Surface, col: Column, clientY: number): number {
  const scrolled = (surface.viewport?.scrollTop ?? surface.startScrollTop) - surface.startScrollTop;
  const y = clientY - col.rect.top + scrolled;
  return (y / Math.max(1, col.rect.height)) * DAY_MINUTES;
}

const snapTo = (minutes: number, snap: number) => Math.round(minutes / snap) * snap;
const clamp = (value: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, value));

let lastGestureEndedAt = 0;
/** True right after a drag ended: the click that follows it is not a click. */
export function wasRecentDrag(): boolean {
  return performance.now() - lastGestureEndedAt < 250;
}

export interface UseCalendarGesturesOptions {
  /** Minutes the hour grid snaps to. Default 15. */
  snapMinutes?: number;
  onCommit: (commit: GestureCommit) => void;
}

export interface CalendarGestures {
  proposal: Proposal | null;
  /** Press on an event (or one of its resize handles). */
  pressEvent(e: React.PointerEvent, event: LayoutEvent, kind: Exclude<GestureKind, 'create'>): void;
  /** Press on an empty slot: a day column (timed) or a day cell (all-day). */
  pressSlot(e: React.PointerEvent, day: number, allDay: boolean): void;
}

export function useCalendarGestures({
  snapMinutes = 15,
  onCommit,
}: UseCalendarGesturesOptions): CalendarGestures {
  const [proposal, setProposal] = React.useState<Proposal | null>(null);
  const commitRef = React.useRef(onCommit);
  commitRef.current = onCommit;
  const cleanup = React.useRef<(() => void) | null>(null);
  React.useEffect(() => () => cleanup.current?.(), []);

  const begin = React.useCallback(
    (
      e: React.PointerEvent,
      kind: GestureKind,
      event: LayoutEvent | null,
      slot: { day: number; allDay: boolean } | null,
    ) => {
      if (e.button !== 0) return;
      cleanup.current?.();
      const origin = e.currentTarget;
      const startX = e.clientX;
      const startY = e.clientY;
      const bar = event ? isBar(event) : (slot?.allDay ?? false);
      let active = kind.startsWith('resize');
      let surface: Surface | null = active ? collectSurface(origin) : null;
      let current: Proposal | null = null;
      let grabOffsetMin = 0;
      let grabDay = 0;
      let createAnchor: number | null = null;

      const activate = () => {
        active = true;
        surface = collectSurface(origin);
        if (kind === 'move' && event) {
          if (bar) {
            const cell = findCell(surface, startX, startY);
            grabDay = cell ? cell.day : startOfDay(event.start);
          } else {
            const col = findColumn(surface, startX);
            if (col)
              grabOffsetMin =
                pointerMinutes(surface, col, startY) - (event.start - col.day) / MINUTE;
          }
        }
        document.body.style.userSelect = 'none';
        document.body.style.cursor = kind.startsWith('resize')
          ? bar
            ? 'ew-resize'
            : 'ns-resize'
          : 'grabbing';
      };

      const propose = (x: number, y: number): Proposal | null => {
        if (!surface) return null;
        if (kind === 'create' && slot) {
          if (slot.allDay || surface.columns.length === 0) {
            const cell = findCell(surface, x, y);
            const target = cell ? cell.day : slot.day;
            return {
              kind,
              key: null,
              start: Math.min(slot.day, target),
              end: Math.max(slot.day, target) + DAY,
              allDay: true,
            };
          }
          const col =
            surface.columns.find((c) => c.day === slot.day) ?? findColumn(surface, startX);
          if (!col) return null;
          createAnchor ??= snapTo(pointerMinutes(surface, col, startY), snapMinutes);
          const cur = snapTo(pointerMinutes(surface, col, y), snapMinutes);
          const lo = clamp(Math.min(createAnchor, cur), 0, DAY_MINUTES - snapMinutes);
          const hi = clamp(
            Math.max(createAnchor, cur, lo + snapMinutes),
            lo + snapMinutes,
            DAY_MINUTES,
          );
          return {
            kind,
            key: null,
            start: col.day + lo * MINUTE,
            end: col.day + hi * MINUTE,
            allDay: false,
          };
        }
        if (!event) return null;
        const duration = event.end - event.start;
        if (bar) {
          const cell = findCell(surface, x, y);
          if (!cell) return null;
          if (kind === 'move') {
            const delta = cell.day - grabDay;
            return {
              kind,
              key: event.key,
              start: event.start + delta,
              end: event.end + delta,
              allDay: event.allDay,
            };
          }
          if (kind === 'resize-end') {
            return {
              kind,
              key: event.key,
              start: event.start,
              end: Math.max(cell.day + DAY, startOfDay(event.start) + DAY),
              allDay: event.allDay,
            };
          }
          return {
            kind,
            key: event.key,
            start: Math.min(cell.day, startOfDay(event.end - 1)),
            end: event.end,
            allDay: event.allDay,
          };
        }
        const col = findColumn(surface, x);
        if (!col) return null;
        const minutes = pointerMinutes(surface, col, y);
        if (kind === 'move') {
          const startMin = clamp(
            snapTo(minutes - grabOffsetMin, snapMinutes),
            0,
            DAY_MINUTES - snapMinutes,
          );
          const start = col.day + startMin * MINUTE;
          return { kind, key: event.key, start, end: start + duration, allDay: false };
        }
        const at = col.day + clamp(snapTo(minutes, snapMinutes), 0, DAY_MINUTES) * MINUTE;
        if (kind === 'resize-end') {
          return {
            kind,
            key: event.key,
            start: event.start,
            end: Math.max(at, event.start + snapMinutes * MINUTE),
            allDay: false,
          };
        }
        return {
          kind,
          key: event.key,
          start: Math.min(at, event.end - snapMinutes * MINUTE),
          end: event.end,
          allDay: false,
        };
      };

      const onMove = (ev: PointerEvent) => {
        if (!active) {
          const threshold = kind === 'create' ? ACTIVATION.createPx : ACTIVATION.movePx;
          if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < threshold) return;
          activate();
        }
        const next = propose(ev.clientX, ev.clientY);
        if (
          next &&
          (current === null || next.start !== current.start || next.end !== current.end)
        ) {
          current = next;
          setProposal(next);
        }
      };
      const finish = (commit: boolean) => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('keydown', onKey, true);
        window.removeEventListener('blur', onBlur);
        cleanup.current = null;
        document.body.style.userSelect = '';
        document.body.style.cursor = '';
        // Only a gesture that proposed something swallows the click that follows (a press on a
        // resize handle that never moved is still a click on the event).
        if (active && current) lastGestureEndedAt = performance.now();
        const done = current;
        setProposal(null);
        if (!commit || !active || !done) return;
        const unchanged = event && done.start === event.start && done.end === event.end;
        if (!unchanged) commitRef.current({ ...done });
      };
      const onUp = () => finish(true);
      const onBlur = () => finish(false);
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key !== 'Escape' || !active) return;
        ev.preventDefault();
        ev.stopPropagation();
        finish(false);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('keydown', onKey, true);
      window.addEventListener('blur', onBlur);
      cleanup.current = () => finish(false);
      if (kind.startsWith('resize')) e.stopPropagation();
    },
    [snapMinutes],
  );

  return {
    proposal,
    pressEvent: (e, event, kind) => begin(e, kind, event, null),
    pressSlot: (e, day, allDay) => begin(e, 'create', null, { day, allDay }),
  };
}
