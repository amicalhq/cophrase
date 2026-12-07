// SPDX-License-Identifier: AGPL-3.0-only

// A label merged across workspaces keeps its own AI definition in each one. Editing it in one
// workspace shows the others' (when they differ, each on its own), and saves a changed one in
// its workspace. Several workspaces only.
import { MAIL_COMMANDS, type Label } from '@cophrase/contracts';
import { Button, LabelAiDefinitions, toast } from '@cophrase/ui';
import { useState } from 'react';
import {
  inEveryWorkspace,
  PartialLabelChangeError,
  useMergedLabel,
} from '../../mail/merged-labels.tsx';
import { apiFor, useWorkspaceMode, useWorkspaceSummaries } from '../../workspace/set.ts';
import { describeAiError } from '../settings/api.ts';

export function OtherWorkspaceDefinitions({ label }: { label: Label }) {
  const multi = useWorkspaceMode() === 'multi';
  const merged = useMergedLabel(label.name);
  const summaries = useWorkspaceSummaries();
  const [edits, setEdits] = useState<ReadonlyMap<string, string>>(new Map());
  const [busy, setBusy] = useState(false);
  if (!multi || !merged) return null;
  const others = merged.labels.filter(
    (other) => other.id !== label.id && other.definition?.kind === 'ai',
  );
  if (others.length === 0) return null;
  const definitions = others.flatMap((other) => {
    const summary = summaries.find((s) => s.organization.id === other.organizationId);
    if (!summary || other.definition?.kind !== 'ai') return [];
    return [
      {
        workspace: { id: summary.organization.id, name: summary.organization.name },
        definition: edits.get(other.organizationId) ?? other.definition.instruction,
      },
    ];
  });
  const save = async () => {
    setBusy(true);
    const changed = others.filter(
      (other) => edits.get(other.organizationId) !== undefined && other.definition?.kind === 'ai',
    );
    try {
      await inEveryWorkspace(
        changed.map((other) => other.organizationId),
        async (organizationId) => {
          const other = changed.find((o) => o.organizationId === organizationId)!;
          const next = edits.get(organizationId)!;
          const response = await apiFor(organizationId).commands.send({
            type: MAIL_COMMANDS.updateLabel,
            payload: {
              id: other.id,
              definition: { ...other.definition!, instruction: next.trim() },
            },
          });
          if (response.status === 'rejected') throw new Error(response.error.message);
        },
      );
      setEdits(new Map());
      toast.success('Saved in your other workspaces');
    } catch (failure) {
      // Keep only the edits that didn't save, so Save again retries those.
      if (failure instanceof PartialLabelChangeError) {
        const failed = new Set(failure.failed);
        setEdits((current) => new Map([...current].filter(([id]) => failed.has(id))));
      }
      toast.error('Couldn’t save everywhere', {
        description:
          failure instanceof PartialLabelChangeError ? failure.message : describeAiError(failure),
      });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="grid gap-2" data-testid="label-other-definitions">
      <p className="text-ui text-fg-tertiary">In your other workspaces</p>
      <LabelAiDefinitions
        key={label.id}
        definitions={definitions}
        onChange={(workspaceId, definition) =>
          setEdits((current) => {
            const next = new Map(current);
            for (const other of others)
              if (workspaceId === null || workspaceId === other.organizationId)
                next.set(other.organizationId, definition);
            return next;
          })
        }
      />
      {edits.size > 0 ? (
        <div>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void save()}>
            Save in other workspaces
          </Button>
        </div>
      ) : null}
    </div>
  );
}
