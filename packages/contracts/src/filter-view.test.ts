// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { baseView, filterView, filterViewClauses, MailView, parseFilterView } from './mail.ts';

const LBL = 'lbl_0123456789abcdefghijklmnop';

describe('filter views', () => {
  it('round-trips through a MailView', () => {
    const view = filterView({
      base: 'inbox',
      clauses: [
        { kind: 'label', value: 'Client "A" work', negated: false },
        { kind: 'is', value: 'read', negated: false },
        { kind: 'since', value: '2026-11-03T00:00:00.000Z', negated: false },
      ],
    });
    expect(MailView.safeParse(view).success).toBe(true);
    expect(parseFilterView(view)?.clauses).toHaveLength(3);
    expect(baseView(view)).toBe('inbox');
  });

  it('refuses specs outside the filter bar', () => {
    expect(
      parseFilterView(
        'filter:{"base":"spam","clauses":[{"kind":"is","value":"read","negated":false}]}',
      ),
    ).toBeUndefined();
    expect(parseFilterView('filter:{"base":"inbox","clauses":[]}')).toBeUndefined();
    expect(
      parseFilterView(
        'filter:{"base":"inbox","clauses":[{"kind":"from","value":"x","negated":false}]}',
      ),
    ).toBeUndefined();
    expect(parseFilterView('filter:{nope}')).toBeUndefined();
    expect(baseView('starred')).toBe('starred');
  });

  it('puts the base view first', () => {
    expect(
      filterViewClauses({
        base: `label:${LBL}`,
        clauses: [{ kind: 'is', value: 'unread', negated: false }],
      }),
    ).toEqual([
      { kind: 'label_id', value: LBL, negated: false },
      { kind: 'is', value: 'unread', negated: false },
    ]);
  });
});
