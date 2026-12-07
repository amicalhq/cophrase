// SPDX-License-Identifier: AGPL-3.0-only

// In-process fakes of the provider push surfaces, for tests: subscription endpoints the provider
// fakes route to, and a way to emit notifications to the server's public endpoints. Nothing opens
// a port: notifications go through an injected `deliver` (a test hands them to the server under
// test). Each fake answers its management calls as the provider documents them:
//
// - `GraphSubscriptionsFake`: `POST /subscriptions` runs Graph's validation handshake against the
//   notification URL (and the lifecycle URL) before it answers, and refuses the subscription when
//   the endpoint does not echo the token; `PATCH` renews (validating the URLs again, as Graph
//   does), `DELETE` removes. Expired subscriptions
//   answer 404. `emit` sends a change notification to every live subscription on a resource,
//   `emitLifecycle` a lifecycle event.
// - `GoogleChannelsFake`: `POST calendars/:id/events/watch` opens a channel (a duplicate channel
//   id is 400) and sends its `sync` message; `POST channels/stop` closes one. `emit` notifies every
//   channel on a calendar with a growing message number.
// - `GmailWatchFake`: `POST users/me/watch` and `users/me/stop`; `notification` is the Pub/Sub
//   payload Gmail would publish (address and current history id).
// - `PubSubPushFake`: Pub/Sub's push delivery: an RSA key published as a JWKS (served by its
//   `fetch`), OIDC tokens signed with it for the configured audience and service account, and
//   push requests in Pub/Sub's envelope.
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';

/** Hands a notification to the server under test and returns its answer. */
export type Deliver = (request: Request) => Promise<Response>;

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

const graphError = (status: number, code: string, message: string) =>
  json(status, { error: { code, message } });

const googleError = (status: number, reason: string, message: string) =>
  json(status, { error: { code: status, message, errors: [{ reason, message }] } });

const random = (bytes = 12) => randomBytes(bytes).toString('base64url');

// ---- Graph ------------------------------------------------------------------------------------

export interface FakeGraphSubscription {
  id: string;
  resource: string;
  changeType: string;
  notificationUrl: string;
  lifecycleNotificationUrl: string | null;
  clientState: string | null;
  expiration: Date;
}

export interface GraphSubscriptionsFakeOptions {
  baseUrl: string;
  /** The bearer token management calls must carry; null accepts any. */
  accessToken: () => string | null;
  deliver?: Deliver;
  now?: () => number;
  /** Longest lifetime Graph grants for these resources. Default 4230 minutes (Outlook resources). */
  maxLifetimeMs?: number;
}

export class GraphSubscriptionsFake {
  readonly subscriptions = new Map<string, FakeGraphSubscription>();
  /** Validation handshakes and notifications delivered, with the endpoint's status. */
  readonly delivered: Array<{
    url: string;
    kind: 'validation' | 'change' | 'lifecycle';
    status: number;
  }> = [];
  deliver: Deliver | undefined;
  #options: GraphSubscriptionsFakeOptions;
  #createFailures: number[] = [];
  #renewFailures: { status: number; code: string; message: string }[] = [];

  constructor(options: GraphSubscriptionsFakeOptions) {
    this.#options = options;
    this.deliver = options.deliver;
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  /** The next `count` creates answer `status` (after no handshake). */
  failCreates(count: number, status = 503): void {
    for (let i = 0; i < count; i += 1) this.#createFailures.push(status);
  }

  /** The next `count` renewals answer `status` (with Graph's error `code` and `message`). */
  failRenewals(
    count: number,
    status = 503,
    error: { code: string; message: string } = {
      code: 'ServiceUnavailable',
      message: 'Injected failure.',
    },
  ): void {
    for (let i = 0; i < count; i += 1) this.#renewFailures.push({ status, ...error });
  }

  /** Graph dropped the subscription (as when it expires or the grant is revoked). */
  drop(id: string): void {
    this.subscriptions.delete(id);
  }

  /** Live subscriptions on `resource` (all when omitted). */
  live(resource?: string): FakeGraphSubscription[] {
    const now = this.#now();
    return [...this.subscriptions.values()].filter(
      (sub) =>
        sub.expiration.getTime() > now && (resource === undefined || sub.resource === resource),
    );
  }

  /** Whether a request is for the subscriptions endpoint (under the fake's base URL). */
  handles(url: string): boolean {
    const base = new URL(this.#options.baseUrl);
    const target = new URL(url);
    if (target.origin !== base.origin) return false;
    const path = target.pathname.slice(base.pathname.replace(/\/+$/, '').length);
    return path === '/subscriptions' || path.startsWith('/subscriptions/');
  }

  async handle(request: Request): Promise<Response> {
    const expected = this.#options.accessToken();
    if (expected !== null && request.headers.get('authorization') !== `Bearer ${expected}`) {
      return graphError(401, 'InvalidAuthenticationToken', 'Access token has expired.');
    }
    const base = new URL(this.#options.baseUrl).pathname.replace(/\/+$/, '');
    const segments = new URL(request.url).pathname.slice(base.length).split('/').filter(Boolean);
    const id = segments[1] ? decodeURIComponent(segments[1]) : undefined;
    const text =
      request.method === 'GET' || request.method === 'DELETE' ? '' : await request.text();
    let body: Record<string, unknown> = {};
    if (text) {
      try {
        body = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return graphError(400, 'BadRequest', 'Invalid JSON body.');
      }
    }
    const now = this.#now();
    const live = id ? this.subscriptions.get(id) : undefined;
    if (live && live.expiration.getTime() <= now) this.subscriptions.delete(live.id);
    const found = live && live.expiration.getTime() > now ? live : undefined;
    if (request.method === 'GET' && !id) {
      return json(200, { value: this.live().map((sub) => this.#view(sub)) });
    }
    if (request.method === 'POST' && !id) return this.#create(body, now);
    if (!found) return graphError(404, 'ResourceNotFound', 'The object was not found.');
    if (request.method === 'PATCH') {
      const failure = this.#renewFailures.shift();
      if (failure) return graphError(failure.status, failure.code, failure.message);
      const expiration = this.#expiration(body.expirationDateTime, now);
      if (typeof expiration === 'string') return graphError(400, 'InvalidRequest', expiration);
      // Graph validates the endpoint again on a renewal (seen in production, 2026-11-15).
      const refused = await this.#validateAll([
        found.notificationUrl,
        found.lifecycleNotificationUrl,
      ]);
      if (refused) return refused;
      found.expiration = expiration;
      return json(200, this.#view(found));
    }
    if (request.method === 'DELETE') {
      this.subscriptions.delete(found.id);
      return new Response(null, { status: 204 });
    }
    if (request.method === 'GET') return json(200, this.#view(found));
    return graphError(405, 'BadRequest', 'Unsupported method.');
  }

  #expiration(value: unknown, now: number): Date | string {
    const at = typeof value === 'string' ? Date.parse(value) : Number.NaN;
    if (Number.isNaN(at)) return 'expirationDateTime is required.';
    if (at <= now) return 'expirationDateTime must be in the future.';
    if (at - now > (this.#options.maxLifetimeMs ?? 4230 * 60_000)) {
      return 'Subscription expiration can only be 4230 minutes in the future.';
    }
    return new Date(at);
  }

  async #create(body: Record<string, unknown>, now: number): Promise<Response> {
    const failure = this.#createFailures.shift();
    if (failure) return graphError(failure, 'ServiceUnavailable', 'Injected failure.');
    const { resource, notificationUrl, changeType, clientState, lifecycleNotificationUrl } = body;
    if (typeof resource !== 'string' || typeof notificationUrl !== 'string') {
      return graphError(400, 'InvalidRequest', 'resource and notificationUrl are required.');
    }
    if (!notificationUrl.startsWith('https://')) {
      return graphError(400, 'InvalidRequest', 'notificationUrl must be https.');
    }
    if (typeof clientState === 'string' && clientState.length > 128) {
      return graphError(400, 'InvalidRequest', 'clientState is limited to 128 characters.');
    }
    const expiration = this.#expiration(body.expirationDateTime, now);
    if (typeof expiration === 'string') return graphError(400, 'InvalidRequest', expiration);
    // Graph validates each URL before it creates the subscription.
    const refused = await this.#validateAll([notificationUrl, lifecycleNotificationUrl]);
    if (refused) return refused;
    const subscription: FakeGraphSubscription = {
      id: crypto.randomUUID(),
      resource,
      changeType: typeof changeType === 'string' ? changeType : 'created,updated,deleted',
      notificationUrl,
      lifecycleNotificationUrl:
        typeof lifecycleNotificationUrl === 'string' ? lifecycleNotificationUrl : null,
      clientState: typeof clientState === 'string' ? clientState : null,
      expiration,
    };
    this.subscriptions.set(subscription.id, subscription);
    return json(201, this.#view(subscription));
  }

  /** Graph's handshake against each URL; the refusal Graph answers when one fails. */
  async #validateAll(urls: unknown[]): Promise<Response | null> {
    for (const url of urls) {
      if (typeof url !== 'string') continue;
      if (!(await this.#validate(url))) {
        return graphError(
          400,
          'ValidationError',
          'Subscription validation request failed. Notification endpoint must respond with 200 OK to validation request.',
        );
      }
    }
    return null;
  }

  async #validate(url: string): Promise<boolean> {
    if (!this.deliver) return false;
    const token = `Validation: Testing client application reachability for subscription Request-Id: ${crypto.randomUUID()}`;
    const target = new URL(url);
    target.searchParams.set('validationToken', token);
    const response = await this.deliver(
      new Request(target, { method: 'POST', headers: { 'content-type': 'text/plain' } }),
    );
    const text = await response.text();
    this.delivered.push({ url, kind: 'validation', status: response.status });
    return (
      response.status === 200 &&
      (response.headers.get('content-type') ?? '').startsWith('text/plain') &&
      text === token
    );
  }

  #view(sub: FakeGraphSubscription) {
    return {
      id: sub.id,
      resource: sub.resource,
      changeType: sub.changeType,
      notificationUrl: sub.notificationUrl,
      expirationDateTime: sub.expiration.toISOString(),
      // Graph never returns the client state.
      clientState: null,
    };
  }

  /** The notification body Graph would send for a change on `resource`, per live subscription. */
  notifications(
    resource: string,
    changeType: 'created' | 'updated' | 'deleted' = 'created',
    resourceId = random(),
  ): Array<{ url: string; body: { value: Array<Record<string, unknown>> } }> {
    return this.live(resource)
      .filter((sub) => sub.changeType.split(',').includes(changeType))
      .map((sub) => ({
        url: sub.notificationUrl,
        body: {
          value: [
            {
              subscriptionId: sub.id,
              subscriptionExpirationDateTime: sub.expiration.toISOString(),
              changeType,
              resource: `${sub.resource}/${resourceId}`,
              resourceData: {
                '@odata.type': '#Microsoft.Graph.Message',
                '@odata.id': `${sub.resource}/${resourceId}`,
                '@odata.etag': `W/"${random()}"`,
                id: resourceId,
              },
              clientState: sub.clientState,
              tenantId: '00000000-0000-0000-0000-000000000000',
            },
          ],
        },
      }));
  }

  /** Sends a change notification to every live subscription on `resource`; their statuses. */
  async emit(
    resource: string,
    changeType: 'created' | 'updated' | 'deleted' = 'created',
    resourceId?: string,
  ): Promise<number[]> {
    const statuses: number[] = [];
    for (const { url, body } of this.notifications(resource, changeType, resourceId)) {
      statuses.push(await this.#post(url, body, 'change'));
    }
    return statuses;
  }

  /** Sends a lifecycle event for one subscription (to its lifecycle URL, else its notification URL). */
  async emitLifecycle(
    id: string,
    lifecycleEvent: 'reauthorizationRequired' | 'subscriptionRemoved' | 'missed',
  ): Promise<number> {
    const sub = this.subscriptions.get(id);
    if (!sub) throw new Error(`no subscription ${id}`);
    if (lifecycleEvent === 'subscriptionRemoved') this.subscriptions.delete(id);
    return this.#post(
      sub.lifecycleNotificationUrl ?? sub.notificationUrl,
      {
        value: [
          {
            subscriptionId: sub.id,
            subscriptionExpirationDateTime: sub.expiration.toISOString(),
            lifecycleEvent,
            clientState: sub.clientState,
            tenantId: '00000000-0000-0000-0000-000000000000',
          },
        ],
      },
      'lifecycle',
    );
  }

  async #post(url: string, body: unknown, kind: 'change' | 'lifecycle'): Promise<number> {
    if (!this.deliver) throw new Error('GraphSubscriptionsFake: no deliver');
    const response = await this.deliver(
      new Request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );
    await response.body?.cancel();
    this.delivered.push({ url, kind, status: response.status });
    return response.status;
  }
}

// ---- Google Calendar --------------------------------------------------------------------------

export interface FakeGoogleChannel {
  id: string;
  calendarId: string;
  resourceId: string;
  address: string;
  token: string | null;
  expiration: Date;
  messageNumber: number;
}

export interface GoogleChannelsFakeOptions {
  accessToken: () => string | null;
  /** Whether a calendar exists (404 otherwise); every id when omitted. */
  hasCalendar?: (calendarId: string) => boolean;
  deliver?: Deliver;
  now?: () => number;
  /** Longest channel lifetime. Default 7 days. */
  maxLifetimeMs?: number;
}

export class GoogleChannelsFake {
  readonly channels = new Map<string, FakeGoogleChannel>();
  readonly delivered: Array<{ channelId: string; state: string; status: number }> = [];
  deliver: Deliver | undefined;
  #options: GoogleChannelsFakeOptions;
  #watchFailures: number[] = [];

  constructor(options: GoogleChannelsFakeOptions) {
    this.#options = options;
    this.deliver = options.deliver;
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  failWatches(count: number, status = 503): void {
    for (let i = 0; i < count; i += 1) this.#watchFailures.push(status);
  }

  /** Calendars Google won't watch (holidays and other read-only calendars): `watch` answers 400. */
  readonly unwatchable = new Set<string>();

  /** Live channels on a calendar (all when omitted). */
  live(calendarId?: string): FakeGoogleChannel[] {
    const now = this.#now();
    return [...this.channels.values()].filter(
      (channel) =>
        channel.expiration.getTime() > now &&
        (calendarId === undefined || channel.calendarId === calendarId),
    );
  }

  /** `segments` are the path below the API root (`calendars/:id/events/watch`, `channels/stop`). */
  handles(method: string, segments: readonly string[]): boolean {
    if (method !== 'POST') return false;
    if (segments.length === 2 && segments[0] === 'channels' && segments[1] === 'stop') return true;
    return (
      segments.length === 4 &&
      segments[0] === 'calendars' &&
      segments[2] === 'events' &&
      segments[3] === 'watch'
    );
  }

  async handle(segments: readonly string[], body: unknown, authorization: string | null) {
    const expected = this.#options.accessToken();
    if (expected !== null && authorization !== `Bearer ${expected}`) {
      return googleError(401, 'authError', 'Invalid Credentials');
    }
    const input = (body ?? {}) as Record<string, unknown>;
    if (segments[0] === 'channels') {
      const channel = typeof input.id === 'string' ? this.channels.get(input.id) : undefined;
      if (!channel || channel.resourceId !== input.resourceId) {
        return googleError(404, 'notFound', 'Channel not found for project');
      }
      this.channels.delete(channel.id);
      return new Response(null, { status: 204 });
    }
    const failure = this.#watchFailures.shift();
    if (failure) return googleError(failure, 'backendError', 'Injected failure');
    const calendarId = segments[1] ?? '';
    if (this.unwatchable.has(calendarId)) {
      return googleError(
        400,
        'pushNotSupportedForRequestedResource',
        'Push notifications are not supported by this resource.',
      );
    }
    if (this.#options.hasCalendar && !this.#options.hasCalendar(calendarId)) {
      return googleError(404, 'notFound', 'Not Found');
    }
    const { id, type, address, token, expiration } = input;
    if (typeof id !== 'string' || !/^[A-Za-z0-9\-_+/=]{1,64}$/.test(id)) {
      return googleError(400, 'invalid', 'Invalid channel id');
    }
    if (this.channels.has(id))
      return googleError(400, 'channelIdNotUnique', 'Channel id not unique');
    if (type !== 'web_hook' || typeof address !== 'string' || !address.startsWith('https://')) {
      return googleError(400, 'push.webhookUrlNotHttps', 'WebHook callback must be HTTPS');
    }
    if (token !== undefined && (typeof token !== 'string' || token.length > 256)) {
      return googleError(400, 'invalid', 'Invalid channel token');
    }
    const now = this.#now();
    const max = now + (this.#options.maxLifetimeMs ?? 7 * 86_400_000);
    const requested = typeof expiration === 'string' ? Number(expiration) : Number.NaN;
    const channel: FakeGoogleChannel = {
      id,
      calendarId,
      resourceId: random(),
      address,
      token: typeof token === 'string' ? token : null,
      expiration: new Date(Number.isFinite(requested) ? Math.min(requested, max) : max),
      messageNumber: 0,
    };
    this.channels.set(id, channel);
    // Google announces a new channel with a `sync` message.
    if (this.deliver) await this.#post(channel, 'sync');
    return json(200, {
      kind: 'api#channel',
      id,
      resourceId: channel.resourceId,
      resourceUri: `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`,
      expiration: String(channel.expiration.getTime()),
      ...(channel.token !== null ? { token: channel.token } : {}),
    });
  }

  /** The headers Google would send to a channel (the next message number). */
  headersFor(channel: FakeGoogleChannel, state: 'sync' | 'exists' | 'not_exists'): Headers {
    channel.messageNumber += 1;
    const headers = new Headers({
      'x-goog-channel-id': channel.id,
      'x-goog-channel-expiration': channel.expiration.toUTCString(),
      'x-goog-resource-id': channel.resourceId,
      'x-goog-resource-uri': `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(channel.calendarId)}/events`,
      'x-goog-resource-state': state,
      'x-goog-message-number': String(channel.messageNumber),
    });
    if (channel.token !== null) headers.set('x-goog-channel-token', channel.token);
    return headers;
  }

  /** Notifies every live channel on `calendarId` of a change; their statuses. */
  async emit(calendarId: string, state: 'exists' | 'not_exists' = 'exists'): Promise<number[]> {
    const statuses: number[] = [];
    for (const channel of this.live(calendarId)) statuses.push(await this.#post(channel, state));
    return statuses;
  }

  async #post(channel: FakeGoogleChannel, state: 'sync' | 'exists' | 'not_exists') {
    if (!this.deliver) throw new Error('GoogleChannelsFake: no deliver');
    const response = await this.deliver(
      new Request(channel.address, { method: 'POST', headers: this.headersFor(channel, state) }),
    );
    await response.body?.cancel();
    this.delivered.push({ channelId: channel.id, state, status: response.status });
    return response.status;
  }
}

// ---- Gmail ------------------------------------------------------------------------------------

export interface GmailWatchFakeOptions {
  address: () => string;
  historyId: () => number;
  now?: () => number;
}

export class GmailWatchFake {
  /** The fake's clock (watch expiry); replace it to move time. */
  now: () => number;
  /** The live watch, if any. */
  watch: { topicName: string; expiration: Date } | null = null;
  readonly calls: Array<'watch' | 'stop'> = [];
  #options: GmailWatchFakeOptions;
  #failures: number[] = [];

  constructor(options: GmailWatchFakeOptions) {
    this.#options = options;
    this.now = options.now ?? Date.now;
  }

  #now(): number {
    return this.now();
  }

  failWatches(count: number, status = 503): void {
    for (let i = 0; i < count; i += 1) this.#failures.push(status);
  }

  /** `segments` are the path below `users/me/`. */
  handles(method: string, segments: readonly string[]): boolean {
    return (
      method === 'POST' &&
      segments.length === 1 &&
      (segments[0] === 'watch' || segments[0] === 'stop')
    );
  }

  handle(segments: readonly string[], body: unknown): Response {
    if (segments[0] === 'stop') {
      this.calls.push('stop');
      this.watch = null;
      return new Response(null, { status: 204 });
    }
    this.calls.push('watch');
    const failure = this.#failures.shift();
    if (failure) return googleError(failure, 'backendError', 'Injected failure');
    const topicName = (body as { topicName?: unknown } | undefined)?.topicName;
    if (typeof topicName !== 'string' || !/^projects\/[^/]+\/topics\/[^/]+$/.test(topicName)) {
      return googleError(400, 'invalidArgument', 'Invalid topicName');
    }
    this.watch = { topicName, expiration: new Date(this.#now() + 7 * 86_400_000) };
    return json(200, {
      historyId: String(this.#options.historyId()),
      expiration: String(this.watch.expiration.getTime()),
    });
  }

  /** What Gmail publishes to the topic now, or null without a live watch. */
  notification(): { emailAddress: string; historyId: number } | null {
    if (!this.watch || this.watch.expiration.getTime() <= this.#now()) return null;
    return { emailAddress: this.#options.address(), historyId: this.#options.historyId() };
  }
}

// ---- Pub/Sub push -----------------------------------------------------------------------------

export const FAKE_PUBSUB_JWKS_URL = 'https://pubsub-keys.fake.test/oauth2/v3/certs';

export interface PubSubPushFakeOptions {
  /** The push endpoint (the server's `/v1/push/gmail`). */
  endpoint: string;
  /** The audience configured on the push subscription. */
  audience: string;
  /** The service account the push subscription authenticates as. */
  serviceAccount: string;
  subscription?: string;
  deliver?: Deliver;
  now?: () => number;
}

export interface PubSubTokenOverrides {
  claims?: Record<string, unknown>;
  /** Sign with a key that is not published (a forged token). */
  forged?: boolean;
  /** Replace the header (alg, kid). */
  header?: Record<string, unknown>;
}

function base64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

export class PubSubPushFake {
  readonly jwksUrl = FAKE_PUBSUB_JWKS_URL;
  readonly kid = random(8);
  deliver: Deliver | undefined;
  /** JWKS fetches served. */
  jwksFetches = 0;
  #options: PubSubPushFakeOptions;
  #key: { privateKey: KeyObject; publicKey: KeyObject };
  #forger: { privateKey: KeyObject; publicKey: KeyObject } | null = null;
  #nextMessage = 1_000_000;

  constructor(options: PubSubPushFakeOptions) {
    this.#options = options;
    this.deliver = options.deliver;
    this.#key = generateKeyPairSync('rsa', { modulusLength: 2048 });
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  /** Serves the JWKS at `jwksUrl` (pass as the verifier's fetch). */
  readonly fetch: typeof globalThis.fetch = (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url !== this.jwksUrl) return Promise.resolve(new Response('not found', { status: 404 }));
    this.jwksFetches += 1;
    const jwk = this.#key.publicKey.export({ format: 'jwk' });
    return Promise.resolve(
      json(
        200,
        { keys: [{ ...jwk, kid: this.kid, alg: 'RS256', use: 'sig' }] },
        {
          'cache-control': 'public, max-age=3600',
        },
      ),
    );
  };

  /** A push subscription OIDC token, valid unless overridden. */
  token(overrides: PubSubTokenOverrides = {}): string {
    const now = Math.floor(this.#now() / 1000);
    const header = { alg: 'RS256', kid: this.kid, typ: 'JWT', ...overrides.header };
    const claims = {
      iss: 'https://accounts.google.com',
      aud: this.#options.audience,
      azp: '100000000000000000000',
      sub: '100000000000000000000',
      email: this.#options.serviceAccount,
      email_verified: true,
      iat: now,
      exp: now + 3600,
      ...overrides.claims,
    };
    const input = `${base64url(header)}.${base64url(claims)}`;
    let key = this.#key.privateKey;
    if (overrides.forged) {
      this.#forger ??= generateKeyPairSync('rsa', { modulusLength: 2048 });
      key = this.#forger.privateKey;
    }
    return `${input}.${sign('RSA-SHA256', Buffer.from(input), key).toString('base64url')}`;
  }

  /** A push request in Pub/Sub's envelope carrying `data` (JSON, base64 as Pub/Sub sends it). */
  request(
    data: unknown,
    options: { token?: string | null; messageId?: string } & PubSubTokenOverrides = {},
  ): Request {
    const token = options.token === undefined ? this.token(options) : options.token;
    const messageId = options.messageId ?? String((this.#nextMessage += 1));
    return new Request(this.#options.endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        message: {
          data: Buffer.from(JSON.stringify(data)).toString('base64'),
          messageId,
          message_id: messageId,
          publishTime: new Date(this.#now()).toISOString(),
          attributes: {},
        },
        subscription:
          this.#options.subscription ?? 'projects/push-project/subscriptions/gmail-push',
      }),
    });
  }

  /** Delivers `data` to the endpoint; the endpoint's status. */
  async push(
    data: unknown,
    options: Parameters<PubSubPushFake['request']>[1] = {},
  ): Promise<number> {
    if (!this.deliver) throw new Error('PubSubPushFake: no deliver');
    const response = await this.deliver(this.request(data, options));
    await response.body?.cancel();
    return response.status;
  }
}
