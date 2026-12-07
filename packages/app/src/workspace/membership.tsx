// SPDX-License-Identifier: AGPL-3.0-only

// Losing a workspace while the page is open (several workspaces): a toast says so, its section
// leaves the sidebar (the set closes its stores), and messages waiting in its Outbox stay in the
// tray as "couldn't be sent" until discarded, so nothing goes missing silently.
import { draftListOf } from '@cophrase/client';
import type { Draft } from '@cophrase/contracts';
import { notifyWorkspaceLost, outboxFailedTrayEntry, toast, type TrayEntry } from '@cophrase/ui';
import { useEffect, useSyncExternalStore } from 'react';
import { serverConnection } from '../api.ts';
import { forgetDockAskRefusal } from '../ai/cross-workspace.ts';
import { aiChat, aiDock } from '../ai/store.ts';
import { closeComposersOfWorkspace, composeCollections } from '../compose/store.ts';
import { queryClient } from '../data.ts';
import { existingMailStore } from '../mail/store.ts';
import { markWorkspaceBack, markWorkspaceLost } from './lost.ts';
import { disposeSettingsScope, settingsQueryClientOf } from './scope.tsx';
import { isMultiWorkspace, workspaceSet } from './set.ts';

/** Workspaces the person takes out of their list themselves: losing them needs no toast. */
const leavingOnPurpose = new Set<string>();

/**
 * Marks a workspace the person's own command takes out of their list, so its `workspace_removed`
 * event shows no toast. Returns what drops the mark, for a command that was refused.
 */
export function expectOwnRemoval(organizationId: string): () => void {
  leavingOnPurpose.add(organizationId);
  return () => leavingOnPurpose.delete(organizationId);
}

interface Stranded {
  id: string;
  subject: string;
  workspace: string;
}

let stranded: readonly Stranded[] = [];
const listeners = new Set<() => void>();
function setStranded(next: readonly Stranded[]) {
  stranded = next;
  for (const listener of [...listeners]) listener();
}

let watching = false;

/** Per-thread reads (the thread id third in the key). */
const THREAD_READS = new Set(['mail/thread', 'ai/thread-activity', 'calendar/context']);

/**
 * Forgets what the page holds of a workspace's mail once you lose it: its threads' and bodies'
 * cached reads, the AI dock's conversation about one of its threads, and every search (searches
 * span workspaces; read again, they leave it out). Extensions forget their own reads in `start`.
 */
export function forgetWorkspaceMail(organizationId: string): void {
  const registry = existingMailStore()?.workspaces?.registry;
  const ofThread = (id: unknown) =>
    typeof id === 'string' && registry?.thread(id) === organizationId;
  const ofMessage = (id: unknown) =>
    typeof id === 'string' && registry?.message(id) === organizationId;
  queryClient.removeQueries({
    predicate: ({ queryKey: [area, kind, id] }) => {
      const read = `${String(area)}/${String(kind)}`;
      return THREAD_READS.has(read) ? ofThread(id) : read === 'mail/body' && ofMessage(id);
    },
  });
  const dockThread = aiDock().get().threadId;
  if (dockThread && ofThread(dockThread)) {
    const chat = aiChat();
    void chat.stop();
    chat.messages = [];
    aiDock().setThread(null);
    aiDock().setPrompt('');
  }
  // After every listener of this event ran (the set drops the workspace synchronously), so the
  // reads that follow ask only the workspaces left.
  queueMicrotask(() => {
    void queryClient.resetQueries({ queryKey: ['mail', 'search'] });
  });
}

/** Starts watching membership (once per page; several workspaces only). */
export function watchWorkspaceMembership(): void {
  if (watching || !isMultiWorkspace()) return;
  watching = true;
  const set = workspaceSet();
  const names = new Map<string, string>();
  const remember = () => {
    for (const workspace of set.workspaces())
      names.set(workspace.organization.id, workspace.organization.name);
  };
  remember();
  set.subscribe(remember);

  // Outbox drafts as last seen, by workspace: what a removal strands.
  const outbox = new Map<string, Stranded>();
  const drafts = composeCollections().drafts;
  const scan = () => {
    outbox.clear();
    for (const row of drafts.state.values()) {
      const workspace = (row as Draft & { organizationId?: string }).organizationId;
      if (!workspace || draftListOf(row) !== 'outbox') continue;
      outbox.set(row.id, { id: row.id, subject: row.subject, workspace });
    }
  };
  scan();
  drafts.subscribeChanges(() => {
    // Rows of a removed workspace leave the collection after the event: keep the last scan.
    const before = new Map(outbox);
    scan();
    for (const [id, entry] of before) if (!set.get(entry.workspace)) outbox.set(id, entry);
  });

  serverConnection().transport.subscribe((event) => {
    if (event.type === 'capabilities') {
      // What the server offers may have changed: an ask across all mail may run now.
      forgetDockAskRefusal();
      // A workspace's capabilities or access changed: its own reads, here and every read of its
      // settings pages (what they show may depend on them).
      const id = event.organizationId;
      if (!id) return;
      void queryClient.invalidateQueries({ queryKey: ['capabilities', id] });
      void settingsQueryClientOf(id)?.invalidateQueries();
      return;
    }
    if (event.type === 'workspace_added') {
      markWorkspaceBack(event.organizationId);
      return;
    }
    if (event.type !== 'workspace_removed') return;
    const name = names.get(event.organizationId) ?? 'a workspace';
    // What is open from it goes now: its threads blank, its composers close, its
    // cached mail, searches and the dock's conversation about its thread go.
    markWorkspaceLost(event.organizationId);
    closeComposersOfWorkspace(event.organizationId);
    forgetWorkspaceMail(event.organizationId);
    disposeSettingsScope(event.organizationId);
    queryClient.removeQueries({ queryKey: ['capabilities', event.organizationId] });
    if (leavingOnPurpose.delete(event.organizationId)) return;
    notifyWorkspaceLost(name);
    const lost = [...outbox.values()].filter((entry) => entry.workspace === event.organizationId);
    if (lost.length > 0)
      setStranded([...stranded, ...lost.map((entry) => ({ ...entry, workspace: name }))]);
  });
}

/** Mounts the membership watcher with the shell. */
export function WorkspaceMembershipWatcher() {
  useEffect(() => watchWorkspaceMembership(), []);
  return null;
}

/** Tray entries for Outbox messages of a workspace you lost. */
export function useStrandedOutboxEntries(): TrayEntry[] {
  const list = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => stranded,
  );
  return list.map((entry) =>
    outboxFailedTrayEntry({
      id: `stranded-${entry.id}`,
      subject: entry.subject,
      onOpen: () =>
        toast.error(`“${entry.subject || '(no subject)'}” couldn’t be sent`, {
          description: `You’re no longer in ${entry.workspace}, so its mail can’t be sent from here.`,
        }),
      onDiscard: () => setStranded(stranded.filter((other) => other.id !== entry.id)),
    }),
  );
}
