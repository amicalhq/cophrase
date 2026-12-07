// SPDX-License-Identifier: AGPL-3.0-only

// OAuth linking routes:
//   GET  /v1/mail/oauth/clients              → { clients, scopes }   (the caller's own clients)
//   POST /v1/mail/oauth/:provider/start      → { flowId, authorizeUrl, redirectUri }
//   POST /v1/mail/mailboxes/:id/oauth/calendar/start → { flowId, authorizeUrl, redirectUri }
//   POST /v1/mail/oauth/complete             → { mailboxId }   (desktop loopback hand-back)
//   GET  /connect/callback/:provider         → 302 to the app   (web flows), or a page saying
//                                              to return to the app (flows of app clients
//                                              over the network),
//                                              or 302 to `linkedRedirects[kind]?flow=<id>`
//                                              (a flow of a return kind the host has a URL for)
import {
  OAuthCompleteRequest,
  OAuthProvider,
  OAuthStartRequest,
  type OAuthClientsResponse,
  type OAuthCompleteResponse,
  type OAuthStartResponse,
} from '@cophrase/contracts';
import { idSchema } from '@cophrase/ids';
import {
  ServerError,
  badRequestFromZod,
  type ModuleApi,
  type RequestContext,
} from '@cophrase/server';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { LinkError, OAuthLinking, providerOfCallbackSegment } from './oauth-flow.ts';
import type { LinkingOptions } from './options.ts';
import { listOwnOAuthClients } from './own-clients.ts';
import { identifyPage, linkResultPage } from './return-page.ts';
import { isLinkUniquenessError } from './uniqueness.ts';

function parse<S extends z.ZodType>(schema: S, value: unknown, message: string): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw badRequestFromZod(result.error, message);
  return result.data;
}

function providerParam(params: unknown): OAuthProvider {
  const result = OAuthProvider.safeParse((params as { provider?: unknown }).provider);
  if (!result.success) throw new ServerError('not_found', 'Unknown provider');
  return result.data;
}

/** The provider named by a `/connect/callback/:provider` segment (`google`, `microsoft`). */
function callbackProviderParam(params: unknown): OAuthProvider {
  const provider = providerOfCallbackSegment((params as { provider?: unknown }).provider);
  if (!provider) throw new ServerError('not_found', 'Unknown provider');
  return provider;
}

const CallbackQuery = OAuthCompleteRequest.omit({ flowId: true });
const MailboxIdParam = idSchema('mbx');

export function registerLinkingRoutes(api: ModuleApi, options: LinkingOptions): void {
  const { fastify, db } = api;
  options.broker.attach(db);
  const linking = new OAuthLinking({ ...options, features: options.features ?? api.features });

  /** Where a flow of this return kind ends (`LinkingOptions.linkedRedirects`), if set. */
  function linkedRedirectUrl(returnTo: string, flowId: string): URL | undefined {
    const base = options.linkedRedirects?.[returnTo];
    if (!base) return undefined;
    const url = new URL(base);
    url.searchParams.set('flow', flowId);
    return url;
  }

  fastify.get(
    '/v1/mail/oauth/clients',
    { config: { apiScope: 'person' } },
    async (request, reply) => {
      const ctx = api.context(request);
      reply.header('cache-control', 'no-store');
      const result: OAuthClientsResponse = await listOwnOAuthClients(db, ctx);
      return result;
    },
  );

  fastify.post(
    '/v1/mail/oauth/:provider/start',
    { config: { apiScope: 'person' } },
    async (request, reply) => {
      const ctx = api.context(request);
      const provider = providerParam(request.params);
      const body = parse(OAuthStartRequest, request.body ?? {}, 'Invalid OAuth start request');
      reply.header('cache-control', 'no-store');
      const result: z.infer<typeof OAuthStartResponse> = await linking.start(
        db,
        ctx,
        provider,
        body,
      );
      return result;
    },
  );

  // "Connect calendar": a re-consent for an account whose grant lacks calendar. Same body as a
  // start; the mailbox decides the provider, client and account. Completes like any flow.
  fastify.post(
    '/v1/mail/mailboxes/:mailboxId/oauth/calendar/start',
    { config: { apiScope: 'person' } },
    async (request, reply) => {
      const ctx = api.context(request);
      const mailboxId = MailboxIdParam.safeParse(
        (request.params as { mailboxId?: unknown }).mailboxId,
      );
      if (!mailboxId.success) throw new ServerError('not_found', 'Mailbox not found');
      const body = parse(
        OAuthStartRequest.omit({ oauthClientId: true, loginHint: true }).strict(),
        request.body ?? {},
        'Invalid OAuth start request',
      );
      reply.header('cache-control', 'no-store');
      const result: z.infer<typeof OAuthStartResponse> = await linking.startCalendar(
        db,
        ctx,
        mailboxId.data,
        body,
      );
      return result;
    },
  );

  fastify.post(
    '/v1/mail/oauth/complete',
    { config: { apiScope: 'person' } },
    async (request, reply) => {
      const ctx = api.context(request);
      const body = parse(OAuthCompleteRequest, request.body ?? {}, 'Invalid OAuth completion');
      reply.header('cache-control', 'no-store');
      const result: z.infer<typeof OAuthCompleteResponse> = await linking.complete(db, ctx, {
        kind: 'desktop',
        flowId: body.flowId,
        state: body.state,
        code: body.code,
        error: body.error,
      });
      return result;
    },
  );

  fastify.get(
    '/connect/callback/:provider',
    { config: { apiScope: 'person' } },
    async (request, reply) => {
      const back = new URL(options.appReturnUrl ?? '/', options.publicUrl);
      // The URL carries the authorization code: keep it out of caches and Referer headers. The
      // server never logs URL queries (see `redactedRequestLog`).
      reply.header('cache-control', 'no-store');
      reply.header('referrer-policy', 'no-referrer');
      const state = (request.query as { state?: unknown } | undefined)?.state;
      const flow = typeof state === 'string' ? await linking.flowReturn(db, state) : null;
      if (flow?.returnTo === 'desktop') return completeBrowserFlow(request, reply);
      if (flow && flow.returnTo !== 'app') {
        return completeBrowserFlow(request, reply, linkedRedirectUrl(flow.returnTo, flow.flowId));
      }
      try {
        const provider = callbackProviderParam(request.params);
        const ctx = api.context(request);
        const query = parse(CallbackQuery, request.query ?? {}, 'Invalid OAuth callback');
        const { mailboxId } = await linking.complete(db, ctx, {
          kind: 'web',
          provider,
          state: query.state,
          code: query.code,
          error: query.error,
        });
        back.searchParams.set('linked', mailboxId);
      } catch (error) {
        back.searchParams.set('linkError', callbackErrorCode(error));
        // A link-rule refusal names the account, and the caller's own workspace that holds it
        // (by id: the app knows its name).
        if (isLinkUniquenessError(error)) {
          back.searchParams.set('linkAddress', error.details.address);
          if (error.details.organizationId) {
            back.searchParams.set('linkWorkspace', error.details.organizationId);
          }
        }
        if (!(error instanceof ServerError)) {
          // Only the error's class: messages and causes can quote the request.
          request.log.error(
            { errorName: error instanceof Error ? error.name : typeof error },
            'OAuth callback failed',
          );
        }
      }
      return reply.redirect(back.toString(), 302);
    },
  );

  /**
   * A flow started by an app client over the network: the browser must be the caller who started
   * it (one without a caller gets a page pointing at `signInUrl`, the flow is kept). The page
   * then says how it went and to return to the app, which sees the mailbox in its feed. A flow returning through
   * a link (`linked` set) ends instead by redirecting to it, with `error=<code>` when it
   * failed; the app sees the mailbox in its feed the same way. A browser without a caller comes
   * back to the callback when `signInUrl` shares the server's origin; otherwise the link carries
   * `error=sign_in_required` and the flow is kept until it expires.
   */
  async function completeBrowserFlow(request: FastifyRequest, reply: FastifyReply, linked?: URL) {
    reply.header(
      'content-security-policy',
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    );
    reply.header('x-frame-options', 'DENY');
    reply.header('x-content-type-options', 'nosniff');
    reply.type('text/html; charset=utf-8');
    let ctx: RequestContext;
    try {
      ctx = api.context(request);
    } catch {
      const signIn = options.signInUrl ? new URL(options.signInUrl, options.publicUrl) : null;
      // The sign-in returns only to its own origin's paths: the callback when it shares it.
      const returnsHere = signIn?.origin === new URL(options.publicUrl).origin;
      // A browser that can't identify itself elsewhere and continue does so here and comes
      // back to the callback, or the app hears it needs a browser with a caller.
      if (linked && !returnsHere) {
        linked.searchParams.set('error', 'sign_in_required');
        return reply.redirect(linked.toString(), 302);
      }
      if (!signIn) return reply.status(401).send(linkResultPage('sign_in_required'));
      if (returnsHere) signIn.searchParams.set('next', request.url);
      return reply
        .status(401)
        .send(identifyPage(signIn.toString(), returnsHere, options.identityText));
    }
    try {
      const provider = callbackProviderParam(request.params);
      const query = parse(CallbackQuery, request.query ?? {}, 'Invalid OAuth callback');
      await linking.completeInBrowser(db, ctx, {
        provider,
        state: query.state,
        code: query.code,
        error: query.error,
      });
      if (linked) return reply.redirect(linked.toString(), 302);
      return reply.send(linkResultPage(null));
    } catch (error) {
      if (!(error instanceof ServerError)) {
        request.log.error(
          { errorName: error instanceof Error ? error.name : typeof error },
          'OAuth callback failed',
        );
      }
      if (linked) {
        linked.searchParams.set('error', callbackErrorCode(error));
        return reply.redirect(linked.toString(), 302);
      }
      return reply.status(400).send(
        linkResultPage(
          callbackErrorCode(error),
          isLinkUniquenessError(error)
            ? {
                address: error.details.address,
                ...(error.details.workspaceName
                  ? { workspaceName: error.details.workspaceName }
                  : {}),
              }
            : undefined,
          options.identityText,
        ),
      );
    }
  }
}

function callbackErrorCode(error: unknown): string {
  if (error instanceof LinkError) return error.linkCode;
  if (isLinkUniquenessError(error)) return error.details.reason;
  // A workspace policy's refusal (or a suspended workspace) names its own short reason.
  const reason = error instanceof ServerError ? error.details?.reason : undefined;
  if (
    error instanceof ServerError &&
    (error.code === 'capability_unavailable' || error.details?.access === 'suspended') &&
    typeof reason === 'string' &&
    /^[a-z][a-z0-9_]{0,63}$/.test(reason)
  ) {
    return reason;
  }
  if (error instanceof ServerError) {
    return error.code === 'unauthenticated' ? 'unauthenticated' : 'invalid_flow';
  }
  return 'internal';
}
