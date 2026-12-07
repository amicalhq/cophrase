// SPDX-License-Identifier: AGPL-3.0-only

// What every row of a mail list reads (sender pictures, marks extensions add, the avatar size),
// subscribed to once per list instead of once per row: a compact list scrolls through hundreds
// of rows, and per-row subscriptions cost frames.
import type { Id } from '@cophrase/ids';
import { useTheme, type SenderAvatarSize } from '@cophrase/ui';
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { useAvatarResolver, type AvatarResolver } from '../avatars/avatars.tsx';
import { useRowMarks } from '../extension/use.tsx';

export interface ThreadRowsShared {
  avatarFor: AvatarResolver;
  /** What extensions show beside a thread's marks, or null. */
  extensionMarksOf: (threadId: Id<'thr'>) => ReactNode;
  avatarSize: SenderAvatarSize;
}

const ThreadRowsContext = createContext<ThreadRowsShared | null>(null);

export function ThreadRowsProvider({ children }: { children: ReactNode }) {
  const avatarFor = useAvatarResolver();
  const extensionMarksOf = useRowMarks();
  // Default rows (40px) take a 32px avatar; Compact rows (36px) keep 28px.
  const avatarSize: SenderAvatarSize = useTheme().density === 'compact' ? 28 : 32;
  const value = useMemo(
    () => ({ avatarFor, extensionMarksOf, avatarSize }),
    [avatarFor, extensionMarksOf, avatarSize],
  );
  return <ThreadRowsContext.Provider value={value}>{children}</ThreadRowsContext.Provider>;
}

export function useThreadRows(): ThreadRowsShared {
  const value = useContext(ThreadRowsContext);
  if (!value) throw new Error('useThreadRows must be used inside <ThreadRowsProvider>');
  return value;
}
