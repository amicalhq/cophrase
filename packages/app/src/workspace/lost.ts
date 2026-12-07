// SPDX-License-Identifier: AGPL-3.0-only

// Workspaces lost while the page is open (removed, left, deleted: `workspace_removed`). Their
// stores go with the workspace, but what a screen already holds (a thread's body, a reply
// composer, what an extension shows with a thread) would stay until a reload: screens about mail of a
// lost workspace ask here and blank themselves. A workspace that comes back is no longer lost.
import { useSyncExternalStore } from 'react';

const lost = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;

function emit() {
  version++;
  for (const listener of [...listeners]) listener();
}

export function markWorkspaceLost(organizationId: string): void {
  if (lost.has(organizationId)) return;
  lost.add(organizationId);
  emit();
}

export function markWorkspaceBack(organizationId: string): void {
  if (lost.delete(organizationId)) emit();
}

export function isWorkspaceLost(organizationId: string | undefined | null): boolean {
  return organizationId ? lost.has(organizationId) : false;
}

export function subscribeLostWorkspaces(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Whether `organizationId` was lost while the page is open (re-renders when that changes). */
export function useWorkspaceLost(organizationId: string | undefined | null): boolean {
  useSyncExternalStore(subscribeLostWorkspaces, () => version);
  return isWorkspaceLost(organizationId);
}

/** For tests: forget every lost workspace. */
export function resetLostWorkspaces(): void {
  lost.clear();
  emit();
}
