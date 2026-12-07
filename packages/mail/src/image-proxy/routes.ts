// SPDX-License-Identifier: AGPL-3.0-only

// `GET /v1/image-proxy?u=…&t=…` (policy.ts). Public: the body renders in a sandboxed frame whose
// requests carry no cookie, so the token is the only credential. Refusals answer with an empty
// body; the debug log carries the short code only (never the URL).
import { IMAGE_PROXY_PATH, signedImageProxyPath } from '@cophrase/contracts';
import { rowsOf } from '../threads.ts';
import type { Id } from '@cophrase/ids';
import type { ModuleApi } from '@cophrase/server';
import { sql } from 'drizzle-orm';
import { IMAGE_PROXY_POLICY } from './policy.ts';
import type { ImageProxy } from './proxy.ts';
import type { TokenCheck } from './token.ts';

export function registerImageProxyRoute(api: ModuleApi, proxy: ImageProxy): void {
  const { fastify, db } = api;
  const userExists = async (userId: Id<'usr'>) =>
    rowsOf(await db.execute(sql`select 1 from public.users where id = ${userId}`)).length > 0;

  fastify.get(IMAGE_PROXY_PATH, { config: { public: true } }, async (request, reply) => {
    // Aborted when the client goes away before the answer, so a queued request leaves.
    const gone = new AbortController();
    const onClose = () => {
      if (!reply.sent) gone.abort();
    };
    request.raw.once('close', onClose);
    // A device's signed URL: its token over the proxy path with `u`, in the workspace it names.
    const { st, workspace } = (request.query ?? {}) as Record<string, unknown>;
    const verifySigned = async (url: string): Promise<TokenCheck> => {
      const checked = await api.verifySignedBlob({
        token: typeof st === 'string' ? st : '',
        path: signedImageProxyPath(url),
        workspace: typeof workspace === 'string' ? workspace : '',
      });
      if (checked.ok) return { ok: true, userId: checked.userId, expiresAt: checked.expiresAt };
      return { ok: false, reason: checked.reason === 'expired' ? 'expired' : 'invalid' };
    };
    const outcome = await proxy
      .serve(request.query, userExists, gone.signal, verifySigned)
      .finally(() => request.raw.off('close', onClose));
    reply.header('x-content-type-options', 'nosniff');
    reply.header('content-security-policy', IMAGE_PROXY_POLICY.contentSecurityPolicy);
    reply.header('referrer-policy', 'no-referrer');
    // The reader's sandboxed frame has an opaque origin: the image is a cross-origin load.
    reply.header('cross-origin-resource-policy', 'cross-origin');
    if (!outcome.ok) {
      request.log.debug({ code: outcome.code }, 'image proxy refused');
      reply.header('cache-control', 'no-store');
      return reply.code(outcome.status).send();
    }
    reply.header('content-type', outcome.contentType);
    reply.header('content-length', outcome.body.byteLength);
    reply.header('cache-control', `private, max-age=${outcome.maxAgeSeconds}`);
    return reply.send(
      Buffer.from(outcome.body.buffer, outcome.body.byteOffset, outcome.body.byteLength),
    );
  });
}
