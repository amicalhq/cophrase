// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import type { ContactPhotoEntry, MailAdapter } from '../adapter.ts';
import { runAdapterPhotoConformance, type PhotoScenarioDriver } from '../conformance.ts';
import { GMAIL_SCOPES, GOOGLE_SCOPES, REQUESTED_SCOPES } from '../scopes.ts';
import { createGmailAdapter, type GmailAdapterOptions } from './adapter.ts';
import { FAKE_ACCESS_TOKEN, GmailFake } from './fake.ts';
import { sizedGooglePhotoUrl } from './photos.ts';

const address = 'user@example.test';
const PAGE_SIZE = 5;

function setup(options: GmailAdapterOptions = {}, pageSize: number | null = PAGE_SIZE) {
  const fake = new GmailFake({ address });
  const adapter = createGmailAdapter(
    {
      credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve(FAKE_ACCESS_TOKEN) },
      fetch: fake.fetch,
    },
    {
      scopes: REQUESTED_SCOPES.gmail,
      ...(pageSize !== null ? { contactPageSize: pageSize } : {}),
      sleep: () => Promise.resolve(),
      random: () => 0.5,
      gate: false,
      ...options,
    },
  );
  return { fake, adapter };
}

function driver(fake: GmailFake): PhotoScenarioDriver {
  const name = (id: string) => id.slice(id.indexOf(':') + 1);
  return {
    reset: () => Promise.resolve(fake.people.reset()),
    addPerson: ({ source, addresses, photo }) =>
      Promise.resolve(`${source}:${fake.people.add({ source, emails: addresses, photo })}`),
    setPhoto: (id, photo) => Promise.resolve(fake.people.setPhoto(name(id), photo)),
    removePerson: (id) => Promise.resolve(fake.people.remove(name(id))),
    setOwnPhoto: (photo) => Promise.resolve(fake.people.setOwnPhoto(photo)),
    expireCursors: () => Promise.resolve(fake.people.expireSyncTokens()),
    throttle: (count, seconds) => Promise.resolve(fake.people.throttle(count, seconds)),
  };
}

runAdapterPhotoConformance(
  'gmail',
  () => {
    const { fake, adapter } = setup();
    return Promise.resolve({ adapter, driver: driver(fake), teardown: () => adapter.close() });
  },
  { sources: ['contact', 'other_contact', 'directory'], pageSize: PAGE_SIZE },
);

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

describe('gmail contact photos', () => {
  it('derives capabilities.contacts from the grant', () => {
    expect(setup().adapter.capabilities.contacts).toBe(true);
    expect(setup({ scopes: [GMAIL_SCOPES.modify] }).adapter.capabilities.contacts).toBe(false);
    expect(setup({ scopes: null }).adapter.capabilities.contacts).toBe(false);
    expect(
      setup({ scopes: [GMAIL_SCOPES.modify, GOOGLE_SCOPES.otherContacts] }).adapter.capabilities
        .contacts,
    ).toBe(true);
  });

  it('asks for other contacts with the profile source, at 1000 people a page by default', async () => {
    const { fake, adapter } = setup({}, null);
    fake.people.add({ source: 'other_contact', emails: ['a@example.test'], photo: 'png' });
    await listAll(adapter);
    const other = fake.people.requests.find((r) => r.path === '/v1/otherContacts')!;
    expect(other.query.getAll('sources')).toEqual([
      'READ_SOURCE_TYPE_CONTACT',
      'READ_SOURCE_TYPE_PROFILE',
    ]);
    expect(other.query.get('pageSize')).toBe('1000');
    expect(other.query.get('requestSyncToken')).toBe('true');
  });

  it('lists only the sources the grant allows', async () => {
    const { fake, adapter } = setup({ scopes: [GMAIL_SCOPES.modify, GOOGLE_SCOPES.contacts] });
    fake.people.add({ source: 'contact', emails: ['a@example.test'], photo: 'png' });
    fake.people.add({ source: 'directory', emails: ['b@example.test'], photo: 'png' });
    const { entries } = await listAll(adapter);
    expect(entries.map((e) => e.source)).toEqual(['contact']);
    expect(fake.people.requests.map((r) => r.path)).toEqual(['/v1/people/me/connections']);
  });

  it('skips the directory of a consumer account, then never asks again', async () => {
    const { fake, adapter } = setup();
    fake.people.setDirectory(false);
    fake.people.add({ source: 'contact', emails: ['a@example.test'], photo: 'png' });
    const full = await listAll(adapter);
    expect(full.entries.map((e) => e.source)).toEqual(['contact']);
    const before = fake.people.requests.length;
    await listAll(adapter, full.syncCursor);
    const paths = fake.people.requests.slice(before).map((r) => r.path);
    expect(paths).not.toContain('/v1/people:listDirectoryPeople');
  });

  it('cuts a large directory off without a sync token, so it is read again', async () => {
    const { fake, adapter } = setup({ directoryMaxPages: 1 });
    for (let n = 0; n < PAGE_SIZE + 1; n += 1) {
      fake.people.add({ source: 'directory', emails: [`d${n}@example.test`], photo: 'png' });
    }
    const full = await listAll(adapter);
    expect(full.entries).toHaveLength(PAGE_SIZE);
    const before = fake.people.requests.length;
    await listAll(adapter, full.syncCursor);
    const directory = fake.people.requests
      .slice(before)
      .filter((r) => r.path === '/v1/people:listDirectoryPeople');
    expect(directory.map((r) => r.query.get('syncToken'))).toEqual([null]);
  });

  it('never sends the access token to the photo host, and refuses other hosts', async () => {
    const { fake, adapter } = setup();
    fake.people.add({ source: 'contact', emails: ['a@example.test'], photo: 'png' });
    const [entry] = (await listAll(adapter)).entries;
    expect(entry!.photo!.ref).toMatch(/=s96$/);
    expect(await adapter.getContactPhoto!(entry!.photo!)).not.toBeNull();
    expect(fake.people.photoRequestsWithAuth).toBe(0);
    const before = fake.people.requests.length;
    for (const ref of ['https://photos.example.test/a.png', 'http://lh3.googleusercontent.com/a']) {
      expect(await adapter.getContactPhoto!({ ref, version: ref })).toBeNull();
    }
    expect(fake.people.requests.length).toBe(before);
  });

  it('sizes photo URLs at 96 px', () => {
    expect(sizedGooglePhotoUrl('https://lh3.googleusercontent.com/a/abc=s100')).toBe(
      'https://lh3.googleusercontent.com/a/abc=s96',
    );
    expect(sizedGooglePhotoUrl('https://lh3.googleusercontent.com/-x/AAA/s100/photo.jpg')).toBe(
      'https://lh3.googleusercontent.com/-x/AAA/s96-c/photo.jpg',
    );
    expect(sizedGooglePhotoUrl('https://lh3.googleusercontent.com/photo.jpg')).toBe(
      'https://lh3.googleusercontent.com/photo.jpg?sz=96',
    );
  });
});
