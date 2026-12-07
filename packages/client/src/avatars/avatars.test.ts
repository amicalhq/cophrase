// SPDX-License-Identifier: AGPL-3.0-only

import { defaultUserSetting, type Avatar } from '@cophrase/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { createApiClient } from '../api.ts';
import { ownUserScopes } from '../settings.ts';
import { FakeServer } from '../testing/fake-server.ts';
import {
  avatarsCapability,
  createAvatarCollection,
  createAvatarMap,
  type AvatarCollection,
  createOnDemandAvatars,
  resolveAvatar,
  type AvatarPrivacy,
  type ResolveAvatarInput,
} from './index.ts';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const entries: Avatar[] = [
  { key: 'ana@example.test', kind: 'person', image: 'ava_contact1', revision: 1 },
  { key: 'gus@example.test', kind: 'public', image: SHA_A, revision: 1 },
  { key: 'shop.example.test', kind: 'brand', image: SHA_B, revision: 1 },
];
const map = new Map(entries.map((entry) => [entry.key, entry]));
const ALL_ON: AvatarPrivacy = defaultUserSetting('privacy').avatars;

function input(overrides: Partial<ResolveAvatarInput> = {}): ResolveAvatarInput {
  return {
    address: 'ana@example.test',
    brandAllowed: true,
    privacy: ALL_ON,
    lookup: (key) => map.get(key),
    capability: { version: 1, publicImageBase: '/v1/public/avatars/i/' },
    blobUrl: (path) => `https://api.example.test${path}`,
    ...overrides,
  };
}

describe('resolveAvatar', () => {
  it('serves person photos from the per-user route and public images from the public base', () => {
    expect(resolveAvatar(input())).toEqual({
      kind: 'photo',
      src: 'https://api.example.test/v1/mail/avatars/image/ava_contact1',
    });
    expect(resolveAvatar(input({ address: 'Gus@Example.test' }))).toEqual({
      kind: 'photo',
      src: `https://api.example.test/v1/public/avatars/i/${SHA_A}`,
    });
    expect(resolveAvatar(input({ address: 'news@shop.example.test' }))).toEqual({
      kind: 'logo',
      src: `https://api.example.test/v1/public/avatars/i/${SHA_B}`,
    });
  });

  it('uses an absolute public base as is', () => {
    const capability = { version: 1 as const, publicImageBase: 'https://img.example.test/' };
    expect(resolveAvatar(input({ address: 'gus@example.test', capability }))).toEqual({
      kind: 'photo',
      src: `https://img.example.test/${SHA_A}`,
    });
  });

  it('shows a logo only when the brand is allowed', () => {
    expect(resolveAvatar(input({ address: 'news@shop.example.test', brandAllowed: false }))).toBe(
      null,
    );
  });

  it('hides each kind with its switch', () => {
    const off = (patch: Partial<AvatarPrivacy>) => ({ ...ALL_ON, ...patch });
    expect(resolveAvatar(input({ privacy: off({ accountPhotos: false }) }))).toBe(null);
    expect(
      resolveAvatar(input({ address: 'gus@example.test', privacy: off({ gravatar: false }) })),
    ).toBe(null);
    expect(
      resolveAvatar(
        input({ address: 'news@shop.example.test', privacy: off({ companyLogos: false }) }),
      ),
    ).toBe(null);
  });

  it('never reads the map with every switch off', () => {
    let reads = 0;
    const privacy = { ...ALL_ON, accountPhotos: false, gravatar: false, companyLogos: false };
    const result = resolveAvatar(
      input({
        privacy,
        lookup: (key) => {
          reads += 1;
          return map.get(key);
        },
      }),
    );
    expect(result).toBe(null);
    expect(reads).toBe(0);
  });

  it('applies "Use initials" for a sender and for a domain', () => {
    const initials = (senders: string[], domains: string[]) => ({
      ...ALL_ON,
      initials: { senders, domains },
    });
    expect(resolveAvatar(input({ privacy: initials(['ana@example.test'], []) }))).toBe(null);
    expect(
      resolveAvatar(
        input({ address: 'news@shop.example.test', privacy: initials([], ['shop.example.test']) }),
      ),
    ).toBe(null);
  });

  it('draws monograms without the capability', () => {
    expect(resolveAvatar(input({ capability: undefined }))).toBe(null);
  });
});

describe('avatarsCapability', () => {
  it('reads the capability and ignores a malformed or disabled one', () => {
    expect(
      avatarsCapability({
        capabilities: { avatars: { version: 1, publicImageBase: '/v1/public/avatars/i/' } },
      }),
    ).toEqual({ version: 1, publicImageBase: '/v1/public/avatars/i/' });
    expect(avatarsCapability({ capabilities: { avatars: { version: 1 } } })).toBeUndefined();
    expect(
      avatarsCapability({
        capabilities: { avatars: { version: 1, publicImageBase: '/x/', enabled: false } },
      }),
    ).toBeUndefined();
    expect(avatarsCapability(undefined)).toBeUndefined();
  });
});

describe('createOnDemandAvatars', () => {
  it('asks once per address and never after a miss', () => {
    const onDemand = createOnDemandAvatars();
    expect(onDemand.path('Ana@Example.test')).toBe('/v1/mail/avatars/ana%40example.test');
    onDemand.miss('ana@example.test');
    expect(onDemand.path('ana@example.test')).toBe(null);
    expect(onDemand.path('not an address')).toBe(null);
  });
});

describe('createAvatarMap', () => {
  const open: AvatarCollection[] = [];
  afterEach(async () => {
    for (const collection of open.splice(0)) await collection.cleanup();
  });

  it('syncs nothing until started, then follows the feed in memory', async () => {
    const server = new FakeServer({ avatars: true });
    server.seedAvatar({ key: 'ana@example.test', kind: 'person', image: 'ava_1' });
    const api = createApiClient(server.transport());
    const collection = createAvatarCollection(
      api,
      async () => ownUserScopes(await api.session.get()),
      { pollIntervalMs: 0, retryBaseMs: 10, retryMaxMs: 20 },
    );
    open.push(collection);
    const avatars = createAvatarMap(collection);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(server.requests.filter((r) => r.path.includes('avatar'))).toEqual([]);
    expect(avatars.get('ana@example.test')).toBeUndefined();

    let changes = 0;
    avatars.subscribe(() => (changes += 1));
    avatars.start();
    await expect.poll(() => avatars.get('Ana@Example.test')?.image).toBe('ava_1');
    expect(changes).toBeGreaterThan(0);

    server.seedAvatar({ key: 'shop.example.test', kind: 'brand', image: SHA_B });
    await collection.utils.pull();
    await expect.poll(() => avatars.get('shop.example.test')?.kind).toBe('brand');
    // Rows read the map; nothing asks the server per address.
    const before = server.requests.length;
    for (let i = 0; i < 100; i += 1) avatars.get(`user${i}@example.test`);
    expect(server.requests.length).toBe(before);
  });

  it('serves the seeded images and reports the capability', async () => {
    const server = new FakeServer({ avatars: true });
    server.seedAvatar({ key: 'ana@example.test', kind: 'person', image: 'ava_1' });
    server.seedAvatar({ key: 'gus@example.test', kind: 'public', image: SHA_A });
    const get = (path: string) => server.handle({ method: 'GET', path });
    expect((await get('/v1/mail/avatars/image/ava_1')).status).toBe(200);
    expect((await get(`/v1/public/avatars/i/${SHA_A}`)).status).toBe(200);
    expect((await get('/v1/mail/avatars/image/ava_2')).status).toBe(404);
    expect((await get(`/v1/public/avatars/i/${SHA_B}`)).status).toBe(404);
    const capabilities = (await get('/v1/capabilities')).body as Parameters<
      typeof avatarsCapability
    >[0];
    expect(avatarsCapability(capabilities)?.publicImageBase).toBe('/v1/public/avatars/i/');
  });
});
