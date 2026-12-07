// SPDX-License-Identifier: AGPL-3.0-only

import {
  COMPOSE_COMMANDS,
  MAIL_COMMANDS,
  type CommandResponse,
  type ContactSuggestResponse,
  type SendAsAlias,
  type Signature,
} from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import { FakeServer } from './fake-server.ts';

function setup() {
  const server = new FakeServer({ mail: { threads: 4, fixtures: false } });
  const transport = server.transport();
  const command = async (type: string, payload: unknown) => {
    const response = await transport.request({
      method: 'POST',
      path: '/v1/commands',
      body: { id: newId('cmd'), type, payload },
    });
    return response.body as CommandResponse;
  };
  const mailbox = (provider: string) =>
    server.mail!.mailboxes.find((box) => box.provider === provider)!;
  return { server, transport, command, mailbox };
}

describe('fake identities', () => {
  it('adds user identities to IMAP mailboxes only, without duplicates', async () => {
    const { command, mailbox } = setup();
    const imap = mailbox('imap');
    const id = newId('sas');
    expect(
      await command(COMPOSE_COMMANDS.createAlias, {
        id,
        mailboxId: imap.id,
        address: 'desk@studio.example',
        displayName: 'Desk',
      }),
    ).toMatchObject({ status: 'applied', result: { source: 'user', verified: false } });
    for (const address of ['DESK@studio.example', imap.address]) {
      expect(
        await command(COMPOSE_COMMANDS.createAlias, {
          id: newId('sas'),
          mailboxId: imap.id,
          address,
        }),
      ).toMatchObject({ status: 'rejected', error: { code: 'conflict' } });
    }
    expect(
      await command(COMPOSE_COMMANDS.createAlias, {
        id: newId('sas'),
        mailboxId: mailbox('gmail').id,
        address: 'x@northwind.example',
      }),
    ).toMatchObject({ status: 'rejected', error: { code: 'bad_request' } });
    expect(await command(COMPOSE_COMMANDS.deleteAlias, { id })).toMatchObject({
      status: 'applied',
    });
  });

  it('keeps provider aliases and imported signatures read-only', async () => {
    const { server, command, mailbox } = setup();
    const primary = server.identity!.aliases.find(
      (alias) => alias.mailboxId === mailbox('gmail').id,
    )!;
    const imported = server.identity!.seedProviderSignature(primary.id, '<p>From Gmail</p>');
    expect(server.identity!.aliases.find((a) => a.id === primary.id)!.defaultSignatureId).toBe(
      imported.id,
    );
    for (const [type, payload] of [
      [COMPOSE_COMMANDS.updateAlias, { id: primary.id, displayName: 'X' }],
      [COMPOSE_COMMANDS.deleteAlias, { id: primary.id }],
      [COMPOSE_COMMANDS.updateSignature, { id: imported.id, name: 'Mine' }],
      [COMPOSE_COMMANDS.deleteSignature, { id: imported.id }],
    ] as const) {
      expect(await command(type, payload)).toMatchObject({
        status: 'rejected',
        error: { code: 'bad_request' },
      });
    }
  });

  it('clears a deleted signature from aliases that used it', async () => {
    const { server, command, mailbox } = setup();
    const id = newId('sig');
    const created = await command(COMPOSE_COMMANDS.createSignature, {
      id,
      name: 'Work',
      body: { doc: null, html: '<p>Work</p>', text: 'Work' },
    });
    expect((created as { result: Signature }).result).toMatchObject({ source: 'user' });
    const primary = server.identity!.aliases.find(
      (alias) => alias.mailboxId === mailbox('imap').id,
    )!;
    const updated = await command(COMPOSE_COMMANDS.updateAlias, {
      id: primary.id,
      defaultSignatureId: id,
    });
    expect((updated as { result: SendAsAlias }).result.defaultSignatureId).toBe(id);
    await command(COMPOSE_COMMANDS.deleteSignature, { id });
    expect(server.identity!.aliases.find((a) => a.id === primary.id)!.defaultSignatureId).toBe(
      null,
    );
  });

  it('refuses unknown template variables', async () => {
    const { command } = setup();
    expect(
      await command(COMPOSE_COMMANDS.createTemplate, {
        id: newId('tpl'),
        name: 'Typo',
        body: { doc: null, html: '<p>{{recipient.firstname}}</p>', text: '' },
      }),
    ).toMatchObject({ status: 'rejected', error: { code: 'bad_request' } });
  });

  it('ranks like the server and keeps hidden addresses hidden', async () => {
    const { server, transport, command } = setup();
    const now = Date.now();
    server.identity!.seedContacts([
      {
        address: 'old@example.test',
        sentCount: 20,
        lastContactedAt: new Date(now - 300 * 86_400_000).toISOString(),
      },
      {
        address: 'new@example.test',
        sentCount: 1,
        lastContactedAt: new Date(now - 86_400_000).toISOString(),
      },
      {
        address: 'news@example.test',
        receivedCount: 90,
        lastContactedAt: new Date().toISOString(),
      },
    ]);
    await command(COMPOSE_COMMANDS.setContactHidden, {
      address: 'gone@example.test',
      hidden: true,
    });
    server.identity!.seedContacts([{ address: 'gone@example.test', sentCount: 5 }]);
    const response = await transport.request({
      method: 'GET',
      path: '/v1/mail/contacts/suggest?q=example',
    });
    expect((response.body as ContactSuggestResponse).suggestions.map((s) => s.address)).toEqual([
      'new@example.test',
      'old@example.test',
      'news@example.test',
    ]);
  });

  it('holds automatic replies and provider contacts per account, as the server answers', async () => {
    const { transport, command, mailbox } = setup();
    const gmail = mailbox('gmail');
    const get = async (path: string) => (await transport.request({ method: 'GET', path })).body;
    expect(await get(`/v1/mail/mailboxes/${gmail.id}/auto-reply`)).toMatchObject({
      autoReply: { enabled: false },
      supports: { subject: true },
    });
    const autoReply = {
      enabled: true,
      subject: 'Away',
      message: 'Back Monday',
      startAt: null,
      endAt: null,
      contactsOnly: false,
    };
    expect(
      await command(MAIL_COMMANDS.setAutoReply, { mailboxId: gmail.id, autoReply }),
    ).toMatchObject({ status: 'applied' });
    expect(await get(`/v1/mail/mailboxes/${gmail.id}/auto-reply`)).toMatchObject({ autoReply });
    expect(
      await command(MAIL_COMMANDS.setAutoReply, { mailboxId: mailbox('imap').id, autoReply }),
    ).toMatchObject({ status: 'rejected', error: { code: 'capability_unavailable' } });

    const lookup = `/v1/mail/mailboxes/${gmail.id}/contacts/lookup?address=zed@example.test`;
    expect(await get(lookup)).toEqual({ contact: null });
    const saved = await command(COMPOSE_COMMANDS.saveContact, {
      mailboxId: gmail.id,
      contactId: null,
      contact: {
        name: 'Zed Q',
        emails: ['zed@example.test'],
        phones: [],
        company: null,
        note: null,
      },
    });
    expect(saved).toMatchObject({ status: 'applied', result: { contact: { name: 'Zed Q' } } });
    expect(await get(lookup)).toMatchObject({ contact: { name: 'Zed Q' } });
    const suggestions = (await get('/v1/mail/contacts/suggest?q=zed')) as ContactSuggestResponse;
    expect(suggestions.suggestions).toMatchObject([{ address: 'zed@example.test', name: 'Zed Q' }]);
  });
});
