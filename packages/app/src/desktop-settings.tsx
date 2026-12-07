// SPDX-License-Identifier: AGPL-3.0-only

// Desktop: the app menu's Settings… (⌘,) opens settings from anywhere, first-run setup included,
// so a fresh install can reach settings before any mail is linked.
import { useNavigate } from '@tanstack/react-router';
import { useEffect } from 'react';
import { useSettingsHome } from './workspace/settings-links.ts';

/** The `window.postMessage` type the desktop preload sends for the menu's Settings… item. */
export const OPEN_SETTINGS_MESSAGE = 'cophrase:open-settings';

/** Whether a page message is the desktop asking to open settings. */
export function isOpenSettingsMessage(event: Pick<MessageEvent, 'data' | 'source'>): boolean {
  if (typeof window === 'undefined' || event.source !== window) return false;
  return (event.data as { type?: unknown } | null)?.type === OPEN_SETTINGS_MESSAGE;
}

/** Mounted once at the root; renders nothing. */
export function DesktopSettingsOpener() {
  const navigate = useNavigate();
  const home = useSettingsHome();
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (isOpenSettingsMessage(event)) void navigate(home);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [navigate, home]);
  return null;
}
