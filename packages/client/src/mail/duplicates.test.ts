// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  findDuplicates,
  mailboxAccountKey,
  ownDuplicateGroups,
  type DuplicateCandidate,
} from './duplicates.ts';

const ME = 'usr_me';
const OTHER_MEMBER = 'usr_other';

/** A mailbox as the server sends it: without a provider account id, the key is the address. */
function mailbox(overrides: Partial<DuplicateCandidate> & { id: string }): DuplicateCandidate {
  const address = overrides.address ?? 'person@example.test';
  return {
    organizationId: 'org_personal',
    provider: 'gmail',
    address,
    accountKey: address.toLowerCase(),
    status: 'ready',
    createdAt: '2026-11-01T00:00:00.000Z',
    ownerUserId: ME,
    ...overrides,
  };
}

describe('the merged views’ winner per account', () => {
  it('keys on provider and account key', () => {
    expect(mailboxAccountKey(mailbox({ id: 'mbx_a', address: 'Person@Example.test' }))).toBe(
      'gmail:person@example.test',
    );
    expect(mailboxAccountKey(mailbox({ id: 'mbx_a', accountKey: 'acct-1' }))).toBe('gmail:acct-1');
    const { groups } = findDuplicates([
      mailbox({ id: 'mbx_a' }),
      mailbox({ id: 'mbx_b', provider: 'imap' }),
      mailbox({ id: 'mbx_c', address: 'other@example.test' }),
    ]);
    expect(groups).toEqual([]);
  });

  it('prefers your own copy over one delegated to you, even an older delegated one', () => {
    const delegatedToMe = mailbox({
      id: 'mbx_delegated_to_me',
      ownerUserId: OTHER_MEMBER,
      organizationId: 'org_other',
      createdAt: '2020-01-01T00:00:00.000Z',
    });
    const own = mailbox({ id: 'mbx_own' });
    const result = findDuplicates([delegatedToMe, own], {
      userId: ME,
      delegated: new Set(['mbx_delegated_to_me']),
    });
    expect(result.winnerOf.get('mbx_delegated_to_me')?.id).toBe('mbx_own');
    expect([...result.losers]).toEqual(['mbx_delegated_to_me']);
    // Another member's copy delegated to you is not yours to resolve.
    expect(ownDuplicateGroups(result, ME)).toEqual([]);
  });

  it('among your own: delegated, then active, then oldest', () => {
    const personal = mailbox({ id: 'mbx_personal', createdAt: '2026-01-01T00:00:00.000Z' });
    const delegatedBox = mailbox({
      id: 'mbx_delegated',
      organizationId: 'org_acceptance',
      createdAt: '2026-11-12T00:00:00.000Z',
    });
    const delegated = new Set(['mbx_delegated']);
    expect(
      findDuplicates([personal, delegatedBox], { userId: ME, delegated }).winnerOf.get(
        'mbx_personal',
      )?.id,
    ).toBe('mbx_delegated');
    // Not delegated: the active one, whatever its age.
    const broken = { ...personal, status: 'reconnect_required' as const };
    expect(findDuplicates([broken, delegatedBox], { userId: ME }).winnerOf.get(broken.id)?.id).toBe(
      'mbx_delegated',
    );
    // Both active: the oldest.
    const result = findDuplicates([delegatedBox, personal], { userId: ME });
    expect(result.winnerOf.get('mbx_delegated')?.id).toBe('mbx_personal');
    expect(ownDuplicateGroups(result, ME)).toEqual([
      { key: 'gmail:person@example.test', winner: personal, losers: [delegatedBox] },
    ]);
  });

  it('is the same whatever the input order, and ignores removing rows', () => {
    const rows = [
      mailbox({ id: 'mbx_b', organizationId: 'org_b' }),
      mailbox({ id: 'mbx_a', organizationId: 'org_a' }),
      mailbox({ id: 'mbx_c', organizationId: 'org_c', status: 'removing' }),
    ];
    const forward = findDuplicates(rows, { userId: ME });
    const backward = findDuplicates([...rows].reverse(), { userId: ME });
    expect(forward.winnerOf.get('mbx_b')?.id).toBe('mbx_a');
    expect(backward.winnerOf.get('mbx_b')?.id).toBe('mbx_a');
    expect(forward.winnerOf.has('mbx_c')).toBe(false);
    expect([...forward.losers]).toEqual(['mbx_b']);
  });
});
