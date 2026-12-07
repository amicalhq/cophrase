// SPDX-License-Identifier: AGPL-3.0-only

import type { MessageCondition } from '@cophrase/contracts';
import { describe, expect, it } from 'vitest';
import {
  describeCondition,
  emptyDraft,
  splitAddressList,
  toCondition,
  toConditions,
  toDraft,
  type ConditionDraft,
} from './conditions.ts';

const draft = (patch: Partial<ConditionDraft> & Pick<ConditionDraft, 'kind'>): ConditionDraft => ({
  ...emptyDraft(patch.kind),
  ...patch,
});

describe('filter label conditions', () => {
  it('splits addresses from domains', () => {
    expect(splitAddressList('ana@example.com, Example.org; b@x.example')).toEqual({
      addresses: ['ana@example.com', 'b@x.example'],
      domains: ['Example.org'],
    });
  });

  it('builds conditions the contract accepts, lowercasing domains', () => {
    const result = toCondition(draft({ kind: 'from', text: 'Ana@Example.com, News.Example.org' }));
    expect(result).toEqual({
      ok: true,
      condition: {
        kind: 'from',
        negated: false,
        match: { addresses: ['ana@example.com'], domains: ['news.example.org'] },
      },
    });
  });

  it('keeps "is not" and kinds without a value', () => {
    expect(toCondition(draft({ kind: 'listMail', negated: true }))).toEqual({
      ok: true,
      condition: { kind: 'listMail', negated: true },
    });
  });

  it('refuses an empty value, a bad domain and a bad header name', () => {
    expect(toCondition(draft({ kind: 'subjectContains' })).ok).toBe(false);
    expect(toCondition(draft({ kind: 'from', text: 'not a domain!' })).ok).toBe(false);
    expect(toCondition(draft({ kind: 'header', header: 'X Bad Name', text: 'a' })).ok).toBe(false);
    expect(toCondition(draft({ kind: 'header', header: 'X-Mailer', text: 'a' })).ok).toBe(true);
  });

  it('needs at least one condition and every one valid', () => {
    expect(toConditions([]).ok).toBe(false);
    expect(toConditions([draft({ kind: 'toMe' }), draft({ kind: 'bodyContains' })]).ok).toBe(false);
    const ok = toConditions([draft({ kind: 'toMe' }), draft({ kind: 'bodyContains', text: 'hi' })]);
    expect(ok.ok && ok.conditions).toHaveLength(2);
  });

  it('round-trips every kind the editor can build', () => {
    const conditions: MessageCondition[] = [
      {
        kind: 'from',
        negated: false,
        match: { addresses: ['a@b.example'], domains: ['b.example'] },
      },
      { kind: 'to', negated: true, match: { addresses: [], domains: ['list.example.com'] } },
      { kind: 'toMe', negated: false },
      { kind: 'header', negated: false, name: 'List-Id', contains: 'news' },
      { kind: 'providerCategory', negated: true, value: 'category_promotions' },
      { kind: 'label', negated: false, labelId: 'lbl_01jbx0000000000000000000a0' },
    ];
    for (const condition of conditions) {
      const back = toCondition(toDraft(condition));
      expect(back).toEqual({ ok: true, condition });
    }
  });

  it('describes a condition in a short line', () => {
    expect(
      describeCondition({
        kind: 'from',
        negated: true,
        match: { addresses: [], domains: ['a.co'] },
      }),
    ).toBe('is not: is from a.co');
    expect(describeCondition({ kind: 'hasAttachment', negated: false })).toBe('has an attachment');
  });
});
