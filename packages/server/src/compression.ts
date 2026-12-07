// SPDX-License-Identifier: AGPL-3.0-only

// Response compression (`br`, else `gzip`, as `Accept-Encoding` allows) on every deployment, so
// clients on slow networks get compact API answers whether or not a CDN sits in front. Only
// compressible types are compressed (JSON, text, XML, SVG): images, video, archives and other
// blobs pass as they are, as do event streams, ranges, `HEAD`, and bodies under 1 KiB.
//
// Compression leaks how well a response's secret matches content an attacker can put in the
// same response (BREACH): the compressed length shrinks when they guess right. So nothing that
// carries a secret or reflects a credential is compressed: session, mailbox connection, OAuth
// and MCP routes (`UNCOMPRESSED_ROUTE_PREFIXES`), any response setting a cookie or marked
// `Cache-Control: no-store`, any route declaring `config: { compress: false }` (an identity
// provider's own routes; rendered mail: a message body, body prefetch and a draft's quote, token
// or not), any reply marked with `keepUncompressed`, and, whatever the route, any body that
// carries a minted token (an image proxy token or a signed blob URL), as a backstop. Blob routes
// are never compressed either (their validators and ranges name the bytes as stored).
// Snapshots, the change feed and lists, where clients gain most, stay compressed.
import { IMAGE_PROXY_TOKEN_VERSION, SIGNED_BLOB_TOKEN_VERSION } from '@cophrase/contracts';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

/** Matched route patterns under these are never compressed (they carry or reflect credentials). */
export const UNCOMPRESSED_ROUTE_PREFIXES: readonly string[] = [
  '/v1/session',
  '/connect/',
  '/mcp',
  '/oauth',
  '/.well-known/',
];

/**
 * Minted tokens as they appear in any body (raw in their own query parameter, whatever the
 * escaping around it): the image proxy's `v1.<user>.<expiry>.` and signed blob URLs'
 * `s1.<session>.<expiry>.`.
 */
const MINTED_TOKEN = new RegExp(
  `(?:${IMAGE_PROXY_TOKEN_VERSION}\\.usr|${SIGNED_BLOB_TOKEN_VERSION}\\.ses)_[0-9a-z]{26}\\.[1-9]\\d{9,11}\\.`,
);

/** True when `body` holds a minted token (an image proxy token or a signed blob URL). */
export function carriesMintedToken(body: string | Buffer): boolean {
  return MINTED_TOKEN.test(typeof body === 'string' ? body : body.toString('latin1'));
}

declare module 'fastify' {
  interface FastifyReply {
    /** Set by `keepUncompressed`: this response is sent as it is. */
    cophraseUncompressed: boolean;
  }
}

/** Sends this response uncompressed (it holds a secret beside content someone else wrote). */
export function keepUncompressed(reply: FastifyReply): void {
  reply.cophraseUncompressed = true;
}

/** Whether a response may be compressed at all, by its route and its headers. */
export function compressionAllowed(request: FastifyRequest, reply: FastifyReply): boolean {
  const pattern = request.routeOptions.url;
  // Unmatched requests (404s) are small and may echo anything.
  if (pattern === undefined) return false;
  if (request.routeOptions.config?.blob === true) return false;
  if (request.routeOptions.config?.compress === false || reply.cophraseUncompressed) return false;
  if (UNCOMPRESSED_ROUTE_PREFIXES.some((prefix) => pattern.startsWith(prefix))) return false;
  if (reply.getHeader('set-cookie') !== undefined) return false;
  const cache = reply.getHeader('cache-control');
  const directives = Array.isArray(cache) ? cache.join(',') : String(cache ?? '');
  return !/(^|,)\s*no-store\s*(,|$)/i.test(directives);
}

/** Bodies smaller than this are sent as they are. */
export const COMPRESSION_THRESHOLD_BYTES = 1024;

export type ContentCoding = 'br' | 'gzip';

/** Brotli at a quality that suits responses built per request (11 is for static assets). */
const BROTLI_OPTIONS: zlib.BrotliOptions = {
  params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
};

const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);

/**
 * The coding to answer with for an `Accept-Encoding` value: `br` when acceptable, else `gzip`,
 * else none. A coding with `q=0` (directly or through `*`) is refused.
 */
export function negotiateEncoding(header: string | undefined): ContentCoding | null {
  if (!header) return null;
  const weights = new Map<string, number>();
  for (const part of header.split(',')) {
    const [name = '', ...params] = part.trim().split(';');
    const coding = name.trim().toLowerCase();
    if (coding === '') continue;
    const q = params.map((param) => /^\s*q=([0-9.]+)\s*$/i.exec(param)?.[1]).find(Boolean);
    const weight = q === undefined ? 1 : Number(q);
    weights.set(coding, Number.isFinite(weight) ? weight : 0);
  }
  const accepts = (coding: ContentCoding) => (weights.get(coding) ?? weights.get('*') ?? 0) > 0;
  if (accepts('br')) return 'br';
  if (accepts('gzip')) return 'gzip';
  return null;
}

/** Types worth compressing; everything else (images, media, archives, PDFs, unknown bytes) is not. */
export function isCompressibleType(contentType: string | undefined): boolean {
  if (!contentType) return false;
  const type = contentType.split(';')[0]!.trim().toLowerCase();
  if (type === 'text/event-stream') return false;
  return (
    type.startsWith('text/') ||
    type === 'application/json' ||
    type.endsWith('+json') ||
    type === 'application/x-ndjson' ||
    type === 'application/xml' ||
    type.endsWith('+xml') ||
    type === 'application/javascript' ||
    type === 'image/svg+xml'
  );
}

function appendVary(reply: FastifyReply): void {
  const current = reply.getHeader('vary');
  const values = (Array.isArray(current) ? current.join(',') : String(current ?? ''))
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value !== '');
  if (values.includes('*')) return;
  if (!values.some((value) => value.toLowerCase() === 'accept-encoding')) {
    values.push('Accept-Encoding');
  }
  reply.header('vary', values.join(', '));
}

function compressStream(coding: ContentCoding): zlib.BrotliCompress | zlib.Gzip {
  return coding === 'br' ? zlib.createBrotliCompress(BROTLI_OPTIONS) : zlib.createGzip();
}

async function compress(
  request: FastifyRequest,
  reply: FastifyReply,
  payload: unknown,
): Promise<unknown> {
  if (request.method === 'HEAD' || payload === null || payload === undefined) return payload;
  const status = reply.statusCode;
  if (status < 200 || status === 204 || status === 206 || status === 304) return payload;
  if (reply.getHeader('content-encoding') !== undefined) return payload;
  if (reply.getHeader('content-range') !== undefined) return payload;
  if (!compressionAllowed(request, reply)) return payload;
  const type = reply.getHeader('content-type');
  if (!isCompressibleType(typeof type === 'string' ? type : undefined)) return payload;
  const accept = request.headers['accept-encoding'];
  const coding = negotiateEncoding(Array.isArray(accept) ? accept.join(',') : accept);
  // The answer depends on Accept-Encoding whether or not this one was compressed.
  appendVary(reply);
  if (!coding) return payload;

  let body: Buffer | Readable;
  if (typeof payload === 'string') body = Buffer.from(payload, 'utf8');
  else if (Buffer.isBuffer(payload)) body = payload;
  else if (payload instanceof Uint8Array) {
    body = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  } else if (payload instanceof Readable) body = payload;
  else return payload;

  const length = Buffer.isBuffer(body)
    ? body.byteLength
    : Number(reply.getHeader('content-length'));
  if (Number.isFinite(length) && length < COMPRESSION_THRESHOLD_BYTES) return payload;
  if (Buffer.isBuffer(body) && carriesMintedToken(body)) return payload;

  reply.header('content-encoding', coding);
  // One representation per coding: a strong validator must say which.
  const etag = reply.getHeader('etag');
  if (typeof etag === 'string' && /^"[^"]*"$/.test(etag)) {
    reply.header('etag', `${etag.slice(0, -1)}-${coding}"`);
  }
  if (Buffer.isBuffer(body)) {
    const compressed = coding === 'br' ? await brotli(body, BROTLI_OPTIONS) : await gzip(body);
    reply.header('content-length', compressed.byteLength);
    return compressed;
  }
  reply.removeHeader('content-length');
  const encoder = compressStream(coding);
  body.on('error', (error) => encoder.destroy(error));
  return body.pipe(encoder);
}

/** Compresses every response of `app` that qualifies (see the top of this file). */
export function installCompression(app: FastifyInstance): void {
  app.decorateReply('cophraseUncompressed', false);
  app.addHook('onSend', (request, reply, payload) => compress(request, reply, payload));
}
