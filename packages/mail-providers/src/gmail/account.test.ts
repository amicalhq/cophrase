// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { runAccountFeatureConformance } from '../account-conformance.ts';
import { GMAIL_SCOPES, GOOGLE_SCOPES, REQUESTED_SCOPES } from '../scopes.ts';
import { createGmailAdapter, type GmailAdapterOptions } from './adapter.ts';
import { FAKE_ACCESS_TOKEN, GmailFake } from './fake.ts';

const address = 'user@example.test';

function setup(options: GmailAdapterOptions = {}) {
  const fake = new GmailFake({ address });
  const adapter = createGmailAdapter(
    {
      credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve(FAKE_ACCESS_TOKEN) },
      fetch: fake.fetch,
    },
    {
      scopes: REQUESTED_SCOPES.gmail,
      sleep: () => Promise.resolve(),
      random: () => 0.5,
      gate: false,
      ...options,
    },
  );
  return { fake, adapter };
}

runAccountFeatureConformance('gmail', () => {
  const { fake, adapter } = setup();
  return Promise.resolve({
    adapter,
    driver: {
      addContact: ({ name, emails }) =>
        Promise.resolve(fake.people.add({ source: 'contact', emails, photo: null, name })),
      refuseAutoReplies: () => Promise.resolve(fake.refuseVacation()),
      refuseContactWrites: () => Promise.resolve(fake.people.refuseContactWrites()),
    },
    teardown: () => adapter.close(),
  });
});

describe('gmail account features', () => {
  it('reports the capabilities from the grant', () => {
    expect(setup().adapter.capabilities).toMatchObject({
      autoReplies: true,
      contactsWrite: true,
      calendarManage: true,
    });
    const narrow = setup({
      scopes: [GMAIL_SCOPES.modify, GOOGLE_SCOPES.contactsReadonly, GOOGLE_SCOPES.calendarReadonly],
    }).adapter.capabilities;
    expect(narrow).toMatchObject({
      autoReplies: false,
      contactsWrite: false,
      calendarManage: false,
    });
  });

  it('writes the vacation settings Gmail expects and keeps the domain restriction', async () => {
    const { fake, adapter } = setup();
    fake.setVacation({ enableAutoReply: false, restrictToDomain: true });
    await adapter.setAutoReply!({
      enabled: true,
      subject: 'Away',
      message: 'Back <soon> & well\nThanks',
      startAt: '2026-12-21T09:00:00.000Z',
      endAt: null,
      contactsOnly: false,
    });
    expect(fake.vacation()).toEqual({
      enableAutoReply: true,
      responseSubject: 'Away',
      responseBodyPlainText: 'Back <soon> & well\nThanks',
      responseBodyHtml: 'Back &lt;soon&gt; &amp; well<br>Thanks',
      restrictToContacts: false,
      restrictToDomain: true,
      startTime: String(Date.parse('2026-12-21T09:00:00.000Z')),
    });
  });

  it('reads an HTML-only reply set elsewhere as text', async () => {
    const { fake, adapter } = setup();
    fake.setVacation({
      enableAutoReply: true,
      responseBodyHtml: '<div>Away&nbsp;now</div><div>Call <b>me</b></div>',
    });
    expect((await adapter.getAutoReply!()).message).toBe('Away now\nCall me');
  });

  it('warms the contact search up before the first search', async () => {
    const { fake, adapter } = setup();
    fake.people.add({ source: 'contact', emails: ['cy@example.test'], photo: null });
    expect(await adapter.findContact!('cy@example.test')).not.toBeNull();
    expect(await adapter.findContact!('cy@example.test')).not.toBeNull();
    expect(fake.people.coldSearches).toBe(0);
  });

  it('ignores other contacts and keeps a job title when the company is cleared', async () => {
    const { fake, adapter } = setup();
    fake.people.add({ source: 'other_contact', emails: ['dee@example.test'], photo: null });
    expect(await adapter.findContact!('dee@example.test')).toBeNull();
    const id = fake.people.add({
      source: 'contact',
      emails: ['eve@example.test'],
      photo: null,
      organizations: [{ name: 'Old Co', title: 'Engineer' }],
    });
    await adapter.updateContact!(id, {
      name: 'Eve',
      emails: ['eve@example.test'],
      phones: [],
      company: null,
      note: null,
    });
    expect(fake.people.person(id)?.organizations).toEqual([{ name: '', title: 'Engineer' }]);
  });

  it('keeps a formatted reply written in Gmail when its text was not edited', async () => {
    const { fake, adapter } = setup();
    fake.setVacation({
      enableAutoReply: false,
      responseBodyHtml: '<p>Away <b>until</b> Monday</p>',
    });
    const read = await adapter.getAutoReply!();
    await adapter.setAutoReply!({ ...read, enabled: true });
    expect(fake.vacation()).toMatchObject({
      enableAutoReply: true,
      responseBodyHtml: '<p>Away <b>until</b> Monday</p>',
    });
    expect(fake.vacation().responseBodyPlainText).toBeUndefined();
    await adapter.setAutoReply!({ ...read, enabled: true, message: 'Back soon' });
    expect(fake.vacation()).toMatchObject({
      responseBodyPlainText: 'Back soon',
      responseBodyHtml: 'Back soon',
    });
  });

  it('keeps the types of addresses and phones the edit did not change', async () => {
    const { fake, adapter } = setup();
    const id = fake.people.add({
      source: 'contact',
      emails: ['Ann@Example.test'],
      emailTypes: { 'ann@example.test': 'work' },
      phones: [{ value: '+1 555 0100', type: 'workMobile' }],
      photo: null,
      name: 'Ann',
    });
    const found = await adapter.findContact!('ann@example.test');
    await adapter.updateContact!(id, {
      ...found!,
      emails: ['ann@example.test', 'ann@home.test'],
      phones: [...found!.phones, { number: '+1 555 0199', type: 'home' }],
    });
    expect(fake.people.person(id)).toMatchObject({
      emails: ['Ann@Example.test', 'ann@home.test'],
      emailTypes: { 'ann@example.test': 'work' },
      phones: [
        { value: '+1 555 0100', type: 'workMobile' },
        { value: '+1 555 0199', type: 'home' },
      ],
    });
  });

  it('searches again after the warm-up when the first search misses', async () => {
    const { fake, adapter } = setup();
    fake.people.add({ source: 'contact', emails: ['bo@example.test'], photo: null, name: 'Bo' });
    fake.people.lagAfterWarmup(1);
    expect(await adapter.findContact!('bo@example.test')).toMatchObject({ name: 'Bo' });
  });

  it('merges into the existing contact instead of creating a duplicate', async () => {
    const { fake, adapter } = setup();
    const id = fake.people.add({
      source: 'contact',
      emails: ['cy@example.test'],
      photo: null,
      name: 'Cy',
      phones: [{ value: '+1 555 0100', type: 'mobile' }],
      organizations: [{ name: 'Mound Co' }],
      note: 'Met at the game',
    });
    // The lookup missed while the cache was building (both searches after the warm-up).
    fake.people.lagAfterWarmup(2);
    expect(await adapter.findContact!('cy@example.test')).toBeNull();
    // What "Add to contacts" sends: a name and the sender's address, plus a second address.
    const saved = await adapter.createContact!({
      name: 'Cy Young',
      emails: ['CY@example.test', 'cy@work.example'],
      phones: [{ number: '+1 555 0100', type: 'mobile' }],
      company: null,
      note: null,
    });
    expect(saved.id).toBe(id);
    expect(saved).toMatchObject({
      name: 'Cy Young',
      emails: ['cy@example.test', 'cy@work.example'],
      phones: [{ number: '+1 555 0100', type: 'mobile' }],
      company: 'Mound Co',
      note: 'Met at the game',
    });
    expect(fake.people.person(id)).toMatchObject({
      name: 'Cy Young',
      emails: ['cy@example.test', 'cy@work.example'],
      note: 'Met at the game',
    });
    expect(fake.people.person(id)?.phones).toHaveLength(1);
  });
});
