// SPDX-License-Identifier: AGPL-3.0-only

// Briefs across workspaces (several workspaces): each workspace writes its own, the page shows
// them merged, and what is done with one (marking it read, opening a thread it cites) acts in its
// workspace. With one workspace, nothing here is used.
import type { AiBrief } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { createUnionCollection } from '../../workspace/union-collection.ts';
import { apiFor, isMultiWorkspace, workspaceSet } from '../../workspace/set.ts';
import { aiCollections } from '../settings/data.ts';

/** Briefs a notification named the workspace of (before their row syncs). */
const hints = new Map<string, string>();

export function noteBriefWorkspace(briefId: string, organizationId: string | undefined): void {
  if (!organizationId || !/^org_[0-9a-z]{26}$/.test(organizationId)) return;
  hints.set(briefId, organizationId);
  if (hints.size > 200) hints.delete(hints.keys().next().value!);
}

let merged: ReturnType<typeof createMergedBriefs> | undefined;

function createMergedBriefs() {
  const set = workspaceSet();
  return createUnionCollection<AiBrief, Id<'brf'>>({
    id: 'ai-brief:all',
    getKey: (row) => row.id,
    sources: () =>
      set.entries().map((entry) => ({
        organizationId: entry.organizationId,
        collection: aiCollections({ key: entry.organizationId, api: entry.api }).briefs,
      })),
    subscribe: (listener) => set.subscribe(listener),
  });
}

/** Every workspace's briefs, tagged with their workspace (several workspaces only). */
export function mergedBriefs() {
  merged ??= createMergedBriefs();
  return merged;
}

/** The workspace a brief is in (several workspaces), else undefined. */
export function briefWorkspace(brief: AiBrief | Id<'brf'>): string | undefined {
  if (!isMultiWorkspace()) return undefined;
  if (typeof brief !== 'string' && 'organizationId' in brief)
    return (brief as AiBrief & { organizationId: string }).organizationId;
  const id = typeof brief === 'string' ? brief : brief.id;
  return merged?.state.get(id)?.organizationId ?? hints.get(id);
}

/** The client acting in a brief's workspace (the shared one with one workspace). */
export function briefApi(brief: AiBrief | Id<'brf'>) {
  return apiFor(briefWorkspace(brief));
}
