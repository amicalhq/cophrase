// SPDX-License-Identifier: AGPL-3.0-only

// `GET /v1/mail/drafts/:id/quote`: the draft's quoted original, sanitized for display with the
// incoming (reader) profile, which the composer shows read-only in its sandboxed iframe. Remote
// images follow the reader's rules: blocked unless asked for (`remoteImages=allow`, "Load
// images") or the sender has a standing allow and the message's From is authenticated. The
// quote is appended at send time (src/quote/outgoing.ts), never by the client.
import type { DraftQuote } from '@cophrase/contracts';
import { isId, type Id } from '@cophrase/ids';
import { ServerError, badRequestFromZod, type ModuleApi } from '@cophrase/server';
import { z } from 'zod';
import type { ComposeDeps } from '../compose.ts';
import { senderDecisions } from '../senders/resolve.ts';
import { loadQuote, ownDraft } from './load.ts';

const QuoteQuery = z.object({
  remoteImages: z.enum(['allow', 'block']).optional(),
});

/** `encodeURIComponent` plus `! ' ( ) * ~`, which a strict URL check may refuse. */
function encodePathSegment(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*~]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function decodeSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function registerQuoteRoute(api: ModuleApi, deps: ComposeDeps): void {
  const { fastify, db } = api;
  const options = deps.options;
  const blobUrl = options.blobUrl ?? ((path: string) => path);

  fastify.get(
    '/v1/mail/drafts/:id/quote',
    {
      // Never compressed: mail anyone can send, beside image tokens (BREACH).
      config: { apiScope: 'read', compress: false, summary: 'The quoted text of a reply draft' },
    },
    async (request): Promise<DraftQuote> => {
      const ctx = api.context(request);
      const { id } = request.params as { id?: string };
      if (!isId(id, 'drf')) throw new ServerError('not_found', 'Not found');
      const parsed = QuoteQuery.safeParse(request.query);
      if (!parsed.success) throw badRequestFromZod(parsed.error, 'Invalid quote query');
      const draft = await ownDraft(db, ctx, id);
      if (!draft) throw new ServerError('not_found', 'Draft not found');
      const quote = await loadQuote(db, ctx, options, draft);
      if (!quote) throw new ServerError('not_found', 'No quoted message');
      const { input, message } = quote;

      const base = { attribution: input.attribution.text, text: input.original.text };
      const sanitize = options.sanitize;
      if (!sanitize || input.original.html === null) {
        return { ...base, html: null, remoteImages: 0 };
      }
      const sender = message.addresses.from?.email.toLowerCase() ?? '';
      const standing =
        parsed.data.remoteImages !== 'allow' &&
        sender !== '' &&
        message.fromAuthenticated === true &&
        (await senderDecisions(db, ctx, [sender])).get(sender)?.remoteImages === 'allow';
      const remoteImages = parsed.data.remoteImages === 'allow' || standing ? 'allow' : 'block';
      const messageId: Id<'msg'> = message.id;
      // A client session's images carry URLs signed for that session (as message bodies do).
      const signer = api.signedBlobs(ctx);
      const proxyImage =
        remoteImages === 'allow' && deps.imageProxy
          ? (signer ? deps.imageProxy.signedMinter(signer) : deps.imageProxy.minter(ctx.userId))
              .proxy
          : undefined;
      const sanitized = sanitize(input.original.html, {
        remoteImages,
        ...(proxyImage ? { proxyImage } : {}),
        rewriteUrl: (url) => {
          if (!/^cid:/i.test(url)) return null;
          const cid = decodeSafe(url.slice(4)).trim().replace(/^<|>$/g, '');
          if (cid === '') return null;
          const path = `/v1/mail/blobs/messages/${messageId}/cid/${encodePathSegment(cid)}`;
          return blobUrl(signer ? signer.sign(path) : path);
        },
      });
      return { ...base, html: sanitized.html, remoteImages: sanitized.remoteImages };
    },
  );
}
