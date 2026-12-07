// SPDX-License-Identifier: AGPL-3.0-only

// OAuth linking for Gmail and Outlook: start (PKCE S256, single-use state bound to the user,
// short expiry, stored as an `oauth_flows` row) and complete (consume the flow, exchange the
// code, read the account's address, store the grant through the broker, create or re-link the
// mailbox and queue its first sync).
//
// Desktop flows redirect to the main process's loopback listener (`http://127.0.0.1:<port>/callback`),
// which hands the query back through `POST /v1/mail/oauth/complete`; web flows redirect to the
// server's `/connect/callback/:provider`. Each route completes only its own kind of flow.
//
// An app client that reaches this server over the network with its client session (the
// `connected_desktop` client value) runs a web flow in the system browser: the flow records its
// organization, and the callback takes the organization from the flow (not from the browser's
// active workspace), requires the browser's caller to be the user who started it, and shows a
// page saying to return to the app instead of redirecting to `appReturnUrl`.
// A client whose identity names a return kind of its own (`RequestContext.client.flowReturn`)
// starts the same kind of flow; its callback ends by redirecting to the host's URL for that kind.
import { organizationScope } from '@cophrase/db';
import { MAIL_LINK_FLAGS, type MailboxCapabilities, type OAuthProvider } from '@cophrase/contracts';
import type { Database, Transaction } from '@cophrase/db';
import { scheduleMailboxSync } from '../sync/schedule.ts';
import type { Id } from '@cophrase/ids';
import { calendarCapability, ProviderError, type MailAdapter } from '@cophrase/mail-providers';
import { createGmailAdapter } from '@cophrase/mail-providers/gmail';
import { createGraphAdapter } from '@cophrase/mail-providers/graph';
import {
  memberContext,
  ServerError,
  workspaceSuspendedError,
  type RequestContext,
} from '@cophrase/server';
import { and, eq, lt, ne, sql } from 'drizzle-orm';
import {
  deleteSecret,
  insertSecret,
  newSecretRef,
  seal,
  SECRET_KIND,
  type OAuthGrantSecret,
} from '../broker/secrets.ts';
import { SELF_BROKER } from '../broker/self-broker.ts';
import {
  builtInKey,
  CALENDAR_OAUTH_SCOPES,
  grantsMailAccess,
  OAUTH_SCOPES,
  type ResolvedClient,
} from '../oauth/clients.ts';
import { codeChallengeS256, createCodeVerifier, createState, hashState } from '../oauth/pkce.ts';
import { exchangeCode } from '../oauth/token.ts';
import { oauthFlows, type OAuthClientKind, type OAuthFlowReturn } from '../oauth-schema.ts';
import {
  assertMayLinkMailbox,
  lockMemberLinks,
  mailboxLimitError,
  mailboxLimitReached,
  syncTargetFor,
} from '../limits.ts';
import { createMailbox, saveSyncState, setMailboxStatus } from '../repository.ts';
import { mailboxes } from '../schema.ts';
import type { LinkingOptions } from './options.ts';
import { normalizeServices, servicesAfterGrant } from './services.ts';
import { assertAccountLinkable } from './uniqueness.ts';

export const DEFAULT_FLOW_TTL_MS = 10 * 60_000;
/** Pending flows one user may hold; older ones are dropped. */
const MAX_PENDING_FLOWS = 10;

/** The only loopback redirect a desktop flow accepts (RFC 8252 section 7.3, IPv4 literal). */
const LOOPBACK_REDIRECT = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{3,4})\/callback$/;

/**
 * Path segment per provider in the server callback registered with web OAuth clients. Google
 * clients register `/connect/callback/google` (the identity provider's name, as documented).
 */
const CALLBACK_SEGMENTS = { gmail: 'google', microsoft: 'microsoft' } as const satisfies Record<
  OAuthProvider,
  string
>;

/** The server callback path registered with web-application clients (`kind: 'web'`). */
export function callbackPath(provider: OAuthProvider): string {
  return `/connect/callback/${CALLBACK_SEGMENTS[provider]}`;
}

/** The provider a callback path segment names, or null. */
export function providerOfCallbackSegment(segment: unknown): OAuthProvider | null {
  const match = Object.entries(CALLBACK_SEGMENTS).find(([, value]) => value === segment);
  return match ? (match[0] as OAuthProvider) : null;
}

export function isLoopbackRedirect(uri: string): boolean {
  const match = LOOPBACK_REDIRECT.exec(uri);
  if (!match) return false;
  const port = Number(match[1]);
  return port >= 1024 && port <= 65535;
}

/** Who runs a flow: the two OAuth client kinds, plus an app client over the network. */
export type FlowClient = OAuthClientKind | 'connected_desktop';

/** The OAuth client kind a flow uses (an app client over the network uses the web one). */
function clientKindOf(client: FlowClient): OAuthClientKind {
  return client === 'connected_desktop' ? 'web' : client;
}

export interface StartInput {
  client: FlowClient;
  oauthClientId?: Id<'oac'> | undefined;
  loginHint?: string | undefined;
  redirectUri?: string | undefined;
}

export interface StartResult {
  flowId: Id<'oaf'>;
  authorizeUrl: string;
  redirectUri: string;
}

/** Why a completion was refused; safe to show and to put in a redirect. */
export type LinkErrorCode =
  | 'invalid_flow'
  | 'access_denied'
  | 'scope_missing'
  | 'account_mismatch'
  | 'exchange_failed'
  | 'provider_unavailable'
  | 'client_unavailable'
  | 'user_mismatch'
  /** The member already has as many mailboxes as the workspace allows. */
  | 'limit_reached'
  /** Linking this provider is switched off here (its feature flag, `MAIL_LINK_FLAGS`). */
  | 'provider_disabled';

export class LinkError extends ServerError {
  readonly linkCode: LinkErrorCode;

  constructor(linkCode: LinkErrorCode, message: string) {
    super(
      linkCode === 'provider_unavailable' || linkCode === 'exchange_failed'
        ? 'provider_error'
        : linkCode === 'client_unavailable' ||
            linkCode === 'limit_reached' ||
            linkCode === 'provider_disabled'
          ? 'capability_unavailable'
          : 'bad_request',
      message,
      { reason: linkCode },
    );
    this.linkCode = linkCode;
  }
}

const invalidFlow = () => new LinkError('invalid_flow', 'The sign-in is invalid or expired');

/** The browser's caller on this server is someone other than the flow's user. */
const userMismatch = () =>
  new LinkError(
    'user_mismatch',
    'This browser is identified as a different user than the app that started this',
  );

/** Never names either address: the error reaches redirects and logs. */
const accountMismatch = () =>
  new LinkError(
    'account_mismatch',
    'You signed in with a different account than the one you are connecting',
  );

function sameAddress(a: string, b: string | null): boolean {
  return b !== null && a.trim().toLowerCase() === b.trim().toLowerCase();
}

export class OAuthLinking {
  readonly #options: LinkingOptions;

  constructor(options: LinkingOptions) {
    this.#options = options;
  }

  get #broker() {
    return this.#options.broker;
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  /** Whether linking `provider` is switched on in the workspace (its `MAIL_LINK_FLAGS` flag). */
  async #providerEnabled(organizationId: Id<'org'>, provider: OAuthProvider): Promise<boolean> {
    const features = this.#options.features;
    return !features || (await features.enabled(MAIL_LINK_FLAGS[provider], organizationId));
  }

  /**
   * Refuses a new link of a provider whose flag is off: before the provider's consent screen, and
   * again when a flow comes back (one started before the switch), so nothing new is linked. A
   * flow bound to a mailbox already linked (a reconnect, "Connect calendar") goes on, so those
   * accounts keep working.
   */
  async #assertProviderEnabled(organizationId: Id<'org'>, provider: OAuthProvider): Promise<void> {
    if (await this.#providerEnabled(organizationId, provider)) return;
    throw new LinkError('provider_disabled', 'Linking this kind of account is turned off here');
  }

  #webRedirect(provider: OAuthProvider): string {
    return new URL(callbackPath(provider), this.#options.publicUrl).toString();
  }

  async #client(
    db: Database,
    ctx: Pick<RequestContext, 'organizationId' | 'userId'>,
    provider: OAuthProvider,
    kind: OAuthClientKind,
    oauthClientId: string,
  ): Promise<ResolvedClient> {
    const client = await this.#broker.clients.resolve(db, {
      organizationId: ctx.organizationId,
      ownerUserId: ctx.userId,
      provider,
      oauthClientId,
      kind,
    });
    if (!client) {
      throw new LinkError('client_unavailable', 'This sign-in method is not configured');
    }
    return client;
  }

  async start(
    db: Database,
    ctx: RequestContext,
    provider: OAuthProvider,
    input: StartInput,
  ): Promise<StartResult> {
    // Desktop flows belong to the embedded server (the main process owns the loopback); web
    // flows to a server reachable at its public URL.
    const redirectUri = this.#redirectFor(ctx, provider, input);
    // At the workspace's mailbox count, a new account is refused before the provider's consent. A
    // sign-in naming an account (a reconnect) goes on: completion refuses it if it is new.
    if (input.loginHint === undefined) {
      await assertMayLinkMailbox(this.#options.workspacePolicy, db, ctx.organizationId);
      const max = await mailboxLimitReached(this.#options.limits, db, ctx);
      if (max !== null) throw mailboxLimitError(max);
    }
    // Linking switched off: only a reconnect of the caller's own linked account of this
    // provider starts, bound to that mailbox (completion accepts only its account).
    let mailbox: { id: Id<'mbx'>; address: string } | undefined;
    if (!(await this.#providerEnabled(ctx.organizationId, provider))) {
      const hint = input.loginHint?.trim().toLowerCase();
      const [linked] = hint
        ? await db
            .select({ id: mailboxes.id, address: mailboxes.address })
            .from(mailboxes)
            .where(
              organizationScope(ctx.organizationId).where(
                mailboxes,
                eq(mailboxes.ownerType, 'user'),
                eq(mailboxes.ownerUserId, ctx.userId),
                eq(mailboxes.provider, provider),
                eq(sql`lower(${mailboxes.address})`, hint),
                ne(mailboxes.status, 'removing'),
              ),
            )
            .limit(1)
        : [];
      if (!linked) await this.#assertProviderEnabled(ctx.organizationId, provider);
      mailbox = linked;
    }
    const clientKey = input.oauthClientId ?? builtInKey(provider, clientKindOf(input.client));
    return this.#begin(db, ctx, provider, input, {
      clientKey,
      redirectUri,
      scopes: OAUTH_SCOPES[provider],
      loginHint: input.loginHint,
      ...(mailbox ? { mailbox } : {}),
    });
  }

  /**
   * "Connect calendar" for a linked Gmail or Outlook account whose grant lacks calendar: a
   * re-consent with the mailbox's own OAuth client and address. Google asks for the calendar
   * scope alone (incremental, `include_granted_scopes=true` keeps mail in the new grant);
   * Microsoft asks for the whole set (see `CALENDAR_CONSENT_SCOPES`). Completion goes through
   * the ordinary re-link, which refuses a grant without mail access or with less of it.
   */
  async startCalendar(
    db: Database,
    ctx: RequestContext,
    mailboxId: Id<'mbx'>,
    input: Omit<StartInput, 'oauthClientId' | 'loginHint'>,
  ): Promise<StartResult> {
    const [mailbox] = await db
      .select()
      .from(mailboxes)
      .where(
        organizationScope(ctx.organizationId).where(
          mailboxes,
          eq(mailboxes.id, mailboxId),
          eq(mailboxes.ownerType, 'user'),
          eq(mailboxes.ownerUserId, ctx.userId),
          ne(mailboxes.status, 'removing'),
        ),
      );
    if (!mailbox) throw new ServerError('not_found', 'Mailbox not found', { mailboxId });
    if (mailbox.provider === 'imap' || mailbox.authMethod !== 'oauth') {
      throw new ServerError('bad_request', 'Calendar needs a Google or Microsoft account', {
        reason: 'calendar_unsupported',
      });
    }
    const provider = mailbox.provider;
    if (mailbox.capabilities.calendar?.write === true) {
      throw new ServerError('bad_request', 'Calendar access is already granted', {
        reason: 'calendar_granted',
      });
    }
    const redirectUri = this.#redirectFor(ctx, provider, input);
    // A dead or failing grant cannot carry mail into an incremental one: ask for everything,
    // so "Connect calendar" also reconnects the account.
    const broken = mailbox.status === 'reconnect_required' || mailbox.status === 'error';
    return this.#begin(db, ctx, provider, input, {
      clientKey: mailbox.oauthClientId ?? builtInKey(provider, clientKindOf(input.client)),
      redirectUri,
      scopes: broken ? OAUTH_SCOPES[provider] : CALENDAR_OAUTH_SCOPES[provider],
      loginHint: mailbox.address,
      mailbox: { id: mailbox.id, address: mailbox.address },
    });
  }

  /** Checks the deployment and redirect for a flow of `input.client`; returns the redirect. */
  #redirectFor(
    ctx: RequestContext,
    provider: OAuthProvider,
    input: Pick<StartInput, 'client' | 'redirectUri'>,
  ): string {
    if (input.client === 'desktop' && ctx.deployment !== 'embedded') {
      throw new ServerError('bad_request', 'Desktop sign-in runs in the desktop app only');
    }
    if (input.client !== 'desktop' && ctx.deployment !== 'remote') {
      throw new ServerError('bad_request', 'Web sign-in needs a server callback');
    }
    // Only an app client over the network (its client session) starts a flow whose callback
    // names the app.
    if (input.client === 'connected_desktop' && ctx.authMethod !== 'bearer') {
      throw new ServerError(
        'forbidden',
        'Only an app client with its client session starts this sign-in',
      );
    }
    if (input.client === 'desktop') {
      if (!input.redirectUri || !isLoopbackRedirect(input.redirectUri)) {
        throw new ServerError('bad_request', 'Desktop sign-in needs a loopback redirect URI');
      }
      return input.redirectUri;
    }
    const redirectUri = this.#webRedirect(provider);
    if (input.redirectUri !== undefined && input.redirectUri !== redirectUri) {
      throw new ServerError('bad_request', 'Redirect URI does not match the server callback');
    }
    return redirectUri;
  }

  async #begin(
    db: Database,
    ctx: RequestContext,
    provider: OAuthProvider,
    input: Pick<StartInput, 'client'>,
    flow: {
      clientKey: string;
      redirectUri: string;
      scopes: readonly string[];
      loginHint: string | undefined;
      /** Binds the flow to this mailbox's account (see `complete`). */
      mailbox?: { id: Id<'mbx'>; address: string };
    },
  ): Promise<StartResult> {
    if (!flow.mailbox) await this.#assertProviderEnabled(ctx.organizationId, provider);
    const { redirectUri } = flow;
    const clientKind = clientKindOf(input.client);
    const returnTo: OAuthFlowReturn =
      input.client !== 'connected_desktop' ? 'app' : (ctx.client?.flowReturn ?? 'desktop');
    const client = await this.#client(db, ctx, provider, clientKind, flow.clientKey);

    const verifier = createCodeVerifier();
    const state = createState();
    const now = this.#now();
    const expiresAt = new Date(now + (this.#options.flowTtlMs ?? DEFAULT_FLOW_TTL_MS));
    const flowId = await db.transaction(async (tx) => {
      await tx
        .delete(oauthFlows)
        .where(organizationScope(ctx).where(oauthFlows, lt(oauthFlows.expiresAt, new Date(now))));
      const pending = await tx
        .select({ id: oauthFlows.id })
        .from(oauthFlows)
        .where(
          organizationScope(ctx.organizationId).where(
            oauthFlows,
            eq(oauthFlows.userId, ctx.userId),
          ),
        )
        .orderBy(sql`${oauthFlows.createdAt} desc`, sql`${oauthFlows.id} desc`);
      for (const old of pending.slice(MAX_PENDING_FLOWS - 1)) {
        await tx
          .delete(oauthFlows)
          .where(organizationScope(ctx).where(oauthFlows, eq(oauthFlows.id, old.id)));
      }
      const [row] = await tx
        .insert(oauthFlows)
        .values(
          organizationScope(ctx.organizationId).values({
            userId: ctx.userId,
            provider,
            oauthClientId: client.key,
            clientKind,
            returnTo,
            stateHash: hashState(state),
            codeVerifier: verifier,
            redirectUri,
            mailboxId: flow.mailbox?.id ?? null,
            expectedAddress: flow.mailbox?.address ?? null,
            expiresAt,
          }),
        )
        .returning({ id: oauthFlows.id });
      return row!.id;
    });

    const url = new URL(client.endpoints.authorizeUrl);
    const params = url.searchParams;
    params.set('client_id', client.clientId);
    params.set('redirect_uri', redirectUri);
    params.set('response_type', 'code');
    params.set('scope', flow.scopes.join(' '));
    params.set('state', state);
    params.set('code_challenge', codeChallengeS256(verifier));
    params.set('code_challenge_method', 'S256');
    if (provider === 'gmail') {
      // A refresh token is issued only with offline access, and again only with consent.
      params.set('access_type', 'offline');
      params.set('prompt', 'consent');
      // The new grant keeps what this client was granted before, so a re-consent (or
      // "Connect calendar") never narrows the mail grant.
      params.set('include_granted_scopes', 'true');
    } else {
      params.set('response_mode', 'query');
      if (flow.mailbox) {
        // A bound re-consent goes straight to the hinted account instead of the picker.
        const domainHint = microsoftDomainHint(flow.mailbox.address);
        if (domainHint) params.set('domain_hint', domainHint);
      } else {
        params.set('prompt', 'select_account');
      }
    }
    if (flow.loginHint) params.set('login_hint', flow.loginHint);
    return { flowId, authorizeUrl: url.toString(), redirectUri };
  }

  /**
   * Consumes the flow named by `state` (and `flowId` for desktop), which must belong to the
   * caller, be of `kind`, for `provider` when given, and not have expired. Single use: the row
   * is deleted whether or not the rest succeeds.
   */
  async #consume(
    db: Database,
    ctx: Pick<RequestContext, 'organizationId' | 'userId'>,
    match: { state: string; kind: OAuthClientKind; flowId?: Id<'oaf'>; provider?: OAuthProvider },
  ) {
    if (match.state.length < 16 || match.state.length > 256) throw invalidFlow();
    const [flow] = await db
      .delete(oauthFlows)
      .where(
        organizationScope(ctx.organizationId).where(
          oauthFlows,
          eq(oauthFlows.stateHash, hashState(match.state)),
          eq(oauthFlows.userId, ctx.userId),
          eq(oauthFlows.clientKind, match.kind),
          eq(oauthFlows.returnTo, 'app'),
          match.flowId ? eq(oauthFlows.id, match.flowId) : undefined,
          match.provider ? eq(oauthFlows.provider, match.provider) : undefined,
        ),
      )
      .returning();
    if (!flow || flow.expiresAt.getTime() <= this.#now()) throw invalidFlow();
    return flow;
  }

  async complete(
    db: Database,
    ctx: RequestContext,
    input: {
      kind: OAuthClientKind;
      state: string;
      code?: string | undefined;
      error?: string | undefined;
      flowId?: Id<'oaf'>;
      provider?: OAuthProvider;
    },
  ): Promise<{ mailboxId: Id<'mbx'> }> {
    if (input.kind === 'web') {
      // A browser returning from the provider names no workspace: the flow names it (the one
      // the link was started in), and the person must still belong to it.
      const flow = await this.#consumeWeb(db, ctx, input.state, input.provider);
      return this.#finish(db, await this.#flowContext(db, ctx, flow), flow, input);
    }
    const flow = await this.#consume(db, ctx, {
      state: input.state,
      kind: input.kind,
      ...(input.flowId ? { flowId: input.flowId } : {}),
      ...(input.provider ? { provider: input.provider } : {}),
    });
    return this.#finish(db, ctx, flow, input);
  }

  /** A web flow of the caller's, by its state, in whichever workspace it was started. */
  async #consumeWeb(
    db: Database,
    ctx: Pick<RequestContext, 'userId'>,
    state: string,
    provider: OAuthProvider | undefined,
  ) {
    if (state.length < 16 || state.length > 256) throw invalidFlow();
    const [flow] = await db
      .delete(oauthFlows)
      .where(
        and(
          eq(oauthFlows.stateHash, hashState(state)),
          eq(oauthFlows.userId, ctx.userId),
          eq(oauthFlows.clientKind, 'web'),
          eq(oauthFlows.returnTo, 'app'),
          provider ? eq(oauthFlows.provider, provider) : undefined,
        ),
      )
      .returning();
    if (!flow || flow.expiresAt.getTime() <= this.#now()) throw invalidFlow();
    return flow;
  }

  /**
   * The caller in the workspace a flow was started in (the link request's workspace, never the
   * browser's), with their role there. No longer a member: `invalid_flow`, nothing is linked.
   */
  async #flowContext(
    db: Database,
    browser: RequestContext,
    flow: typeof oauthFlows.$inferSelect,
  ): Promise<RequestContext> {
    if (flow.organizationId === browser.organizationId) return browser;
    try {
      return await memberContext(db, {
        deployment: browser.deployment,
        userId: browser.userId,
        activeOrganizationId: null,
        requestedOrganizationId: flow.organizationId,
        authMethod: browser.authMethod,
        ...(browser.sessionId !== undefined ? { sessionId: browser.sessionId } : {}),
      });
    } catch {
      throw invalidFlow();
    }
  }

  /** Where the flow named by `state` returns to, and its id, or null when there is no such flow. */
  async flowReturn(
    db: Database,
    state: string,
  ): Promise<{ returnTo: OAuthFlowReturn; flowId: Id<'oaf'> } | null> {
    if (state.length < 16 || state.length > 256) return null;
    const [flow] = await db
      .select({ returnTo: oauthFlows.returnTo, id: oauthFlows.id })
      .from(oauthFlows)
      .where(eq(oauthFlows.stateHash, hashState(state)));
    return flow ? { returnTo: flow.returnTo, flowId: flow.id } : null;
  }

  /**
   * Completes a flow at the server callback that does not return to `appReturnUrl` (one started
   * by an app client over the network, or one of a return kind the identity provider names).
   * `browser` is the browser's caller. The flow is consumed first (single use, whoever the
   * browser's caller is); it must have been started by the same user, and it completes in the
   * organization it was started in, which the user must still belong to.
   */
  async completeInBrowser(
    db: Database,
    browser: RequestContext,
    input: {
      provider: OAuthProvider;
      state: string;
      code?: string | undefined;
      error?: string | undefined;
    },
  ): Promise<{ mailboxId: Id<'mbx'> }> {
    if (input.state.length < 16 || input.state.length > 256) throw invalidFlow();
    const [flow] = await db
      .delete(oauthFlows)
      .where(
        and(
          eq(oauthFlows.stateHash, hashState(input.state)),
          eq(oauthFlows.clientKind, 'web'),
          ne(oauthFlows.returnTo, 'app'),
          eq(oauthFlows.provider, input.provider),
        ),
      )
      .returning();
    if (!flow || flow.expiresAt.getTime() <= this.#now()) throw invalidFlow();
    if (flow.userId !== browser.userId) throw userMismatch();
    // Not a member of the flow's organization any more: nothing is linked anywhere else.
    return this.#finish(db, await this.#flowContext(db, browser, flow), flow, input);
  }

  async #finish(
    db: Database,
    ctx: RequestContext,
    flow: typeof oauthFlows.$inferSelect,
    input: { code?: string | undefined; error?: string | undefined },
  ): Promise<{ mailboxId: Id<'mbx'> }> {
    if (input.error !== undefined) {
      throw new LinkError('access_denied', 'Sign-in was cancelled or refused');
    }
    if (!input.code || input.code.length > 4096) throw invalidFlow();
    if (!flow.mailboxId) await this.#assertProviderEnabled(ctx.organizationId, flow.provider);
    // The callback resolved the browser's home; the flow's workspace may be suspended.
    const access = await this.#options.workspacePolicy?.access(db, ctx.organizationId);
    if (access?.state === 'suspended') throw workspaceSuspendedError(access);
    const provider = flow.provider;
    const client = await this.#client(db, ctx, provider, flow.clientKind, flow.oauthClientId);
    const exchanged = await exchangeCode(
      client,
      { code: input.code, redirectUri: flow.redirectUri, codeVerifier: flow.codeVerifier },
      { ...(this.#broker.fetch ? { fetch: this.#broker.fetch } : {}), now: () => this.#now() },
    );
    if (!exchanged.ok) {
      if (exchanged.error === 'temporary') {
        throw new LinkError('provider_unavailable', 'The provider is unavailable; try again');
      }
      throw new LinkError('exchange_failed', 'The provider refused the sign-in');
    }
    const tokens = exchanged.tokens;
    if (!grantsMailAccess(provider, tokens.scope)) {
      throw new LinkError('scope_missing', 'Mail access was not granted');
    }
    if (!tokens.refreshToken) {
      throw new LinkError('exchange_failed', 'The provider did not grant offline access');
    }
    // The adapter reports `capabilities.write`, `send`, `draftSync` and `contacts` from the
    // granted scope (a re-consent adds them); `calendar` comes from the same scope here.
    const adapter = this.#adapter(provider, tokens.accessToken, tokens.scope);
    let profile: { address: string; displayName: string | null; accountId?: string };
    try {
      profile = await adapter.getProfile();
    } catch (error) {
      if (error instanceof ProviderError && error.code === 'network') {
        throw new LinkError('provider_unavailable', 'The provider is unavailable; try again');
      }
      throw new LinkError('exchange_failed', 'The account could not be read');
    } finally {
      await adapter.close().catch(() => {});
    }
    // A flow bound to a mailbox accepts only that mailbox's account: another account picked
    // at the provider (or one whose earlier grant came along with `include_granted_scopes` on
    // a shared client) is refused, and nothing is saved.
    if (flow.mailboxId && !sameAddress(profile.address, flow.expectedAddress)) {
      throw accountMismatch();
    }
    const grant: OAuthGrantSecret = {
      v: 1,
      refreshToken: tokens.refreshToken,
      accessToken: tokens.accessToken,
      expiresAt: tokens.expiresAt,
      scope: tokens.scope,
    };
    const ref = newSecretRef({
      organizationId: ctx.organizationId,
      owner: ctx.userId,
      kind: SECRET_KIND.oauthGrant,
    });
    const sealed = await seal(this.#broker.cipher, ref, grant);
    const mailboxId = await db.transaction((tx) =>
      this.#saveMailbox(tx, ctx, {
        provider,
        address: profile.address,
        providerAccountId: profile.accountId ?? null,
        displayName: profile.displayName,
        capabilities: withCalendar(
          adapter.capabilities,
          calendarCapability(provider, tokens.scope),
        ),
        oauthClientId: client.key,
        sealed,
        boundMailboxId: flow.mailboxId,
      }),
    );
    this.#broker.forget(mailboxId);
    // A re-link replaces the grant: drop the adapter built on the old one.
    await this.#options.onCredentialsChanged?.(mailboxId);
    return { mailboxId };
  }

  #adapter(provider: OAuthProvider, accessToken: string, scopes: string | null): MailAdapter {
    const context = {
      credentials: { kind: 'oauth' as const, getAccessToken: () => Promise.resolve(accessToken) },
      ...(this.#broker.fetch ? { fetch: this.#broker.fetch } : {}),
    };
    return provider === 'gmail'
      ? createGmailAdapter(context, {
          scopes,
          ...(this.#options.gmailBaseUrl ? { baseUrl: this.#options.gmailBaseUrl } : {}),
        })
      : createGraphAdapter(context, {
          scopes,
          ...(this.#options.graphBaseUrl ? { baseUrl: this.#options.graphBaseUrl } : {}),
        });
  }

  /** Creates the mailbox, or re-links the caller's existing one for the same account. */
  async #saveMailbox(
    tx: Transaction,
    ctx: RequestContext,
    input: {
      provider: OAuthProvider;
      address: string;
      /** The provider's stable account id, where the profile has one. */
      providerAccountId: string | null;
      displayName: string | null;
      capabilities: MailboxCapabilities;
      oauthClientId: string;
      sealed: Awaited<ReturnType<typeof seal>>;
      /** The mailbox a bound flow ("Connect calendar") must re-consent; null otherwise. */
      boundMailboxId: Id<'mbx'> | null;
    },
  ): Promise<Id<'mbx'>> {
    const [existing] = await tx
      .select()
      .from(mailboxes)
      .where(
        organizationScope(ctx.organizationId).where(
          mailboxes,
          eq(mailboxes.ownerType, 'user'),
          eq(mailboxes.ownerUserId, ctx.userId),
          eq(mailboxes.provider, input.provider),
          input.boundMailboxId
            ? eq(mailboxes.id, input.boundMailboxId)
            : sql`lower(${mailboxes.address}) = lower(${input.address})`,
          ne(mailboxes.status, 'removing'),
        ),
      )
      .for('no key update');
    if (input.boundMailboxId) {
      // Gone, removing or another provider: the flow no longer has a mailbox to complete.
      if (!existing) throw invalidFlow();
      if (!sameAddress(input.address, existing.address)) throw accountMismatch();
    }
    // A new link must keep one link per person and per workspace. A refusal throws before the
    // grant is stored: the new grant is dropped, never revoked (revoking it would end the grant
    // the existing link holds for the same account and client).
    if (!existing) {
      await assertAccountLinkable(tx, {
        organizationId: ctx.organizationId,
        userId: ctx.userId,
        provider: input.provider,
        address: input.address,
        providerAccountId: input.providerAccountId,
      });
    }
    const secretId = await insertSecret(tx, input.sealed);
    const options = { actor: ctx.actor };
    if (existing) {
      const ref = { id: existing.id, organizationId: existing.organizationId };
      // Re-consent: the new grant's scope decides write access ("Allow changes"), sending and
      // provider drafts ("Allow sending") and calendar ("Connect calendar"). A grant with less
      // mail access than the mailbox has (the user unticked a mail scope) is refused while the
      // current grant still works, keeping it: re-consent never narrows mail. Calendar follows
      // the grant either way.
      const next = capabilitiesAfterGrant(existing.capabilities, input.capabilities);
      if (existing.status !== 'reconnect_required' && narrowsMail(existing.capabilities, next)) {
        throw new LinkError(
          'scope_missing',
          'Some mail permissions were not granted; keep them selected to continue',
        );
      }
      await tx
        .update(mailboxes)
        .set({
          authMethod: 'oauth',
          credentialBroker: SELF_BROKER,
          oauthClientId: input.oauthClientId,
          credentialRef: secretId,
          ...(input.providerAccountId ? { providerAccountId: input.providerAccountId } : {}),
        })
        .where(organizationScope(ctx).where(mailboxes, eq(mailboxes.id, existing.id)));
      const services = servicesAfterGrant(existing.services, existing.capabilities, next);
      if (services.reason || grantChanged(existing.capabilities, next)) {
        await tx
          .update(mailboxes)
          .set({ capabilities: next, services: services.services })
          .where(organizationScope(ctx).where(mailboxes, eq(mailboxes.id, existing.id)));
        // Bumps the revision and records the `mailbox` upsert with the new capabilities.
        await setMailboxStatus(tx, ref, existing.status, options);
      }
      // Calendar stays on with different access (e.g. write dropped to read): the calendar
      // module re-checks what it may do.
      const reason =
        services.reason ??
        (services.services.includes('calendar') &&
        calendarChanged(existing.capabilities.calendar, next.calendar)
          ? 'capability_changed'
          : null);
      if (reason) {
        await this.#options.onServicesChanged?.(tx, {
          mailbox: ref,
          before: normalizeServices(existing.services),
          after: services.services,
          reason,
        });
      }
      if (existing.credentialRef && existing.credentialBroker === SELF_BROKER) {
        await deleteSecret(tx, existing.organizationId, existing.credentialRef as Id<'sec'>);
      }
      await saveSyncState(tx, ref, {}, { errorCode: null }, options);
      if (existing.status === 'reconnect_required' || existing.status === 'error') {
        await setMailboxStatus(tx, ref, 'connecting', options);
      }
      await this.#scheduleSync(tx, ref);
      return existing.id;
    }
    // A new mailbox: within the workspace's count (links of one member one at a time), indexed back
    // as far as its window allows.
    if (this.#options.limits) await lockMemberLinks(tx, ctx);
    if ((await mailboxLimitReached(this.#options.limits, tx, ctx)) !== null) {
      throw new LinkError(
        'limit_reached',
        'This workspace allows no more linked mailboxes per person',
      );
    }
    // The flow's own workspace (the link request's), with the policy's reason passed through.
    await assertMayLinkMailbox(this.#options.workspacePolicy, tx, ctx.organizationId);
    const syncTargetSince = await syncTargetFor(
      this.#options.limits,
      tx,
      ctx.organizationId,
      this.#now(),
    );
    // Calendar is on by default when the grant allows it.
    const services = servicesAfterGrant(['mail'], null, input.capabilities);
    const id = await createMailbox(
      tx,
      {
        organizationId: ctx.organizationId,
        ownerUserId: ctx.userId,
        provider: input.provider,
        address: input.address,
        providerAccountId: input.providerAccountId,
        displayName: input.displayName,
        status: 'connecting',
        capabilities: input.capabilities,
        services: services.services,
        authMethod: 'oauth',
        credentialBroker: SELF_BROKER,
        oauthClientId: input.oauthClientId,
        credentialRef: secretId,
        ...(syncTargetSince ? { syncTargetSince } : {}),
      },
      options,
    );
    const ref = { id, organizationId: ctx.organizationId };
    await this.#scheduleSync(tx, ref);
    if (services.reason) {
      await this.#options.onServicesChanged?.(tx, {
        mailbox: ref,
        before: ['mail'],
        after: services.services,
        reason: services.reason,
      });
    }
    return id;
  }

  #scheduleSync(tx: Transaction, mailbox: { id: Id<'mbx'>; organizationId: Id<'org'> }) {
    return (this.#options.scheduleSync ?? defaultScheduleSync)(tx, mailbox);
  }
}

/** Microsoft's consumer mail domains (personal accounts). */
const MICROSOFT_CONSUMER_DOMAIN = /^(outlook|hotmail|live|msn|passport)\.[a-z.]{2,10}$/;

/**
 * `domain_hint` for a Microsoft re-consent: `consumers` for personal-account domains. Work and
 * school domains are left to `login_hint` (a guessed tenant domain could send federated
 * accounts to the wrong sign-in page).
 */
function microsoftDomainHint(address: string): string | null {
  const domain = address.slice(address.lastIndexOf('@') + 1).toLowerCase();
  return MICROSOFT_CONSUMER_DOMAIN.test(domain) ? 'consumers' : null;
}

/**
 * Capabilities an OAuth grant's scope decides (calendar aside); a re-consent refreshes exactly
 * these. `contacts` (contact photos) is never a narrowing: losing it only hides photos.
 */
const MAIL_GRANT_KEYS = ['write', 'send', 'draftSync', 'maxAttachmentBytes', 'contacts'] as const;
const CALENDAR_KEYS = ['read', 'write', 'conference', 'sendUpdatesChoice'] as const;

/** `capabilities` with `calendar` set from the grant, or removed when it allows none. */
function withCalendar(
  capabilities: MailboxCapabilities,
  calendar: MailboxCapabilities['calendar'],
): MailboxCapabilities {
  const { calendar: _previous, ...rest } = capabilities;
  return calendar ? { ...rest, calendar } : rest;
}

/**
 * A mailbox's capabilities after a re-consent: every scope-derived capability from the new
 * grant (mail keys the adapter reported, and calendar, which may go away), the rest kept.
 */
function capabilitiesAfterGrant(
  existing: MailboxCapabilities,
  granted: MailboxCapabilities,
): MailboxCapabilities {
  const next: MailboxCapabilities = { ...existing };
  for (const key of MAIL_GRANT_KEYS) {
    if (granted[key] !== undefined) Object.assign(next, { [key]: granted[key] });
  }
  return withCalendar(next, granted.calendar);
}

/** Whether `next` has less mail access than `before`. */
function narrowsMail(before: MailboxCapabilities, next: MailboxCapabilities): boolean {
  return (
    (before.write && !next.write) ||
    (before.send === true && next.send !== true) ||
    (before.draftSync === 'provider' && next.draftSync !== 'provider')
  );
}

/** Whether a scope-derived capability differs (jsonb does not keep key order: compare keys). */
function grantChanged(before: MailboxCapabilities, next: MailboxCapabilities): boolean {
  if (MAIL_GRANT_KEYS.some((key) => before[key] !== next[key])) return true;
  return calendarChanged(before.calendar, next.calendar);
}

function calendarChanged(
  before: MailboxCapabilities['calendar'],
  next: MailboxCapabilities['calendar'],
): boolean {
  if (!before || !next) return before !== next;
  return CALENDAR_KEYS.some((key) => before[key] !== next[key]);
}

/** The sync engine's job kind; one job per mailbox (`mail.sync:<mailboxId>`). */
export const SYNC_JOB_KIND = 'mail.sync';

/**
 * Queues the first sync of a newly linked mailbox: the sync engine's own scheduling, which
 * dedupes under the `mail.sync:<mailboxId>` advisory lock.
 */
export function defaultScheduleSync(
  tx: Transaction,
  mailbox: { id: Id<'mbx'>; organizationId: Id<'org'> },
): Promise<void> {
  return scheduleMailboxSync(tx, mailbox);
}
