// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { canMirror, gmailLabelName, mirrorLine } from './mirror-logic.ts';

describe('label mirror text', () => {
  it('names the Gmail label', () => {
    expect(gmailLabelName('Receipts')).toBe('AI › Receipts');
  });

  it('offers the toggle for the user’s own app labels with a Gmail mailbox, or already mirrored', () => {
    const own = { ownerType: 'user', source: 'app', syncToProvider: false } as const;
    expect(canMirror(own, true)).toBe(true);
    expect(canMirror(own, false)).toBe(false);
    expect(canMirror({ ...own, syncToProvider: true }, false)).toBe(true);
    expect(canMirror({ ...own, ownerType: 'organization' }, true)).toBe(false);
    expect(canMirror({ ...own, ownerType: 'mailbox', source: 'provider' }, true)).toBe(false);
  });

  it('describes active, pending and waiting mirrors', () => {
    expect(mirrorLine({ status: 'active', errorCode: null }, 'Receipts')).toEqual({
      tone: 'ok',
      text: 'In Gmail as “AI › Receipts”.',
    });
    expect(mirrorLine({ status: 'pending', errorCode: null }, 'Receipts').tone).toBe('waiting');
    expect(mirrorLine({ status: 'pending', errorCode: 'no_write_access' }, 'R').text).toContain(
      'write access',
    );
  });

  it('describes each error code', () => {
    const line = (errorCode: string | null) =>
      mirrorLine({ status: 'error', errorCode }, 'Receipts');
    expect(line('name_taken').text).toContain('already has a label named “AI › Receipts”');
    expect(line('no_write_access').text).toContain('without write access');
    expect(line('forbidden').text).toContain('refused');
    expect(line('not_supported').text).toContain('can’t show mirrored labels');
    expect(line('rate_limited').text).toContain('(rate_limited)');
    expect(line(null).text).toBe('Couldn’t create the label in Gmail.');
    expect(line('name_taken').tone).toBe('error');
  });
});
