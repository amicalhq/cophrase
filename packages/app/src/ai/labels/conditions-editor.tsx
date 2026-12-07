// SPDX-License-Identifier: AGPL-3.0-only

// Edits a list of `MessageCondition`s (ANDed): "<is/is not> <kind> <text>" per row. Used by the
// filter-label editor.
import { MAX_CONDITIONS } from '@cophrase/contracts';
import { Button, Input } from '@cophrase/ui';
import { FieldSelect } from '../parts.tsx';
import { IconPlus, IconX } from '@tabler/icons-react';
import {
  ADDABLE_KINDS,
  emptyDraft,
  KIND_TEXT,
  takesText,
  type ConditionDraft,
  type ConditionKind,
} from './conditions.ts';

const PLACEHOLDER: Partial<Record<ConditionKind, string>> = {
  from: 'ana@example.com, example.com',
  to: 'sales@example.com, example.com',
  subjectContains: 'invoice',
  bodyContains: 'unsubscribe',
  header: 'value to look for',
  providerCategory: 'category_promotions',
};

export function ConditionsEditor({
  drafts,
  onChange,
}: {
  drafts: ConditionDraft[];
  onChange: (next: ConditionDraft[]) => void;
}) {
  const update = (index: number, patch: Partial<ConditionDraft>) =>
    onChange(drafts.map((draft, i) => (i === index ? { ...draft, ...patch } : draft)));
  return (
    <div className="flex flex-col gap-2" data-testid="conditions">
      {drafts.map((draft, index) => (
        <div key={index} data-testid="condition-row" className="flex flex-wrap items-center gap-2">
          <FieldSelect
            aria-label="Is or is not"
            data-testid="condition-negated"
            className="w-24"
            value={draft.negated ? 'not' : 'is'}
            onChange={(event) => update(index, { negated: event.target.value === 'not' })}
          >
            <option value="is">Mail that</option>
            <option value="not">Not mail that</option>
          </FieldSelect>
          {draft.kind === 'label' ? (
            <span className="text-sm text-fg-secondary">{KIND_TEXT.label}</span>
          ) : (
            <FieldSelect
              aria-label="Condition"
              data-testid="condition-kind"
              className="w-56"
              value={draft.kind}
              onChange={(event) => {
                const kind = event.target.value as ConditionKind;
                update(index, { ...emptyDraft(kind), negated: draft.negated });
              }}
            >
              {ADDABLE_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {KIND_TEXT[kind]}
                </option>
              ))}
            </FieldSelect>
          )}
          {draft.kind === 'header' ? (
            <Input
              aria-label="Header name"
              data-testid="condition-header"
              className="h-8 w-32"
              placeholder="List-Id"
              value={draft.header}
              onChange={(event) => update(index, { header: event.target.value })}
            />
          ) : null}
          {takesText(draft.kind) ? (
            <Input
              aria-label="Value"
              data-testid="condition-text"
              className="h-8 min-w-48 flex-1"
              placeholder={PLACEHOLDER[draft.kind] ?? ''}
              value={draft.text}
              onChange={(event) => update(index, { text: event.target.value })}
            />
          ) : null}
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label="Remove condition"
            onClick={() => onChange(drafts.filter((_, i) => i !== index))}
          >
            <IconX aria-hidden />
          </Button>
        </div>
      ))}
      <div>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="-ms-2"
          data-testid="condition-add"
          disabled={drafts.length >= MAX_CONDITIONS}
          onClick={() => onChange([...drafts, emptyDraft('from')])}
        >
          <IconPlus aria-hidden />
          Add condition
        </Button>
      </div>
    </div>
  );
}
