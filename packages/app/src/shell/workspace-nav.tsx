// SPDX-License-Identifier: AGPL-3.0-only

// The sidebar with several workspaces: one collapsible section per
// workspace (its icon, name, and lock when suspended) holding its mailboxes,
// then the flat list of app labels merged by name across workspaces. With one workspace the
// shell keeps its single Mailboxes section. Extensions' workspace marks show in each heading.
import { foldLabelName, mergeLabels } from '@cophrase/client';
import type { Label } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import {
  labelNavSection,
  workspaceNavSections,
  type MailboxNavEntry,
  type NavSection,
} from '@cophrase/ui';
import { Link } from '@tanstack/react-router';
import { useMemo } from 'react';
import { useWorkspaceMarks } from '../extension/use.tsx';
import { uiWorkspace } from '../workspace/ui-summary.ts';
import { useWorkspaceMode, useWorkspaceSummaries } from '../workspace/set.ts';

type WorkspaceLabel = Label & { organizationId: Id<'org'> };

/** The merged label route's name for a path (`/mail/label/name/<name>`), decoded. */
export function labelNameFromPath(pathname: string): string | undefined {
  const match = /^\/mail\/label\/name\/([^/]+)$/.exec(pathname);
  if (!match) return undefined;
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return undefined;
  }
}

/**
 * Sections for several workspaces, or null with one (the shell shows its Mailboxes section).
 * `mailboxes` are the shell's mailbox entries; `workspaceOf` names each one's workspace.
 */
export function useWorkspaceNav({
  mailboxes,
  workspaceOf,
  labels,
  pathname,
  expanded,
  onExpandedChange,
}: {
  mailboxes: MailboxNavEntry[];
  workspaceOf: (mailboxId: string) => string | undefined;
  labels: readonly Label[];
  pathname: string;
  expanded: ReadonlySet<string>;
  onExpandedChange: (mailboxId: string, open: boolean) => void;
}): { workspaces: NavSection[]; labels: NavSection | null } | null {
  const multi = useWorkspaceMode() === 'multi';
  const summaries = useWorkspaceSummaries();
  const markOf = useWorkspaceMarks();
  const activeName = labelNameFromPath(pathname);
  const merged = useMemo(
    () =>
      mergeLabels(
        (labels as WorkspaceLabel[]).filter(
          (label) => label.source === 'app' && label.organizationId !== undefined,
        ),
      ).sort((a, b) => a.name.localeCompare(b.name)),
    [labels],
  );
  if (!multi) return null;
  // An extension's badge and lock beside each workspace's name.
  const marks = (id: Id<'org'>) => {
    const mark = markOf(id);
    return {
      ...(mark?.badge !== undefined ? { badge: mark.badge } : {}),
      ...(mark?.locked ? { locked: true } : {}),
    };
  };
  const workspaces = summaries.map((summary) => ({
    ...uiWorkspace(summary),
    ...marks(summary.organization.id),
    mailboxes: mailboxes.filter((mailbox) => workspaceOf(mailbox.id) === summary.organization.id),
  }));
  const folded = activeName !== undefined ? foldLabelName(activeName) : undefined;
  return {
    workspaces: workspaceNavSections({ workspaces, expanded, onExpandedChange }),
    labels:
      merged.length > 0
        ? labelNavSection({
            labels: merged.map((label) => ({
              id: label.key,
              name: label.name,
              unread: label.unreadCount,
              active: folded !== undefined && foldLabelName(label.name) === folded,
              render: <Link to="/mail/label/name/$name" params={{ name: label.name }} />,
            })),
          })
        : null,
  };
}
