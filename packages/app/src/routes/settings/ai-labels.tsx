// SPDX-License-Identifier: AGPL-3.0-only

// Settings > Labels (app labels: plain, filter and AI). `?edit=<label id>` opens the editor.
import type { Id } from '@cophrase/ids';
import { LabelsPage } from '../../ai/labels/page.tsx';
import { AiUnavailable, useAiGate } from '../../ai/settings/gate.tsx';

export interface LabelsSearch {
  edit?: Id<'lbl'> | undefined;
}

export function validateLabelsSearch(search: Record<string, unknown>): LabelsSearch {
  const edit = search.edit;
  return {
    edit:
      typeof edit === 'string' && /^lbl_[0-9a-z]{26}$/.test(edit) ? (edit as Id<'lbl'>) : undefined,
  };
}

export function LabelsSettingsPage({ edit }: LabelsSearch) {
  const gate = useAiGate();
  if (!gate.available) return <AiUnavailable loading={gate.loading} />;
  return <LabelsPage key={edit ?? ''} initialEdit={edit} />;
}
