// SPDX-License-Identifier: AGPL-3.0-only

import {
  CapabilitiesResponse,
  MAIL_COMMANDS,
  MailLinkingCapability,
  OAuthClientsResponse,
  type CommandResponse,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import { createApiClient } from '../api.ts';
import { createMailApi } from '../mail/api.ts';
import { FakeServer, type FakeServerOptions } from './fake-server.ts';

const REDIRECT = 'http://127.0.0.1:53682/callback';

function setup(options: FakeServerOptions = {}) {
  const server = new FakeServer({
    deployment: 'embedded',
    ...options,
    mail: { threads: 0, fixtures: false, ...(options.mail === true ? {} : options.mail) },
  });
  const transport = server.transport();
  const mail = createMailApi(createApiClient(transport));
  const command = async (type: string, payload: unknown) => {
    const response = await transport.request({
      method: 'POST',
      path: '/v1/commands',
      body: { id: newId('cmd'), type, payload },
    });
    return response.body as CommandResponse;
  };
  const save = async (clientId = 'own-app.apps.googleusercontent.com') => {
    const id = newId('oac');
    const response = await command(MAIL_COMMANDS.createOAuthClient, {
      id,
      provider: 'gmail',
      kind: 'desktop',
      clientId,
      clientSecret: 'own-app-secret',
    });
    return { id, response };
  };
  /** A whole desktop sign-in: start, then the hand-back. */
  const signIn = async (body: Record<string, unknown> = {}) => {
    const started = await transport.request({
      method: 'POST',
      path: '/v1/mail/oauth/gmail/start',
      body: { client: 'desktop', redirectUri: REDIRECT, ...body },
    });
    if (started.status !== 200) return started;
    return transport.request({
      method: 'POST',
      path: '/v1/mail/oauth/complete',
      body: { flowId: (started.body as { flowId: string }).flowId, state: 'state' },
    });
  };
  const linking = async () =>
    MailLinkingCapability.parse(
      CapabilitiesResponse.parse(
        (await transport.request({ method: 'GET', path: '/v1/capabilities' })).body,
      ).capabilities.mailLinking,
    );
  return { server, transport, mail, command, save, signIn, linking };
}

describe('fake OAuth linking', () => {
  it('reports own clients on an embedded server only, and the built-in Google client', async () => {
    expect(await setup().linking()).toEqual({
      version: 1,
      builtIn: { gmail: true, microsoft: true },
      ownClients: true,
    });
    expect(await setup({ mail: { oauth: { builtInGoogle: false } } }).linking()).toMatchObject({
      builtIn: { gmail: false, microsoft: true },
      ownClients: true,
    });
    expect(await setup({ deployment: 'remote' }).linking()).toMatchObject({ ownClients: false });
  });

  it('without a built-in Microsoft client, reports none and refuses a Microsoft sign-in', async () => {
    const { transport, linking } = setup({ mail: { oauth: { builtInMicrosoft: false } } });
    expect(await linking()).toMatchObject({ builtIn: { gmail: true, microsoft: false } });
    const start = (provider: string) =>
      transport.request({
        method: 'POST',
        path: `/v1/mail/oauth/${provider}/start`,
        body: { client: 'desktop', redirectUri: REDIRECT },
      });
    expect(await start('microsoft')).toMatchObject({
      status: 422,
      body: { details: { reason: 'client_unavailable' } },
    });
    expect((await start('gmail')).status).toBe(200);
  });

  it('saves a client, lists it without its secret, and refuses the same client ID twice', async () => {
    const scopes = { gmail: ['https://scope.example/mail'], microsoft: [] };
    const { mail, save } = setup({ mail: { oauth: { scopes } } });
    expect(await mail.oauth.clients()).toEqual({ clients: [], scopes });
    const { id, response } = await save();
    expect(response).toMatchObject({ status: 'applied', result: { id } });
    const listed = await mail.oauth.clients();
    expect(OAuthClientsResponse.parse(listed).clients).toEqual([
      {
        id,
        provider: 'gmail',
        kind: 'desktop',
        clientId: 'own-app.apps.googleusercontent.com',
        createdAt: expect.any(String) as string,
        mailboxIds: [],
      },
    ]);
    expect(JSON.stringify(listed)).not.toContain('own-app-secret');
    expect((await save()).response).toMatchObject({
      status: 'rejected',
      error: { code: 'conflict' },
    });
  });

  it('links a Gmail mailbox with a saved client and lists it under that client', async () => {
    const { server, mail, save, signIn } = setup({ mail: { oauth: { builtInGoogle: false } } });
    // No built-in client and none named: nothing to sign in with.
    expect(await signIn()).toMatchObject({
      status: 422,
      body: { details: { reason: 'client_unavailable' } },
    });
    expect((await signIn({ oauthClientId: newId('oac') })).status).toBe(422);

    const { id } = await save();
    const linked = await signIn({ oauthClientId: id });
    expect(linked.status).toBe(200);
    const { mailboxId } = linked.body as { mailboxId: Id<'mbx'> };
    expect(server.mail!.mailbox(mailboxId)?.mailbox).toMatchObject({
      provider: 'gmail',
      address: 'ada@gmail.example',
      status: 'ready',
    });
    expect((await mail.oauth.clients()).clients[0]!.mailboxIds).toEqual([mailboxId]);
    // A flow completes once.
    expect(
      (
        await server.transport().request({
          method: 'POST',
          path: '/v1/mail/oauth/complete',
          body: { flowId: newId('oaf'), state: 'state' },
        })
      ).status,
    ).toBe(400);
  });

  it('deleting a client asks its mailboxes to reconnect; signing in again restores them', async () => {
    const { server, mail, command, save, signIn } = setup();
    const first = await save();
    const { mailboxId } = (await signIn({ oauthClientId: first.id })).body as {
      mailboxId: Id<'mbx'>;
    };
    expect(await command(MAIL_COMMANDS.deleteOAuthClient, { id: first.id })).toMatchObject({
      status: 'applied',
    });
    expect(server.mail!.mailbox(mailboxId)?.mailbox.status).toBe('reconnect_required');
    expect((await mail.oauth.clients()).clients).toEqual([]);
    expect(await command(MAIL_COMMANDS.deleteOAuthClient, { id: first.id })).toMatchObject({
      status: 'rejected',
      error: { code: 'not_found' },
    });

    // The same account through another client: the same mailbox, in sync again.
    const second = await save('second-app.apps.googleusercontent.com');
    const again = await signIn({ oauthClientId: second.id, loginHint: 'ada@gmail.example' });
    expect(again.body).toEqual({ mailboxId });
    expect(server.mail!.mailbox(mailboxId)?.mailbox.status).toBe('ready');
    expect((await mail.oauth.clients()).clients[0]).toMatchObject({
      id: second.id,
      mailboxIds: [mailboxId],
    });
  });
});
