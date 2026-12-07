// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { ProviderError } from '../adapter.ts';
import { FAKE_ACCESS_TOKEN, GmailFake } from '../gmail/fake.ts';
import { FAKE_CALENDAR_ACCESS_TOKEN, GoogleCalendarFake } from '../google-calendar/fake.ts';
import { FAKE_GRAPH_BASE_URL, FAKE_GRAPH_TOKEN, GraphFake } from '../graph/fake.ts';
import {
  gmailPushClient,
  googleCalendarPushClient,
  graphSubscriptionClient,
  isUnrenewableSubscription,
} from './clients.ts';
import { PubSubPushFake } from './fakes.ts';
import { PushRequestError, pushRequest, REFUSAL_BODY_LIMIT, scrubProviderMessage } from './http.ts';

const echo = (request: Request) => {
  const token = new URL(request.url).searchParams.get('validationToken');
  if (token !== null) {
    return Promise.resolve(
      new Response(token, { status: 200, headers: { 'content-type': 'text/plain' } }),
    );
  }
  return Promise.resolve(new Response(null, { status: 202 }));
};

describe('Gmail watch', () => {
  it('starts, renews and stops a watch; the fake publishes the address and history id', async () => {
    const fake = new GmailFake({ address: 'Someone@Example.com' });
    const client = gmailPushClient({
      fetch: fake.fetch,
      getAccessToken: () => Promise.resolve(FAKE_ACCESS_TOKEN),
    });
    expect(fake.push.notification()).toBeNull();
    const watch = await client.watch('projects/p/topics/gmail');
    expect(watch.historyId).toBe(String(fake.historyId));
    expect(watch.expiration.getTime()).toBeGreaterThan(Date.now() + 6 * 86_400_000);
    expect(fake.push.notification()).toEqual({
      emailAddress: 'Someone@Example.com',
      historyId: fake.historyId,
    });
    await client.watch('projects/p/topics/gmail');
    await client.stop();
    expect(fake.push.calls).toEqual(['watch', 'watch', 'stop']);
    expect(fake.push.notification()).toBeNull();
  });

  it('refuses an invalid topic and maps failures to provider errors', async () => {
    const fake = new GmailFake();
    const client = gmailPushClient({
      fetch: fake.fetch,
      getAccessToken: () => Promise.resolve(FAKE_ACCESS_TOKEN),
    });
    await expect(client.watch('gmail-topic')).rejects.toMatchObject({ code: 'invalid_request' });
    fake.push.failWatches(1, 503);
    await expect(client.watch('projects/p/topics/t')).rejects.toBeInstanceOf(ProviderError);
    const unauthorized = gmailPushClient({
      fetch: fake.fetch,
      getAccessToken: () => Promise.resolve('wrong'),
    });
    await expect(unauthorized.watch('projects/p/topics/t')).rejects.toMatchObject({
      code: 'auth_expired',
    });
  });
});

describe('Graph subscriptions', () => {
  const setup = (deliver = echo) => {
    const fake = new GraphFake();
    fake.subscriptions.deliver = deliver;
    const client = graphSubscriptionClient(
      { fetch: fake.fetch, getAccessToken: () => Promise.resolve(FAKE_GRAPH_TOKEN) },
      FAKE_GRAPH_BASE_URL,
    );
    return { fake, client };
  };
  const request = (expiration = new Date(Date.now() + 86_400_000)) => ({
    resource: 'me/messages',
    notificationUrl: 'https://server.example/v1/push/graph',
    lifecycleNotificationUrl: 'https://server.example/v1/push/graph',
    clientState: 'state-1',
    expiration,
  });

  it('validates the endpoint, then creates, renews, notifies and deletes', async () => {
    const delivered: unknown[] = [];
    const { fake, client } = setup(async (req) => {
      if (!new URL(req.url).searchParams.has('validationToken')) delivered.push(await req.json());
      return echo(req);
    });
    const created = await client.create(request());
    expect(fake.subscriptions.delivered.map((d) => d.kind)).toEqual(['validation', 'validation']);
    const later = new Date(Date.now() + 2 * 86_400_000);
    expect((await client.renew(created.id, later)).expiration.getTime()).toBe(later.getTime());
    expect(await fake.subscriptions.emit('me/messages', 'created', 'AAMk1')).toEqual([202]);
    expect(delivered).toEqual([
      {
        value: [
          expect.objectContaining({
            subscriptionId: created.id,
            clientState: 'state-1',
            changeType: 'created',
            resource: 'me/messages/AAMk1',
          }),
        ],
      },
    ]);
    await client.remove(created.id);
    expect(fake.subscriptions.live()).toEqual([]);
    // Removing again is not an error (already gone).
    await client.remove(created.id);
    await expect(client.renew(created.id, later)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('refuses a subscription whose endpoint does not echo the validation token', async () => {
    const { fake, client } = setup(() => Promise.resolve(new Response('nope', { status: 403 })));
    await expect(client.create(request())).rejects.toMatchObject({ code: 'invalid_request' });
    expect(fake.subscriptions.live()).toEqual([]);
  });

  it('refuses lifetimes over the limit', async () => {
    const { client } = setup();
    await expect(
      client.create(request(new Date(Date.now() + 5000 * 60_000))),
    ).rejects.toMatchObject({ code: 'invalid_request' });
  });
});

describe('push refusals', () => {
  const graphRefusal = (status: number, code: string, message: string) => {
    const fake = new GraphFake();
    fake.subscriptions.deliver = echo;
    fake.subscriptions.failRenewals(1, status, { code, message });
    return graphSubscriptionClient(
      { fetch: fake.fetch, getAccessToken: () => Promise.resolve(FAKE_GRAPH_TOKEN) },
      FAKE_GRAPH_BASE_URL,
    );
  };
  const refusedRenewal = async (status: number, code: string, message: string) => {
    const client = graphRefusal(status, code, message);
    const created = await client.create({
      resource: 'me/messages',
      notificationUrl: 'https://server.example/v1/push/graph',
      clientState: 'state-1',
      expiration: new Date(Date.now() + 86_400_000),
    });
    return client.renew(created.id, new Date(Date.now() + 2 * 86_400_000)).then(
      () => null,
      (error: unknown) => error,
    );
  };

  it('carries Graph’s code and a scrubbed message, never the token', async () => {
    const error = await refusedRenewal(
      400,
      'ExtensionError',
      `Operation: Update; Exception: [Status Code: BadRequest; Reason: Subscription for user@example.com at https://server.example/v1/push/graph?x=1 is invalid; token ${FAKE_GRAPH_TOKEN}${'a'.repeat(40)}]`,
    );
    expect(error).toBeInstanceOf(PushRequestError);
    const refusal = error as PushRequestError;
    expect(refusal).toMatchObject({
      code: 'invalid_request',
      status: 400,
      providerCode: 'ExtensionError',
    });
    expect(refusal.message).toBe('subscriptions.update: HTTP 400 ExtensionError');
    expect(refusal.providerMessage).toContain('Subscription for <address> at <url> is invalid');
    expect(refusal.providerMessage).not.toContain('example.com');
    expect(refusal.providerMessage).not.toContain(FAKE_GRAPH_TOKEN);
    // "Invalid" is not "gone": the renewal is retried.
    expect(isUnrenewableSubscription(refusal)).toBe(false);
  });

  it('tells a subscription Graph won’t renew from a refusal worth retrying', async () => {
    const unrenewable = async (status: number, code: string, message: string) =>
      isUnrenewableSubscription(await refusedRenewal(status, code, message));
    // 404: Graph no longer has it.
    expect(await unrenewable(404, 'ResourceNotFound', 'The object was not found.')).toBe(true);
    // 400 with a subscription-gone code.
    expect(await unrenewable(400, 'ResourceNotFound', 'The object was not found.')).toBe(true);
    expect(await unrenewable(400, 'SubscriptionNotFound', 'Gone.')).toBe(true);
    // 400 with a generic code: only when the message says the subscription is gone or expired.
    expect(await unrenewable(400, 'ExtensionError', 'Subscription was not found.')).toBe(true);
    expect(await unrenewable(400, 'InvalidRequest', 'The subscription has expired.')).toBe(true);
    expect(await unrenewable(400, 'BadRequest', 'Subscription does not exist.')).toBe(true);
    expect(await unrenewable(400, 'InvalidRequest', 'Bad expiry.')).toBe(false);
    expect(await unrenewable(400, 'ExtensionError', 'Operation: Update; Exception: [Busy]')).toBe(
      false,
    );
    expect(await unrenewable(400, 'InvalidRequest', 'Subscription expiration is too far.')).toBe(
      false,
    );
    expect(await unrenewable(400, 'ExtensionError', 'Subscription is invalid.')).toBe(false);
    expect(await unrenewable(400, 'BadRequest', 'Malformed body.')).toBe(false);
    // Other statuses retry, 410 and 403 included.
    expect(await unrenewable(410, 'Gone', 'Subscription expired.')).toBe(false);
    expect(await unrenewable(403, 'Forbidden', 'Subscription was not found.')).toBe(false);
    expect(await unrenewable(503, 'ServiceUnavailable', 'Try later.')).toBe(false);
    expect(await unrenewable(429, 'ApplicationThrottled', 'Slow down.')).toBe(false);
    // Only an HTTP refusal counts.
    expect(isUnrenewableSubscription(new ProviderError('not_found', 'gone'))).toBe(false);
    expect(isUnrenewableSubscription(new Error('Subscription was not found.'))).toBe(false);
  });

  it('reads at most the first 4 KB of a refusal and scrubs host names', async () => {
    let pulled = 0;
    const chunk = new TextEncoder().encode('x'.repeat(1024));
    const huge = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    const error = await pushRequest(
      {
        fetch: () => Promise.resolve(new Response(huge, { status: 500 })),
        getAccessToken: () => Promise.resolve('t'),
      },
      'GET',
      'https://server.example/x',
      'big.call',
    ).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(PushRequestError);
    expect(error).toMatchObject({ status: 500, providerCode: null, providerMessage: null });
    expect(pulled).toBeLessThanOrEqual(REFUSAL_BODY_LIMIT + 2 * chunk.byteLength);
    expect(
      scrubProviderMessage(
        'Backend outlook.office365.com (10.1.2.3) failed for tenant contoso.onmicrosoft.com.',
      ),
    ).toBe('Backend <host> (<host>) failed for tenant <host>.');
  });

  it('scrubs messages and keeps them short', () => {
    expect(scrubProviderMessage(undefined)).toBeNull();
    expect(scrubProviderMessage('   ')).toBeNull();
    expect(scrubProviderMessage('x'.repeat(10) + ' ' + 'y '.repeat(200))!.length).toBe(200);
  });
});

describe('Google Calendar channels', () => {
  it('opens a channel with a sync message, notifies with growing numbers, and stops', async () => {
    const fake = new GoogleCalendarFake({ address: 'user@example.com' });
    const received: Headers[] = [];
    fake.push.deliver = (req) => {
      received.push(req.headers);
      return Promise.resolve(new Response(null, { status: 200 }));
    };
    const client = googleCalendarPushClient({
      fetch: fake.fetch,
      getAccessToken: () => Promise.resolve(FAKE_CALENDAR_ACCESS_TOKEN),
    });
    const channel = await client.watchEvents('user@example.com', {
      id: 'psb-channel-1',
      address: 'https://server.example/v1/push/google-calendar',
      token: 'secret-token',
      expiration: new Date(Date.now() + 86_400_000),
    });
    expect(channel.resourceId).not.toBe('');
    await fake.push.emit('user@example.com');
    expect(
      received.map((h) => [h.get('x-goog-resource-state'), h.get('x-goog-message-number')]),
    ).toEqual([
      ['sync', '1'],
      ['exists', '2'],
    ]);
    expect(received[1]!.get('x-goog-channel-token')).toBe('secret-token');
    expect(received[1]!.get('x-goog-resource-id')).toBe(channel.resourceId);
    await expect(
      client.watchEvents('user@example.com', {
        id: 'psb-channel-1',
        address: 'https://server.example/x',
        token: 't',
        expiration: new Date(Date.now() + 1000),
      }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(
      client.watchEvents('missing@example.com', {
        id: 'psb-channel-2',
        address: 'https://server.example/x',
        token: 't',
        expiration: new Date(Date.now() + 1000),
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
    await client.stop(channel);
    expect(fake.push.live()).toEqual([]);
  });
});

describe('Pub/Sub push fake', () => {
  it('signs tokens with a key it publishes and wraps data in the push envelope', async () => {
    const pubsub = new PubSubPushFake({
      endpoint: 'https://server.example/v1/push/gmail',
      audience: 'https://server.example/v1/push/gmail',
      serviceAccount: 'push@project.iam.gserviceaccount.com',
    });
    const jwks = (await (await pubsub.fetch(pubsub.jwksUrl)).json()) as {
      keys: Array<{ kid: string }>;
    };
    expect(jwks.keys[0]!.kid).toBe(pubsub.kid);
    const request = pubsub.request({ emailAddress: 'a@example.com', historyId: 5 });
    const body = (await request.json()) as { message: { data: string } };
    expect(JSON.parse(Buffer.from(body.message.data, 'base64').toString())).toEqual({
      emailAddress: 'a@example.com',
      historyId: 5,
    });
    const claims = JSON.parse(
      Buffer.from(pubsub.token().split('.')[1]!, 'base64url').toString(),
    ) as Record<string, unknown>;
    expect(claims).toMatchObject({
      iss: 'https://accounts.google.com',
      aud: 'https://server.example/v1/push/gmail',
      email: 'push@project.iam.gserviceaccount.com',
      email_verified: true,
    });
  });
});
