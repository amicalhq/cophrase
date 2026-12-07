// SPDX-License-Identifier: AGPL-3.0-only

// The public push endpoints. Providers call them without a session, cookie, Origin or
// `Sec-Fetch-Site`, so they are `public` and marked `providerPush`: the server's cross-site rule
// does not apply to them (only routes under `/v1/push/` may carry the mark). Each authenticates
// what it receives on its own (src/push/service.ts) and answers with a status only.
import type { ModuleApi } from '@cophrase/server';
import type { FastifyReply } from 'fastify';
import { PUSH_PATHS, type PushReply, type PushSync } from './service.ts';

/** Largest notification body taken (a Graph batch of change notifications fits easily). */
const BODY_LIMIT = 256 * 1024;

function send(reply: FastifyReply, result: PushReply): FastifyReply {
  reply.code(result.status).header('cache-control', 'no-store');
  if (result.body === undefined) return reply.send();
  reply.header('content-type', result.contentType ?? 'text/plain; charset=utf-8');
  reply.header('x-content-type-options', 'nosniff');
  return reply.send(result.body);
}

export function registerPushRoutes(api: ModuleApi, push: PushSync): void {
  const { db } = api;
  void api.fastify.register((instance, _options, done) => {
    // Bodies stay bytes: each endpoint parses (and bounds) its own.
    instance.removeAllContentTypeParsers();
    instance.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => {
      done(null, body);
    });
    const options = { bodyLimit: BODY_LIMIT, config: { public: true, providerPush: true } };

    instance.post(PUSH_PATHS.graph, options, async (request, reply) => {
      const query = new URL(request.url, 'http://push.invalid').searchParams;
      return send(
        reply,
        await push.graphNotification(
          db,
          { query, body: request.body as Buffer | undefined },
          request.log,
        ),
      );
    });

    if (push.gmailEnabled) {
      instance.post(PUSH_PATHS.gmail, options, async (request, reply) =>
        send(
          reply,
          await push.gmailNotification(
            db,
            {
              authorization: request.headers.authorization,
              body: request.body as Buffer | undefined,
            },
            request.log,
          ),
        ),
      );
    }

    if (push.googleCalendarEnabled) {
      instance.post(PUSH_PATHS.googleCalendar, options, async (request, reply) =>
        send(reply, await push.googleCalendarNotification(db, request.headers)),
      );
    }
    done();
  });
}
