// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { aiErrorText } from './describe.ts';

describe('aiErrorText with extra texts', () => {
  const extra = {
    errors: { report_limit: 'The report limit was reached.', timeout: 'Overridden.' },
  };

  it('reads a code the built-in table does not know from the extra texts', () => {
    expect(aiErrorText('report_limit', extra)).toBe('The report limit was reached.');
  });

  it('reads the extra text over the built-in text when both know the code', () => {
    expect(aiErrorText('timeout', extra)).toBe('Overridden.');
    expect(aiErrorText('timeout')).toBe('AI stopped responding. Try again.');
  });

  it('says a provider source is unavailable without naming it', () => {
    expect(aiErrorText('source_unavailable')).toBe(
      'This AI provider is unavailable right now. Try again later.',
    );
  });

  it('falls back to the generic line for an unknown code', () => {
    expect(aiErrorText('nothing_like_it')).toBe('AI couldn’t finish. Try again.');
    expect(aiErrorText('nothing_like_it', extra)).toBe('AI couldn’t finish. Try again.');
    expect(aiErrorText('constructor', extra)).toBe('AI couldn’t finish. Try again.');
  });
});
