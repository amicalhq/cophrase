// SPDX-License-Identifier: AGPL-3.0-only

// Back and forward for the desktop app, which has no browser bar: the buttons beside the sidebar
// toggle and their keys (⌘[ and ⌘] on macOS, Alt+Left and Alt+Right elsewhere). In a browser
// tab the browser handles these.
import type { AppShellHistory } from '@cophrase/ui';
import { useRouter } from '@tanstack/react-router';
import { useEffect, useState } from 'react';

/** Running in the desktop app (its preload exposes `cophraseDesktop`). */
export const IN_DESKTOP =
  typeof window !== 'undefined' &&
  typeof (window as { cophraseDesktop?: unknown }).cophraseDesktop === 'object';

const MAC = typeof navigator !== 'undefined' && /Mac/i.test(navigator.userAgent);

/** The shortcut hint for the sidebar toggle. */
export const SIDEBAR_SHORTCUT = MAC ? '⌘B' : 'Ctrl+B';

/** Whether `event` is the platform's back (-1) or forward (1) key, else 0. */
export function historyKey(
  event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>,
  mac: boolean,
): -1 | 0 | 1 {
  if (event.shiftKey) return 0;
  if (mac) {
    if (!event.metaKey || event.ctrlKey || event.altKey) return 0;
    return event.key === '[' ? -1 : event.key === ']' ? 1 : 0;
  }
  if (!event.altKey || event.ctrlKey || event.metaKey) return 0;
  return event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
}

/**
 * Where the history stands: the current entry's index and the furthest one forward still
 * reachable (a new page drops the ones ahead, as a browser does).
 */
export function nextReach(
  reach: { index: number; top: number },
  action: 'PUSH' | 'REPLACE' | 'BACK' | 'FORWARD' | 'GO',
  index: number,
): { index: number; top: number } {
  if (action === 'PUSH') return { index, top: index };
  return { index, top: Math.max(reach.top, index) };
}

/** Back and forward for the shell, in the desktop app only (undefined in a browser). */
export function useWindowHistory(): AppShellHistory | undefined {
  const router = useRouter();
  const history = router.history;
  const [reach, setReach] = useState(() => {
    const index = history.location.state.__TSR_index ?? 0;
    return { index, top: index };
  });

  useEffect(() => {
    if (!IN_DESKTOP) return;
    return history.subscribe(({ location, action }) =>
      setReach((current) => nextReach(current, action.type, location.state.__TSR_index ?? 0)),
    );
  }, [history]);

  useEffect(() => {
    if (!IN_DESKTOP) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const step = historyKey(event, MAC);
      if (step === 0) return;
      // In text the keys are the field's (Alt+arrows move by word, ⌘[ outdents): leave them.
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable]')) return;
      event.preventDefault();
      if (step < 0) history.back();
      else history.forward();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [history]);

  if (!IN_DESKTOP) return undefined;
  return {
    canGoBack: reach.index > 0 && history.canGoBack(),
    canGoForward: reach.index < reach.top,
    onBack: () => history.back(),
    onForward: () => history.forward(),
    backShortcut: MAC ? '⌘[' : 'Alt+←',
    forwardShortcut: MAC ? '⌘]' : 'Alt+→',
  };
}
