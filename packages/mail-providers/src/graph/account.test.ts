// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { runAccountFeatureConformance } from '../account-conformance.ts';
import { GRAPH_SCOPES, REQUESTED_SCOPES } from '../scopes.ts';
import type { GraphAdapterOptions } from './adapter.ts';
import { GraphFake } from './fake.ts';
import { graphHarness } from './testing.ts';

const scopes = REQUESTED_SCOPES.microsoft.join(' ');

function setup(options: GraphAdapterOptions = {}) {
  return graphHarness(new GraphFake({ address: 'user@example.test' }), { scopes, ...options });
}

runAccountFeatureConformance('graph', () => {
  const { fake, adapter } = setup();
  return Promise.resolve({
    adapter,
    driver: {
      addContact: ({ name, emails }) =>
        Promise.resolve(fake.contacts.addContact(emails, null, { displayName: name })),
      refuseAutoReplies: () => {
        fake.mailboxSettingsRefused = true;
        return Promise.resolve();
      },
      refuseContactWrites: () => Promise.resolve(fake.contacts.refuseWrites()),
    },
    teardown: () => adapter.close(),
  });
});

describe('graph account features', () => {
  it('reports the capabilities from the grant', () => {
    expect(setup().adapter.capabilities).toMatchObject({
      autoReplies: true,
      contactsWrite: true,
      calendarManage: true,
    });
    const narrow = setup({
      scopes: [GRAPH_SCOPES.readWrite, GRAPH_SCOPES.contactsRead, GRAPH_SCOPES.calendarsRead].join(
        ' ',
      ),
    }).adapter.capabilities;
    expect(narrow).toMatchObject({
      autoReplies: false,
      contactsWrite: false,
      calendarManage: false,
    });
  });

  it('writes one HTML message to both audiences with a UTC schedule', async () => {
    const { fake, adapter } = setup();
    await adapter.setAutoReply!({
      enabled: true,
      subject: 'ignored',
      message: 'Away <now>\nBack Monday',
      startAt: '2026-12-21T09:00:00.000Z',
      endAt: '2027-01-04T17:30:00.000Z',
      contactsOnly: true,
    });
    expect(fake.autoReplies).toEqual({
      status: 'scheduled',
      externalAudience: 'contactsOnly',
      internalReplyMessage: 'Away &lt;now&gt;<br>Back Monday',
      externalReplyMessage: 'Away &lt;now&gt;<br>Back Monday',
      scheduledStartDateTime: { dateTime: '2026-12-21T09:00:00', timeZone: 'UTC' },
      scheduledEndDateTime: { dateTime: '2027-01-04T17:30:00', timeZone: 'UTC' },
    });
  });

  it('reads a schedule stored in another zone and a reply set elsewhere', async () => {
    const { fake, adapter } = setup();
    fake.autoReplies = {
      status: 'scheduled',
      externalAudience: 'all',
      internalReplyMessage: '<html><body><p>On leave</p><p>Ask Bo</p></body></html>',
      scheduledStartDateTime: {
        dateTime: '2026-12-21T09:00:00.0000000',
        timeZone: 'Europe/Berlin',
      },
      scheduledEndDateTime: { dateTime: '2026-12-22T09:00:00.0000000', timeZone: 'UTC' },
    };
    expect(await adapter.getAutoReply!()).toEqual({
      enabled: true,
      subject: null,
      message: 'On leave\nAsk Bo',
      startAt: '2026-12-21T08:00:00.000Z',
      endAt: '2026-12-22T09:00:00.000Z',
      contactsOnly: false,
    });
  });

  it('maps phone types onto the Graph phone fields', async () => {
    const { fake, adapter } = setup();
    const created = await adapter.createContact!({
      name: 'Ann Marie Lee',
      emails: ['ann@example.test'],
      phones: [
        { number: '1', type: 'mobile' },
        { number: '2', type: 'mobile' },
        { number: '3', type: 'home' },
        { number: '4', type: 'other' },
      ],
      company: null,
      note: null,
    });
    expect(fake.contacts.contact(created.id)).toMatchObject({
      displayName: 'Ann Marie Lee',
      givenName: 'Ann',
      surname: 'Marie Lee',
      mobilePhone: '1',
      businessPhones: ['2', '4'],
      homePhones: ['3'],
    });
  });

  it('escapes quotes in the address filter', async () => {
    const { fake, adapter } = setup();
    const id = fake.contacts.addContact(["o'neil@example.test"], null, { displayName: 'O' });
    expect((await adapter.findContact!("O'Neil@example.test"))?.id).toBe(id);
  });

  it('keeps "no replies outside the organization" and differing messages on a toggle', async () => {
    const { fake, adapter } = setup();
    fake.autoReplies = {
      status: 'disabled',
      externalAudience: 'none',
      internalReplyMessage: '<p>Out <b>today</b></p>',
      externalReplyMessage: '<p>Please write to support</p>',
    };
    const read = await adapter.getAutoReply!();
    await adapter.setAutoReply!({ ...read, enabled: true });
    expect(fake.autoReplies).toMatchObject({
      status: 'alwaysEnabled',
      externalAudience: 'none',
      internalReplyMessage: '<p>Out <b>today</b></p>',
      externalReplyMessage: '<p>Please write to support</p>',
    });
    // Turning "only my contacts" on, then off again: contacts only, then everyone.
    await adapter.setAutoReply!({ ...read, enabled: true, contactsOnly: true });
    expect(fake.autoReplies.externalAudience).toBe('contactsOnly');
    await adapter.setAutoReply!({ ...read, enabled: true, contactsOnly: false });
    expect(fake.autoReplies.externalAudience).toBe('all');
    // An edited message goes to both audiences.
    await adapter.setAutoReply!({ ...read, enabled: true, message: 'Back Monday' });
    expect(fake.autoReplies).toMatchObject({
      internalReplyMessage: 'Back Monday',
      externalReplyMessage: 'Back Monday',
    });
  });

  it('keeps the name parts and address names of a contact whose name was not edited', async () => {
    const { fake, adapter } = setup();
    const id = fake.contacts.addContact(['mary@example.test'], null, {
      displayName: 'Mary Anne Smith',
      givenName: 'Mary Anne',
      surname: 'Smith',
      emailNames: { 'mary@example.test': 'Mary (work)' },
    });
    const found = await adapter.findContact!('mary@example.test');
    await adapter.updateContact!(id, {
      ...found!,
      emails: ['mary@example.test', 'mary@home.test'],
      company: 'Acme',
    });
    expect(fake.contacts.contact(id)).toMatchObject({
      givenName: 'Mary Anne',
      surname: 'Smith',
      companyName: 'Acme',
      emailNames: { 'mary@example.test': 'Mary (work)', 'mary@home.test': 'Mary Anne Smith' },
    });
    await adapter.updateContact!(id, { ...found!, name: 'Mary Jones' });
    expect(fake.contacts.contact(id)).toMatchObject({ givenName: 'Mary', surname: 'Jones' });
  });
});
