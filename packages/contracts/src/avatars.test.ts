// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import type { Avatar } from './avatars.ts';
import {
  AVATAR_TONE_COUNT,
  avatarInitials,
  avatarInitialsOverride,
  avatarTone,
  pickAvatar,
  PublicAvatarKey,
  PublicAvatarLookupResponse,
} from './avatars.ts';
import { PrivacySetting } from './settings.ts';

const map = (entries: Avatar[]) => {
  const byKey = new Map(entries.map((e) => [e.key, e]));
  return (key: string) => byKey.get(key);
};
const person: Avatar = { key: 'ann@acme.test', kind: 'person', image: 'ava_1', revision: 1 };
const brand: Avatar = { key: 'acme.test', kind: 'brand', image: 'a'.repeat(64), revision: 1 };

describe('pickAvatar', () => {
  it('prefers the override, then a person picture, then an allowed brand, else a monogram', () => {
    const lookup = map([person, brand]);
    const base = { lookup, brandAllowed: true, initialsOnly: false };
    expect(pickAvatar({ ...base, address: 'ANN@acme.test', initialsOnly: true })).toEqual({
      kind: 'monogram',
    });
    expect(pickAvatar({ ...base, address: 'ANN@acme.test' })).toEqual({
      kind: 'person',
      image: 'ava_1',
    });
    expect(pickAvatar({ ...base, address: 'bob@acme.test' })).toEqual({
      kind: 'brand',
      image: brand.image,
      domain: 'acme.test',
    });
    expect(pickAvatar({ ...base, address: 'bob@acme.test', brandAllowed: false })).toEqual({
      kind: 'monogram',
    });
    expect(pickAvatar({ ...base, address: 'bob@sub.acme.test' })).toEqual({ kind: 'monogram' });
    expect(pickAvatar({ ...base, address: 'not-an-address' })).toEqual({ kind: 'monogram' });
  });
});

describe('avatarTone', () => {
  it('is stable, case-insensitive and in range', () => {
    expect(avatarTone('Ann@Acme.test ')).toBe(avatarTone('ann@acme.test'));
    // FNV-1a 32-bit of "a" is 0xe40c292c.
    expect(avatarTone('a')).toBe((0xe40c292c % AVATAR_TONE_COUNT) + 1);
    const seen = new Set<number>();
    for (let i = 0; i < 500; i++) {
      const tone = avatarTone(`user${i}@example.test`);
      expect(tone).toBeGreaterThanOrEqual(1);
      expect(tone).toBeLessThanOrEqual(AVATAR_TONE_COUNT);
      seen.add(tone);
    }
    expect(seen.size).toBe(AVATAR_TONE_COUNT);
  });
});

describe('avatarInitials', () => {
  it('uses first and last name, else the address', () => {
    expect(avatarInitials('Ann Marie Lee', 'a@x.test')).toBe('AL');
    expect(avatarInitials(null, 'zoe@x.test')).toBe('Z');
    expect(avatarInitials('"x@y.test"', 'q@x.test')).toBe('Q');
  });
});

describe('overrides', () => {
  it('matches exact senders and exact domains', () => {
    const o = { senders: ['ann@acme.test'], domains: ['news.test'] };
    expect(avatarInitialsOverride('Ann@Acme.test', o)).toBe(true);
    expect(avatarInitialsOverride('x@news.test', o)).toBe(true);
    expect(avatarInitialsOverride('x@sub.news.test', o)).toBe(false);
  });
});

describe('privacy.avatars two-flag form', () => {
  it('turns every source on for the two-flag form and maps brandLogos: true', () => {
    expect(
      PrivacySetting.parse({ avatars: { gravatar: false, brandLogos: false } }).avatars,
    ).toMatchObject({ accountPhotos: true, gravatar: true, companyLogos: true });
    expect(
      PrivacySetting.parse({ avatars: { gravatar: true, brandLogos: true } }).avatars,
    ).toMatchObject({ gravatar: true, companyLogos: true });
  });
  it('keeps a new value as stored', () => {
    const v = PrivacySetting.parse({
      avatars: { accountPhotos: false, gravatar: false, companyLogos: false, upstream: 'local' },
    }).avatars;
    expect(v).toMatchObject({ accountPhotos: false, gravatar: false, companyLogos: false });
    expect(v.upstream).toBe('local');
  });
});

describe('public lookup', () => {
  it('accepts only well-formed keys', () => {
    expect(PublicAvatarKey.safeParse('domain:acme.test').success).toBe(true);
    expect(PublicAvatarKey.safeParse(`gravatar:${'0'.repeat(64)}`).success).toBe(true);
    for (const bad of [
      'domain:ACME.test',
      'domain:localhost',
      'domain:1.2.3.4',
      'gravatar:xyz',
      'acme.test',
    ])
      expect(PublicAvatarKey.safeParse(bad).success).toBe(false);
  });
  it('parses each response shape', () => {
    expect(PublicAvatarLookupResponse.parse({ status: 'none' })).toEqual({ status: 'none' });
    expect(
      PublicAvatarLookupResponse.safeParse({
        status: 'found',
        image: 'b'.repeat(64),
        url: `https://avatars.example.test/${'b'.repeat(64)}`,
        kind: 'brand',
        mimeType: 'image/svg+xml',
      }).success,
    ).toBe(true);
  });
});
