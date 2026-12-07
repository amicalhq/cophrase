// SPDX-License-Identifier: AGPL-3.0-only

import { defaultUserSetting, parseFilterView, type Label } from '@cophrase/contracts';
import { describe, expect, it } from 'vitest';
import { briefExcerpt } from './cards.tsx';
import { needsYouSource, priorityLabel } from './waiting.ts';

const home = defaultUserSetting('home');
const label = (extra: Partial<Label>) =>
  ({
    id: 'lbl_0123456789abcdefghijklmnop',
    name: 'Priority',
    source: 'app',
    definition: { kind: 'ai', instruction: 'x', threshold: 0.7, examples: [] },
    ...extra,
  }) as Label;

describe('Needs you', () => {
  it('finds the AI priority label, not a provider or filter label of that name', () => {
    expect(priorityLabel([label({})])?.name).toBe('Priority');
    expect(priorityLabel([label({ source: 'provider', definition: null })])).toBeUndefined();
    expect(
      priorityLabel([label({ definition: { kind: 'filter', match: [] } as never })]),
    ).toBeUndefined();
  });

  it('reads AI priority first, then held mail, then unread mail from people', () => {
    const checkIns = { ...home, checkIns: { ...home.checkIns, enabled: true } };
    const priority = needsYouSource(checkIns, label({}));
    expect(priority.kind).toBe('priority');
    expect(parseFilterView(priority.source.view)).toEqual({
      base: 'inbox',
      clauses: [
        { kind: 'label', value: 'Priority', negated: false },
        { kind: 'is', value: 'unread', negated: false },
      ],
    });
    expect(needsYouSource(checkIns, undefined)).toEqual({
      kind: 'held',
      source: { view: 'held' },
    });
    expect(
      needsYouSource({ ...home, checkIns: { ...home.checkIns, enabled: false } }, undefined),
    ).toEqual({ kind: 'people', source: { view: 'people' } });
  });
});

describe('briefExcerpt', () => {
  it('drops Markdown marks and citation markers', () => {
    expect(briefExcerpt('## Today\n\n- **Ana** needs the deck[^1]\n- Ship _notes_ [2]')).toBe(
      'Today Ana needs the deck Ship notes',
    );
  });
});
