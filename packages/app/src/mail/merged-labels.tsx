// SPDX-License-Identifier: AGPL-3.0-only

// An app label merged by name across workspaces (several workspaces): renaming or deleting it acts
// in every workspace that has it, and the dialogs say where. Each workspace keeps its own label
// (and its own AI definition); applying one to mail uses the mail's workspace's label, created
// there when missing (the command router, `workspace/routing.ts`).
import { foldLabelName, mergeLabels, type MergedLabel } from '@cophrase/client';
import { MAIL_COMMANDS, type Label } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  LabelRenameDialog,
  toast,
  type WorkspaceSummary as UiWorkspaceSummary,
} from '@cophrase/ui';
import { useNavigate } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { describeAiError } from '../ai/settings/api.ts';
import { apiFor, useWorkspaceMode, useWorkspaceSummaries, workspaceSet } from '../workspace/set.ts';
import { useLabels } from './hooks.ts';

type WorkspaceLabel = Label & { organizationId: Id<'org'> };

/** The merged app label with this name (folded), or undefined. */
export function useMergedLabel(name: string): MergedLabel | undefined {
  const labels = useLabels() as WorkspaceLabel[];
  return useMemo(() => {
    const folded = foldLabelName(name);
    return mergeLabels(labels.filter((l) => l.source === 'app' && l.organizationId)).find(
      (merged) => foldLabelName(merged.name) === folded,
    );
  }, [labels, name]);
}

async function send(organizationId: string, type: string, payload: object) {
  const response = await apiFor(organizationId).commands.send({ type, payload });
  if (response.status === 'rejected') throw new Error(response.error.message);
}

/** A change applied in some workspaces and refused in others (named), so it can be retried. */
export class PartialLabelChangeError extends Error {
  readonly failed: readonly string[];
  constructor(failed: readonly string[], names: (organizationId: string) => string) {
    super(`It didn’t apply in ${listNames(failed.map(names))}. Try again to finish.`);
    this.failed = failed;
  }
}

function listNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/**
 * Runs `run` in every workspace; one refusing doesn't stop the others. Throws a
 * `PartialLabelChangeError` naming those that failed (what applied stays; a retry redoes the
 * rest, and repeating it where it applied changes nothing).
 */
export async function inEveryWorkspace(
  organizationIds: readonly string[],
  run: (organizationId: string) => Promise<unknown>,
  names: (organizationId: string) => string = (id) =>
    workspaceSet().get(id)?.summary?.organization.name ?? id,
): Promise<void> {
  const results = await Promise.allSettled(organizationIds.map((id) => run(id)));
  const failed = organizationIds.filter((_, i) => results[i]!.status === 'rejected');
  if (failed.length > 0) throw new PartialLabelChangeError(failed, names);
}

/** Renames the label in every workspace that has it. */
export async function renameMergedLabel(merged: MergedLabel, name: string): Promise<void> {
  await inEveryWorkspace([...merged.byWorkspace.keys()], (organizationId) =>
    send(organizationId, MAIL_COMMANDS.updateLabel, {
      id: merged.byWorkspace.get(organizationId as Id<'org'>),
      name,
    }),
  );
}

/** Deletes the label (and its memberships) in every workspace that has it. */
export async function deleteMergedLabel(merged: MergedLabel): Promise<void> {
  await inEveryWorkspace([...merged.byWorkspace.keys()], (organizationId) =>
    send(organizationId, MAIL_COMMANDS.deleteLabel, {
      id: merged.byWorkspace.get(organizationId as Id<'org'>),
    }),
  );
}

function workspaceNames(list: UiWorkspaceSummary[]): string {
  const names = list.map((w) => w.name);
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** Rename and Delete for a merged label's list (several workspaces only). */
export function MergedLabelActions({ name }: { name: string }) {
  const multi = useWorkspaceMode() === 'multi';
  const merged = useMergedLabel(name);
  const summaries = useWorkspaceSummaries();
  const navigate = useNavigate();
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | undefined>();
  if (!multi || !merged) return null;
  const appliesIn: UiWorkspaceSummary[] = summaries
    .filter((s) => merged.byWorkspace.has(s.organization.id))
    .map((s) => ({ id: s.organization.id, name: s.organization.name }));
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        data-testid="label-rename"
        onClick={() => setRenaming(true)}
      >
        Rename
      </Button>
      <Button
        size="sm"
        variant="ghost"
        data-testid="label-delete"
        onClick={() => setDeleting(true)}
      >
        Delete
      </Button>
      <LabelRenameDialog
        open={renaming}
        onOpenChange={(open) => {
          setRenaming(open);
          setError(undefined);
        }}
        name={merged.name}
        appliesIn={appliesIn}
        pending={pending}
        error={error}
        onRename={(next) => {
          setPending(true);
          renameMergedLabel(merged, next)
            .then(() => {
              setRenaming(false);
              void navigate({ to: '/mail/label/name/$name', params: { name: next } });
            })
            .catch((failure: unknown) =>
              setError(
                failure instanceof PartialLabelChangeError
                  ? failure.message
                  : describeAiError(failure),
              ),
            )
            .finally(() => setPending(false));
        }}
      />
      <AlertDialog open={deleting} onOpenChange={setDeleting}>
        <AlertDialogContent data-testid="label-delete-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{merged.name}”?</AlertDialogTitle>
            <AlertDialogDescription data-testid="label-delete-applies">
              Deletes it in {workspaceNames(appliesIn)}. Mail keeps everything else; only the label
              goes.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={pending}
              onClick={() => {
                setPending(true);
                deleteMergedLabel(merged)
                  .then(() => {
                    setDeleting(false);
                    void navigate({ to: '/' });
                  })
                  .catch((failure: unknown) =>
                    toast.error('Couldn’t delete the label everywhere', {
                      description:
                        failure instanceof PartialLabelChangeError
                          ? failure.message
                          : describeAiError(failure),
                    }),
                  )
                  .finally(() => setPending(false));
              }}
            >
              Delete
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
