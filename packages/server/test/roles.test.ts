// SPDX-License-Identifier: AGPL-3.0-only

// The caller's role: parsing the stored `members.role` value and the one `requireRole` check.
import { describe, expect, it } from 'vitest';
import { memberRole, requireRole } from '../src/context.ts';
import { ServerError } from '../src/errors.ts';

describe('memberRole', () => {
  it('takes the highest known role and falls back to member', () => {
    expect(memberRole('owner')).toBe('owner');
    expect(memberRole('member,admin')).toBe('admin');
    expect(memberRole('admin,owner')).toBe('owner');
    // Stored roles are never trimmed: padding is not a way into a role.
    expect(memberRole('member, admin')).toBe('member');
    expect(memberRole(' owner')).toBe('member');
    expect(memberRole('owner ')).toBe('member');
    expect(memberRole('')).toBe('member');
    expect(memberRole(null)).toBe('member');
    expect(memberRole('superuser')).toBe('member');
  });
});

describe('requireRole', () => {
  it('passes at or above the minimum and refuses below it', () => {
    expect(() => requireRole({ role: 'owner' }, 'admin')).not.toThrow();
    expect(() => requireRole({ role: 'admin' }, 'admin')).not.toThrow();
    expect(() => requireRole({ role: 'member' }, 'member')).not.toThrow();
    for (const [role, min] of [
      ['member', 'admin'],
      ['admin', 'owner'],
    ] as const) {
      const attempt = () => requireRole({ role }, min);
      expect(attempt).toThrow(ServerError);
      expect(attempt).toThrow(expect.objectContaining({ code: 'forbidden', status: 403 }));
    }
  });
});
