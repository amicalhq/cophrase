// SPDX-License-Identifier: AGPL-3.0-only

import type { ThreadSummary } from '@cophrase/contracts';
import { describe, expect, it } from 'vitest';
import {
  fileSize,
  firstName,
  isBuiltInView,
  listTime,
  participantsLabel,
  recipientsLabel,
  viewLabelId,
} from './format.ts';

const thread = (participants: ThreadSummary['participants']) => ({ participants }) as ThreadSummary;

describe('participantsLabel', () => {
  const me = new Set(['sam@northwind.example']);

  it('shows one sender by full name and the owner as "me"', () => {
    expect(participantsLabel(thread([{ name: 'Priya Natarajan', email: 'p@x.example' }]), me)).toBe(
      'Priya Natarajan',
    );
    expect(participantsLabel(thread([{ email: 'SAM@northwind.example' }]), me)).toBe('me');
  });

  it('shows the last three of several by first name', () => {
    const label = participantsLabel(
      thread([
        { name: 'Ana Lima', email: 'a@x.example' },
        { name: 'Priya Natarajan', email: 'p@x.example' },
        { email: 'marcus@x.example' },
        { name: 'Sam Rivera', email: 'sam@northwind.example' },
      ]),
      me,
    );
    expect(label).toBe('Priya, marcus, me');
  });

  it('reads a "Last, First" name as First', () => {
    const label = participantsLabel(
      thread([
        { name: 'Doe, Jane', email: 'j@x.example' },
        { name: 'Sam Rivera', email: 'sam@northwind.example' },
      ]),
      me,
    );
    expect(label).toBe('Jane, me');
  });
});

describe('firstName', () => {
  it('takes the given name, dropping quotes and reordering "Last, First"', () => {
    expect(firstName({ name: 'Priya Natarajan', email: 'p@x.example' })).toBe('Priya');
    expect(firstName({ name: '"Lima, Ana"', email: 'a@x.example' })).toBe('Ana');
  });

  it('falls back to the first word without a trailing comma, then the local part', () => {
    expect(firstName({ name: 'Doe,', email: 'd@x.example' })).toBe('Doe');
    expect(firstName({ name: 'ops@x.example', email: 'ops@x.example' })).toBe('ops@x.example');
    expect(firstName({ email: 'marcus@x.example' })).toBe('marcus');
  });
});

describe('recipientsLabel', () => {
  it('names recipients by first name and the owner as "me"', () => {
    expect(
      recipientsLabel(
        [{ name: 'Doe, Jane', email: 'j@x.example' }],
        [{ email: 'sam@northwind.example' }],
        new Set(['sam@northwind.example']),
      ),
    ).toBe('to Jane, me');
  });
});

describe('views', () => {
  it('tells built-in views from label views', () => {
    expect(isBuiltInView('inbox')).toBe(true);
    expect(isBuiltInView('label:lbl_01')).toBe(false);
    expect(viewLabelId('label:lbl_01k6b37j00fc5ayxrr8ng8h1xs')).toBe(
      'lbl_01k6b37j00fc5ayxrr8ng8h1xs',
    );
    expect(viewLabelId('inbox')).toBeUndefined();
  });
});

describe('listTime and fileSize', () => {
  const now = new Date('2026-11-03T16:00:00');

  it('uses the time today, the day this year and the year before that', () => {
    expect(listTime('2026-11-03T09:41:00', now)).toMatch(/9:41/);
    expect(listTime('2026-10-03T09:41:00', now)).toMatch(/Oct/);
    expect(listTime('2024-10-03T09:41:00', now)).toMatch(/2024/);
    expect(listTime('not a date', now)).toBe('');
  });

  it('formats sizes', () => {
    expect(fileSize(512)).toBe('512 B');
    expect(fileSize(48_213)).toBe('47 KB');
    expect(fileSize(3 * 1024 * 1024)).toBe('3.0 MB');
  });
});
