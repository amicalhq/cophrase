// SPDX-License-Identifier: AGPL-3.0-only

// Where AI surfaces link to: threads in the reader, a brief in Briefs, and Activity.
import type { Id } from '@cophrase/ids';
import type { useNavigate } from '@tanstack/react-router';

type Navigate = ReturnType<typeof useNavigate>;

/** Opens a thread in the inbox's reader. */
export function openThread(navigate: Navigate, threadId: string): void {
  void navigate({ to: '/', search: { thread: threadId as Id<'thr'> } });
}

/** Opens Briefs on one brief (`/briefs?brief=<id>`). */
export function openBrief(navigate: Navigate, briefId: string): void {
  void navigate({ to: '/briefs', search: { brief: briefId as Id<'brf'> } });
}

/** Opens AI Activity (what ran, why, what changed). */
export function openActivity(navigate: Navigate): void {
  void navigate({ to: '/activity' });
}
