// SPDX-License-Identifier: AGPL-3.0-only

import {
  canDispatchTriage,
  dispatchTriage,
  subscribePickerHost,
  subscribeTriageDispatcher,
  type TriageContext,
} from '@cophrase/client';
import type { ShortcutActionId } from '@cophrase/contracts';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { calendarUndoAvailable, runCalendarUndo } from '../calendar/undo.ts';
import { useCapabilities } from '../data.ts';
import { isBuiltInView } from '../mail/format.ts';
import { isPresetRoute } from '../mail/views.tsx';
import { CheatSheet } from './cheat-sheet.tsx';
import {
  engine,
  openPalette,
  setPalette,
  useShortcutAction,
  useShortcutSettings,
  usePaletteState,
} from './engine.ts';
import { Palette } from './palette.tsx';

/** Navigation actions that open a built-in view, when this build has the view. */
export const NAV_VIEWS: Partial<Record<ShortcutActionId, string>> = {
  'nav.inbox': 'inbox',
  'nav.starred': 'starred',
  'nav.done': 'done',
  'nav.snoozed': 'snoozed',
  'nav.screener': 'screener',
};

function NavAction({ actionId, view }: { actionId: ShortcutActionId; view: string }) {
  const navigate = useNavigate();
  useShortcutAction(
    actionId,
    () =>
      view === 'inbox' ? navigate({ to: '/' }) : navigate({ to: '/mail/$view', params: { view } }),
    { when: isBuiltInView(view) || isPresetRoute(view) },
  );
  return null;
}

/** `g c`: the calendar screen (only when the server offers calendar). */
function CalendarNavAction() {
  const navigate = useNavigate();
  const capabilities = useCapabilities();
  useShortcutAction('nav.calendar', () => navigate({ to: '/calendar' }), {
    when: capabilities.data?.capabilities.calendar !== undefined,
  });
  return null;
}

function undoContext(source: TriageContext['source']): TriageContext {
  return { threadIds: [], fromSelection: false, source, scope: 'global' };
}

/**
 * Feeds key events and the synced bindings to the engine, implements the global actions and
 * renders the palette, the cheat sheet and the selection count.
 */
export function KeyboardProvider({ children }: { children: React.ReactNode }) {
  const { resolved } = useShortcutSettings();
  const paletteState = usePaletteState();
  const [sheetOpen, setSheetOpen] = useState(false);

  useEffect(() => engine.setBindings(resolved.bindings), [resolved]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      engine.handleKeyDown(event);
    };
    window.addEventListener('keydown', onKeyDown);
    const offTriage = subscribeTriageDispatcher(() => engine.refresh());
    const offPickers = subscribePickerHost(() => engine.refresh());
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      offTriage();
      offPickers();
    };
  }, []);

  useShortcutAction(
    'palette.open',
    () => (paletteState.open ? setPalette({ open: false }) : openPalette()),
    { allowInOverlay: true },
  );
  useShortcutAction(
    'help.open',
    () => {
      setPalette({ open: false });
      setSheetOpen((open) => !open);
    },
    { allowInOverlay: true },
  );
  useShortcutAction(
    'undo',
    ({ source }) => {
      if (runCalendarUndo()) return;
      void dispatchTriage('undo', undoContext(source));
    },
    {
      enabled: () => calendarUndoAvailable() || canDispatchTriage('undo', undoContext('keyboard')),
    },
  );

  return (
    <>
      {children}
      {Object.entries(NAV_VIEWS).map(([actionId, view]) => (
        <NavAction key={actionId} actionId={actionId as ShortcutActionId} view={view} />
      ))}
      <CalendarNavAction />
      <Palette state={paletteState} onClose={() => setPalette({ open: false })} />
      <CheatSheet open={sheetOpen} onOpenChange={setSheetOpen} />
    </>
  );
}
