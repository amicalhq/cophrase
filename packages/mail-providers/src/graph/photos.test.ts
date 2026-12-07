// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import type { ContactPhotoEntry, MailAdapter } from '../adapter.ts';
import { runAdapterPhotoConformance, type PhotoScenarioDriver } from '../conformance.ts';
import { REQUESTED_SCOPES } from '../scopes.ts';
import type { GraphAdapterOptions } from './adapter.ts';
import { GraphFake } from './fake.ts';
import { GRAPH_DIRECTORY_REFRESH_MS } from './photos.ts';
import { graphHarness } from './testing.ts';

const PAGE_SIZE = 5;
const scopes = REQUESTED_SCOPES.microsoft.join(' ');

function setup(options: GraphAdapterOptions = {}, personal = false) {
  return graphHarness(new GraphFake({ address: 'user@example.test', personal }), {
    scopes,
    contactPageSize: PAGE_SIZE,
    ...options,
  });
}

function driver(fake: GraphFake): PhotoScenarioDriver {
  const raw = (id: string) => id.slice(id.indexOf(':') + 1);
  return {
    reset: () => Promise.resolve(fake.reset()),
    addPerson: ({ source, addresses, photo }) =>
      Promise.resolve(
        source === 'directory'
          ? `directory:${fake.contacts.addUser(addresses[0] ?? null, photo)}`
          : `contact:${fake.contacts.addContact(addresses, photo)}`,
      ),
    setPhoto: (id, photo) => Promise.resolve(fake.contacts.setContactPhoto(raw(id), photo)),
    removePerson: (id) => Promise.resolve(fake.contacts.removeContact(raw(id))),
    setOwnPhoto: (photo) => Promise.resolve(fake.contacts.setOwnPhoto(photo)),
    expireCursors: () => Promise.resolve(fake.expireDeltaTokens()),
    throttle: (count, seconds) => Promise.resolve(fake.throttle(count, seconds)),
  };
}

for (const personal of [false, true]) {
  runAdapterPhotoConformance(
    personal ? 'graph (personal account)' : 'graph',
    () => {
      const { fake, adapter } = setup({}, personal);
      return Promise.resolve({ adapter, driver: driver(fake), teardown: () => adapter.close() });
    },
    { sources: personal ? ['contact'] : ['contact', 'directory'], pageSize: PAGE_SIZE },
  );
}

async function listAll(adapter: MailAdapter, cursor: string | null = null) {
  const entries: ContactPhotoEntry[] = [];
  let current = cursor;
  for (;;) {
    const page = await adapter.listContactPhotos!(current);
    entries.push(...page.entries);
    if (!page.nextCursor) return { entries, syncCursor: page.syncCursor! };
    current = page.nextCursor;
  }
}

describe('graph contact photos', () => {
  it('derives capabilities.contacts from the grant', () => {
    expect(setup().adapter.capabilities.contacts).toBe(true);
    const old = setup({ scopes: 'Mail.ReadWrite Mail.Send User.Read User.ReadBasic.All' });
    expect(old.adapter.capabilities.contacts).toBe(false);
    expect(setup({ scopes: 'Contacts.Read' }).adapter.capabilities.contacts).toBe(true);
  });

  it('reads the default contacts folder delta and photo metadata in batches', async () => {
    const { fake, adapter } = setup();
    for (let n = 0; n < 3; n += 1) fake.contacts.addContact([`c${n}@example.test`], 'png');
    await listAll(adapter);
    const urls = fake.requests.map((r) => `${r.batched ? 'batch ' : ''}${new URL(r.url).pathname}`);
    expect(urls).toContain('/v1.0/me/contactFolders/contacts/contacts/delta');
    expect(urls.filter((u) => u.startsWith('batch /v1.0/me/contacts/'))).toHaveLength(3);
    expect(urls.filter((u) => u === '/v1.0/$batch')).toHaveLength(1);
  });

  it("keeps directory users to the tenant's own domains", async () => {
    const { fake, adapter } = setup();
    fake.contacts.setDomains(['example.test']);
    const member = fake.contacts.addUser('member@example.test', 'png');
    fake.contacts.addUser('guest@elsewhere.test', 'png');
    fake.contacts.addUser(null, 'png');
    const { entries } = await listAll(adapter);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: `directory:${member}`,
      addresses: ['member@example.test'],
      photo: { ref: `user:${member}` },
      source: 'directory',
    });
    const photo = await adapter.getContactPhoto!(entries[0]!.photo!);
    expect(photo?.mimeType).toBe('image/png');
    expect(fake.requests.at(-1)?.url).toContain(`/users/${member}/photos/96x96/$value`);
  });

  it('a personal account lists contacts only and asks for the stored own photo', async () => {
    const { fake, adapter } = setup({}, true);
    fake.contacts.addContact(['c@example.test'], 'png');
    fake.contacts.setOwnPhoto('jpeg');
    const { entries } = await listAll(adapter);
    expect(entries.map((e) => e.source)).toEqual(['contact']);
    const own = await adapter.getOwnPhoto!();
    expect((await adapter.getContactPhoto!(own!))?.mimeType).toBe('image/jpeg');
    expect(fake.requests.at(-1)?.url).toContain('/me/photo/$value');
  });

  it('reads the directory again in a changes listing once a week has passed', async () => {
    let now = Date.UTC(2026, 10, 1);
    const { fake, adapter } = setup({ now: () => now });
    fake.contacts.setDomains(['example.test']);
    fake.contacts.addUser('member@example.test', 'png');
    const full = await listAll(adapter);
    const users = () => fake.requests.filter((r) => new URL(r.url).pathname === '/v1.0/users');
    expect(users()).toHaveLength(1);
    const soon = await listAll(adapter, full.syncCursor);
    expect(users()).toHaveLength(1);
    now += GRAPH_DIRECTORY_REFRESH_MS;
    const later = await listAll(adapter, soon.syncCursor);
    expect(users()).toHaveLength(2);
    expect(later.entries.map((e) => e.source)).toEqual(['directory']);
  });

  it('throttled photo metadata in a batch surfaces as rate_limited', async () => {
    const { fake, adapter } = setup();
    fake.contacts.addContact(['c@example.test'], 'png');
    fake.throttle(1, 4, 'batchItem');
    await expect(adapter.listContactPhotos!(null)).rejects.toMatchObject({
      code: 'rate_limited',
      retryAfterMs: 4000,
    });
  });
});
