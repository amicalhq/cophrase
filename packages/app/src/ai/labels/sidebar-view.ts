// SPDX-License-Identifier: AGPL-3.0-only

// "Show in sidebar" for an app label is a saved view over it: the sidebar lists views, so a label
// is shown exactly when it has one. The view is `label:"<name>"` as a single `label_id` clause.
import type { View } from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import { useMemo } from 'react';
import { writableViews } from '../../mail/store.ts';
import { isMultiWorkspace } from '../../workspace/set.ts';
import { useDeleteView, useViews } from '../../mail/views.tsx';

/** The view that shows only this label's mail, if the user has one. */
export function labelViewOf(views: readonly View[], labelId: string): View | undefined {
  return views.find(
    (view) =>
      view.presetKey === null &&
      view.query.clauses.length === 1 &&
      view.query.clauses[0]?.kind === 'label_id' &&
      view.query.clauses[0].value === labelId &&
      !view.query.clauses[0].negated,
  );
}

/** The views that show a label, by label id. */
export function useLabelViews(): { byLabel: Map<string, View>; ready: boolean } {
  const { views, ready } = useViews();
  const byLabel = useMemo(() => {
    const map = new Map<string, View>();
    for (const view of views) {
      const clause = view.query.clauses[0];
      if (clause?.kind === 'label_id' && labelViewOf([view], clause.value)) {
        map.set(clause.value, view);
      }
    }
    return map;
  }, [views]);
  return { byLabel, ready };
}

/** Adds the sidebar view for a label; resolves when the server has it. */
export async function showLabelInSidebar(labelId: Id<'lbl'>, name: string): Promise<void> {
  const views = writableViews();
  const tx = views.insert({
    id: newId('vw'),
    userId: '' as Id<'usr'>,
    name: name.slice(0, 120),
    icon: null,
    color: null,
    query: {
      raw: `label:${JSON.stringify(name).slice(0, 900)}`,
      // Several workspaces: views live in the home, and labels match by name in each one.
      clauses: [
        isMultiWorkspace()
          ? { kind: 'label', value: name, negated: false }
          : { kind: 'label_id', value: labelId, negated: false },
      ],
    },
    mailboxIds: null,
    groupBy: 'none',
    presetKey: null,
    hidden: false,
    position: 1000 + views.size,
    revision: 0,
  });
  await tx.when('settled');
}

/** Removes a label's sidebar view and its place in the layout setting (the label stays). */
export function useHideLabelFromSidebar(): (view: View) => Promise<void> {
  return useDeleteView();
}

/** Keeps the view's name in step with a renamed label. */
export async function renameLabelView(view: View, name: string): Promise<void> {
  if (view.name === name) return;
  await writableViews()
    .update(view.id, (draft) => {
      draft.name = name.slice(0, 120);
      draft.query = { ...draft.query, raw: `label:${JSON.stringify(name).slice(0, 900)}` };
    })
    .when('settled');
}
