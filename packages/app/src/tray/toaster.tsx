// SPDX-License-Identifier: AGPL-3.0-only

// Toasts at the bottom left, above the tray strip, and never over a panel above the tray or a
// full-screen composer's toolbar (they move beside the panel, or above it when there is no room).
import { Toaster } from '@cophrase/ui';
import { useSyncExternalStore } from 'react';
import { toastOffset, useKeepClear } from './panels.ts';

function subscribeResize(listener: () => void) {
  window.addEventListener('resize', listener);
  return () => window.removeEventListener('resize', listener);
}

const viewportKey = () => `${window.innerWidth}x${window.innerHeight}`;

export function TrayToaster() {
  const boxes = useKeepClear();
  // Re-render on resize.
  useSyncExternalStore(subscribeResize, viewportKey, () => '0x0');
  const { left, bottom } = toastOffset(boxes, {
    width: typeof window === 'undefined' ? 0 : window.innerWidth,
    height: typeof window === 'undefined' ? 0 : window.innerHeight,
  });
  const offset = { left, bottom };
  return <Toaster offset={offset} mobileOffset={offset} />;
}
