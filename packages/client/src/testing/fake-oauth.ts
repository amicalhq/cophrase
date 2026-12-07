// SPDX-License-Identifier: AGPL-3.0-only

import {
  CreateOAuthClientPayload,
  DeleteOAuthClientPayload,
  MAIL_COMMANDS,
  OAuthCompleteRequest,
  OAuthStartRequest,
  type CommandResponse,
  type Deployment,
  type Mailbox,
  type MailLinkingCapability,
  type OAuthClientsResponse,
  type OAuthClientSummary,
  type OAuthProvider,
  type TransportResponse,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';

export interface FakeOAuthOptions {
  /** The server holds its own Google client. Default true; false leaves only saved clients. */
  builtInGoogle?: boolean;
  /** The server holds its own Microsoft client. Default true; false leaves Microsoft sign-in out. */
  builtInMicrosoft?: boolean;
  /** What `GET /v1/mail/oauth/clients` reports as the scopes a link requests. Default none. */
  scopes?: { gmail?: readonly string[]; microsoft?: readonly string[] };
}

/** What the OAuth fake needs from the mail fake. */
export interface OAuthHost {
  mailboxes(): readonly Mailbox[];
  /** Adds a linked mailbox and announces it; returns its id. */
  link(provider: OAuthProvider, address: string): Id<'mbx'>;
  setStatus(mailboxId: Id<'mbx'>, status: Mailbox['status']): void;
  /** The latest change-log seq, for command responses. */
  seq(): string;
}

type Respond = (status: number, body: unknown) => TransportResponse;

interface Flow {
  provider: OAuthProvider;
  oauthClientId: Id<'oac'> | null;
  loginHint: string | undefined;
}

const DOMAINS: Record<OAuthProvider, string> = {
  gmail: 'gmail.example',
  microsoft: 'outlook.example',
};

/**
 * OAuth linking on the fake server: a person's saved OAuth clients (`mail.oauth_client.*`,
 * `GET /v1/mail/oauth/clients`), starting a sign-in with one, and completing it, which links a
 * mailbox at once (there is no provider to consent at). Deleting a client marks the mailboxes
 * linked with it `reconnect_required` right away; the real server does at their next refresh.
 */
export class FakeOAuth {
  readonly #host: OAuthHost;
  readonly #options: FakeOAuthOptions;
  readonly #clients = new Map<Id<'oac'>, Omit<OAuthClientSummary, 'mailboxIds'>>();
  readonly #flows = new Map<Id<'oaf'>, Flow>();
  /** The saved client each mailbox was linked with (none: the built-in one). */
  readonly #linkedWith = new Map<Id<'mbx'>, Id<'oac'>>();
  #created = 0;
  /** The address the next completed sign-in without a login hint links. Default: generated. */
  nextAddress: string | undefined;

  constructor(host: OAuthHost, options: FakeOAuthOptions = {}) {
    this.#host = host;
    this.#options = options;
  }

  /** The saved clients, newest first, as the list route returns them. */
  get clients(): OAuthClientSummary[] {
    const live = new Set(this.#host.mailboxes().map((mailbox) => mailbox.id));
    return [...this.#clients.values()].reverse().map((client) => ({
      ...client,
      mailboxIds: [...this.#linkedWith]
        .filter(([mailboxId, clientId]) => clientId === client.id && live.has(mailboxId))
        .map(([mailboxId]) => mailboxId),
    }));
  }

  capability(deployment: Deployment): MailLinkingCapability {
    return {
      version: 1,
      builtIn: { gmail: this.#builtIn('gmail'), microsoft: this.#builtIn('microsoft') },
      ownClients: deployment === 'embedded',
    };
  }

  command(command: { id: Id<'cmd'>; type: string; payload: unknown }): CommandResponse | undefined {
    const reject = (
      code: 'bad_request' | 'not_found' | 'conflict',
      message: string,
    ): CommandResponse => ({ id: command.id, status: 'rejected', error: { code, message } });
    const applied = (id: Id<'oac'>): CommandResponse => ({
      id: command.id,
      status: 'applied',
      seq: this.#host.seq(),
      result: { id },
    });
    if (command.type === MAIL_COMMANDS.createOAuthClient) {
      const p = CreateOAuthClientPayload.safeParse(command.payload);
      if (!p.success) return reject('bad_request', 'Invalid payload');
      if (p.data.kind === 'web' && !p.data.clientSecret)
        return reject('bad_request', 'A web-application client needs its client secret');
      const taken = [...this.#clients.values()].some(
        (client) => client.provider === p.data.provider && client.clientId === p.data.clientId,
      );
      if (taken || this.#clients.has(p.data.id))
        return reject('conflict', 'This OAuth client is already saved');
      // The secret is dropped here: nothing reads it back.
      this.#clients.set(p.data.id, {
        id: p.data.id,
        provider: p.data.provider,
        kind: p.data.kind,
        clientId: p.data.clientId,
        createdAt: new Date(Date.UTC(2026, 0, 1) + this.#created++ * 60_000).toISOString(),
      });
      return applied(p.data.id);
    }
    if (command.type === MAIL_COMMANDS.deleteOAuthClient) {
      const p = DeleteOAuthClientPayload.safeParse(command.payload);
      if (!p.success) return reject('bad_request', 'Invalid payload');
      if (!this.#clients.delete(p.data.id)) return reject('not_found', 'OAuth client not found');
      const live = new Set(this.#host.mailboxes().map((mailbox) => mailbox.id));
      for (const [mailboxId, clientId] of this.#linkedWith) {
        if (clientId !== p.data.id) continue;
        this.#linkedWith.delete(mailboxId);
        if (live.has(mailboxId)) this.#host.setStatus(mailboxId, 'reconnect_required');
      }
      return applied(p.data.id);
    }
    return undefined;
  }

  handle(
    method: string,
    path: string,
    body: unknown,
    respond: Respond,
  ): TransportResponse | undefined {
    if (method === 'GET' && path === '/v1/mail/oauth/clients') {
      const response: OAuthClientsResponse = {
        clients: this.clients,
        scopes: {
          gmail: [...(this.#options.scopes?.gmail ?? [])],
          microsoft: [...(this.#options.scopes?.microsoft ?? [])],
        },
      };
      return respond(200, response);
    }
    const start = /^\/v1\/mail\/oauth\/(gmail|microsoft)\/start$/.exec(path);
    if (method === 'POST' && start) return this.#start(start[1] as OAuthProvider, body, respond);
    if (method === 'POST' && path === '/v1/mail/oauth/complete')
      return this.#complete(body, respond);
    return undefined;
  }

  #builtIn(provider: OAuthProvider): boolean {
    const configured =
      provider === 'gmail' ? this.#options.builtInGoogle : this.#options.builtInMicrosoft;
    return configured ?? true;
  }

  #start(provider: OAuthProvider, body: unknown, respond: Respond): TransportResponse {
    const p = OAuthStartRequest.safeParse(body ?? {});
    if (!p.success)
      return respond(400, { code: 'bad_request', message: 'Invalid OAuth start request' });
    const own = p.data.oauthClientId ? this.#clients.get(p.data.oauthClientId) : undefined;
    if (p.data.oauthClientId ? own?.provider !== provider : !this.#builtIn(provider)) {
      return respond(422, {
        code: 'capability_unavailable',
        message: 'This sign-in method is not configured',
        details: { reason: 'client_unavailable' },
      });
    }
    const client = p.data.client === 'desktop' ? 'desktop' : 'web';
    const flowId = newId('oaf');
    this.#flows.set(flowId, {
      provider,
      oauthClientId: own?.id ?? null,
      loginHint: p.data.loginHint,
    });
    return respond(200, {
      flowId,
      authorizeUrl: `https://accounts.example.test/authorize?provider=${provider}&client=${client}&flow=${flowId}`,
      redirectUri:
        client === 'desktop'
          ? 'http://127.0.0.1:53682/callback'
          : `http://localhost:8080/connect/callback/${provider === 'gmail' ? 'google' : 'microsoft'}`,
    });
  }

  /** The desktop hand-back: links the flow's account, or re-links it when it is linked already. */
  #complete(body: unknown, respond: Respond): TransportResponse {
    const p = OAuthCompleteRequest.safeParse(body ?? {});
    const flow = p.success ? this.#flows.get(p.data.flowId) : undefined;
    if (!p.success || !flow) {
      return respond(400, {
        code: 'bad_request',
        message: 'The sign-in is invalid or expired',
        details: { reason: 'invalid_flow' },
      });
    }
    this.#flows.delete(p.data.flowId);
    if (p.data.error) {
      return respond(400, {
        code: 'bad_request',
        message: 'Access was not granted',
        details: { reason: 'access_denied' },
      });
    }
    const address = flow.loginHint ?? this.nextAddress ?? this.#freshAddress(flow.provider);
    this.nextAddress = undefined;
    const existing = this.#host
      .mailboxes()
      .find(
        (mailbox) =>
          mailbox.provider === flow.provider &&
          mailbox.address.toLowerCase() === address.toLowerCase(),
      );
    const mailboxId = existing?.id ?? this.#host.link(flow.provider, address);
    if (existing) this.#host.setStatus(existing.id, 'ready');
    if (flow.oauthClientId) this.#linkedWith.set(mailboxId, flow.oauthClientId);
    else this.#linkedWith.delete(mailboxId);
    return respond(200, { mailboxId });
  }

  #freshAddress(provider: OAuthProvider): string {
    const taken = new Set(this.#host.mailboxes().map((mailbox) => mailbox.address));
    for (let n = 1; ; n++) {
      const address = `ada${n === 1 ? '' : `.${n}`}@${DOMAINS[provider]}`;
      if (!taken.has(address)) return address;
    }
  }
}
