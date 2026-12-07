// SPDX-License-Identifier: AGPL-3.0-only

// One flat label list across workspaces. App labels with the same name (case-folded) in several
// workspaces show once; provider labels (Gmail labels, Outlook and IMAP folders) stay under their
// mailbox. A merged app label resolves to each workspace's own label id for lists and commands.
import { foldLabelName, type Label } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { ThreadListSource } from './api.ts';

// The server matches label names by the same fold.
export { foldLabelName };

type WorkspaceLabel = Label & { organizationId: Id<'org'> };

/**
 * Of several app labels in one workspace whose names fold equal, the one a name resolves to:
 * the one spelled exactly as asked (after NFC), else the oldest id (ids sort by creation).
 */
function preferred(a: WorkspaceLabel, b: WorkspaceLabel, name: string): WorkspaceLabel {
  const wanted = name.normalize('NFC');
  const exactA = a.name.normalize('NFC') === wanted;
  const exactB = b.name.normalize('NFC') === wanted;
  if (exactA !== exactB) return exactA ? a : b;
  return a.id <= b.id ? a : b;
}

export interface MergedLabel {
  /** Stable key: `app:<folded name>` or `provider:<label id>`. */
  key: string;
  source: Label['source'];
  /** Shown name (the first workspace's spelling; the home comes first when listed first). */
  name: string;
  color: string | null;
  /** Provider labels: their mailbox. App labels: null. */
  mailboxId: Id<'mbx'> | null;
  /** The labels merged here, in input order. */
  labels: readonly WorkspaceLabel[];
  /**
   * Each workspace's label. App labels: when several in one workspace fold to this name, the
   * one spelled as shown, else the oldest (see `duplicates`).
   */
  byWorkspace: ReadonlyMap<Id<'org'>, Id<'lbl'>>;
  /** Workspaces holding more than one app label that folds to this name (rename one). */
  duplicates: readonly Id<'org'>[];
  unreadCount: number;
  totalCount: number;
}

/**
 * Merges every workspace's labels: app labels by case-folded name, provider labels kept one per
 * label (under their mailbox). Order follows the input: pass the home workspace's labels first so
 * its spelling and color win.
 */
export function mergeLabels(labels: Iterable<WorkspaceLabel>): MergedLabel[] {
  const out = new Map<
    string,
    MergedLabel & {
      labels: WorkspaceLabel[];
      byWorkspace: Map<Id<'org'>, Id<'lbl'>>;
      duplicates: Id<'org'>[];
      chosen: Map<Id<'org'>, WorkspaceLabel>;
    }
  >();
  for (const label of labels) {
    const key =
      label.source === 'app' ? `app:${foldLabelName(label.name)}` : `provider:${label.id}`;
    let merged = out.get(key);
    if (!merged) {
      merged = {
        key,
        source: label.source,
        name: label.name,
        color: label.color,
        mailboxId: label.source === 'app' ? null : label.mailboxId,
        labels: [],
        byWorkspace: new Map(),
        duplicates: [],
        chosen: new Map(),
        unreadCount: 0,
        totalCount: 0,
      };
      out.set(key, merged);
    }
    merged.labels.push(label);
    const current = merged.chosen.get(label.organizationId);
    if (current) {
      if (!merged.duplicates.includes(label.organizationId))
        merged.duplicates.push(label.organizationId);
      const pick = preferred(current, label, merged.name);
      merged.chosen.set(label.organizationId, pick);
      merged.byWorkspace.set(label.organizationId, pick.id);
    } else {
      merged.chosen.set(label.organizationId, label);
      merged.byWorkspace.set(label.organizationId, label.id);
    }
    merged.color ??= label.color;
    merged.unreadCount += label.unreadCount;
    merged.totalCount += label.totalCount;
  }
  return [...out.values()].map(({ chosen: _chosen, ...merged }) => merged);
}

/**
 * Each workspace's app label with this name (folded, `foldLabelName`), by workspace. Several in
 * one workspace: the one spelled as asked, else the oldest.
 */
export function resolveLabelName(
  labels: Iterable<WorkspaceLabel>,
  name: string,
): Map<Id<'org'>, Id<'lbl'>> {
  const folded = foldLabelName(name);
  const chosen = new Map<Id<'org'>, WorkspaceLabel>();
  for (const label of labels) {
    if (label.source !== 'app' || foldLabelName(label.name) !== folded) continue;
    const current = chosen.get(label.organizationId);
    chosen.set(label.organizationId, current ? preferred(current, label, name) : label);
  }
  return new Map([...chosen].map(([organizationId, label]) => [organizationId, label.id]));
}

/**
 * The list of a merged label in one workspace (`label:<that workspace's id>`), or undefined when
 * the workspace has no such label (it gets no leg).
 */
export function labelSourceIn(
  merged: Pick<MergedLabel, 'byWorkspace'>,
  organizationId: Id<'org'>,
): ThreadListSource | undefined {
  const id = merged.byWorkspace.get(organizationId);
  return id ? { view: `label:${id}` } : undefined;
}
