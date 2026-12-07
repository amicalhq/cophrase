// SPDX-License-Identifier: AGPL-3.0-only

// Answering a blob route (`ModuleApi.blob`): `HEAD`, one `Range: bytes=` range (`206`), the
// validators that let a client resume (`ETag`, `If-Range`) or skip a download (`If-None-Match`),
// and `416` for a range past the end. Several ranges in one request get the whole body.
import { BLOB_RANGE_UNIT } from '@cophrase/contracts';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { ServerError } from './errors.ts';
import type { BlobResult } from './module.ts';

export type ByteRange = { start: number; end: number };

/**
 * The one range a `Range` header asks for within `size` bytes: null when there is none to honour
 * (absent, malformed, another unit, several ranges, or `start > end`), `unsatisfiable` when it
 * starts past the end (or asks for an empty suffix).
 */
export function parseByteRange(
  header: string | undefined,
  size: number,
): ByteRange | 'unsatisfiable' | null {
  if (header === undefined) return null;
  const match = new RegExp(`^${BLOB_RANGE_UNIT}=(\\d*)-(\\d*)$`).exec(header.trim());
  if (!match) return null;
  const [, first = '', last = ''] = match;
  if (first === '' && last === '') return null;
  if (first === '') {
    // A suffix: the last N bytes.
    const length = Number(last);
    if (length === 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - length), end: size - 1 };
  }
  const start = Number(first);
  if (last !== '' && Number(last) < start) return null;
  if (start >= size) return 'unsatisfiable';
  return { start, end: last === '' ? size - 1 : Math.min(Number(last), size - 1) };
}

function bytesOf(body: BlobResult['body']): Buffer | null {
  if (body === undefined || body instanceof Readable) return null;
  if (Buffer.isBuffer(body)) return body;
  return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
}

/** A strong validator for these bytes. */
export function bytesEtag(bytes: Uint8Array): string {
  return `"${createHash('sha256').update(bytes).digest('base64url').slice(0, 27)}"`;
}

/** `If-None-Match` lists `etag` (or `*`). Weak comparison, as the header defines. */
function noneMatch(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  const bare = (tag: string) => tag.trim().replace(/^W\//, '');
  return header.split(',').some((tag) => tag.trim() === '*' || bare(tag) === bare(etag));
}

/**
 * Passes bytes `start` to `end` (inclusive) of a stream through, dropping the rest, for a store
 * that can't start reading at an offset. The source is destroyed when the slice ends, fails or
 * is destroyed (a client that went away), so it never stays open.
 */
export function sliceStream(source: Readable, start: number, end: number): Readable {
  let offset = 0;
  const slice = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      const from = Math.max(start - offset, 0);
      const to = Math.min(end + 1 - offset, chunk.length);
      offset += chunk.length;
      if (to > from) this.push(chunk.subarray(from, to));
      if (offset > end) {
        this.push(null);
        source.unpipe(slice);
        source.destroy();
      }
      done();
    },
    destroy(error, done) {
      source.destroy();
      done(error);
    },
  });
  source.on('error', (error) => slice.destroy(error));
  return source.pipe(slice);
}

/** Headers set for the blob, which a 404 must not carry. */
const BLOB_HEADERS = [
  'content-type',
  'cache-control',
  'content-disposition',
  'content-security-policy',
  'etag',
  'accept-ranges',
  'content-range',
  'content-length',
] as const;

/** The bytes went between the lookup and the read: clears the blob's headers, answers 404. */
function goneBlob(reply: FastifyReply): ServerError {
  for (const name of BLOB_HEADERS) reply.removeHeader(name);
  reply.code(200);
  return new ServerError('not_found', 'Blob not found');
}

/**
 * Sends a blob route's result: headers, then the whole body, one range, 304 or 416. `HEAD` sends
 * the same headers and never reads the body. A result with `openRange` opens only the bytes sent.
 */
export async function sendBlob(
  request: FastifyRequest,
  reply: FastifyReply,
  result: BlobResult,
): Promise<FastifyReply> {
  const bytes = bytesOf(result.body);
  const size = bytes ? bytes.byteLength : result.length;
  const etag = result.etag ?? (bytes ? bytesEtag(bytes) : undefined);
  reply.header('content-type', result.contentType);
  reply.header('cache-control', result.cacheControl ?? 'private, no-cache');
  reply.header('x-content-type-options', 'nosniff');
  if (result.disposition)
    reply.header('content-disposition', contentDisposition(result.disposition));
  if (result.contentSecurityPolicy) {
    reply.header('content-security-policy', result.contentSecurityPolicy);
  }
  if (etag !== undefined) reply.header('etag', etag);
  // Ranges need the size; a stream of unknown length is sent whole.
  if (size !== undefined) reply.header('accept-ranges', BLOB_RANGE_UNIT);

  const release = () => {
    if (result.body instanceof Readable) result.body.destroy();
  };
  if (etag !== undefined && noneMatch(header(request, 'if-none-match'), etag)) {
    release();
    return reply.code(304).send();
  }
  const ifRange = header(request, 'if-range');
  const rangeHeader =
    size !== undefined && (ifRange === undefined || (etag !== undefined && ifRange === etag))
      ? header(request, 'range')
      : undefined;
  const range = size !== undefined ? parseByteRange(rangeHeader, size) : null;
  if (range === 'unsatisfiable') {
    release();
    reply.header('content-range', `${BLOB_RANGE_UNIT} */${size}`);
    reply.removeHeader('content-type');
    reply.removeHeader('content-disposition');
    return reply.code(416).send();
  }
  if (range !== null) {
    reply.code(206);
    reply.header('content-range', `${BLOB_RANGE_UNIT} ${range.start}-${range.end}/${size}`);
    reply.header('content-length', range.end - range.start + 1);
  } else if (size !== undefined) {
    reply.header('content-length', size);
  }
  if (request.method === 'HEAD') {
    release();
    // An empty stream: Fastify keeps the Content-Length set above (an empty payload would be 0).
    return reply.send(Readable.from([]));
  }
  const whole = range ?? (size !== undefined && size > 0 ? { start: 0, end: size - 1 } : null);
  if (bytes) return reply.send(range ? bytes.subarray(range.start, range.end + 1) : bytes);
  if (result.body === undefined) {
    // Only `openRange`: open just the bytes sent (an empty blob sends nothing).
    if (!whole || !result.openRange) return reply.send(Buffer.alloc(0));
    const opened = await result.openRange(whole.start, whole.end);
    if (!opened) throw goneBlob(reply);
    return reply.send(opened);
  }
  if (!range) return reply.send(result.body);
  if (result.openRange) {
    release();
    const opened = await result.openRange(range.start, range.end);
    if (!opened) throw goneBlob(reply);
    return reply.send(opened);
  }
  return reply.send(sliceStream(result.body as Readable, range.start, range.end));
}

function header(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** `Content-Disposition` value: an ASCII fallback plus an RFC 5987 `filename*` for the real name. */
export function contentDisposition(d: NonNullable<BlobResult['disposition']>): string {
  // Strip C0/C1 controls, bidi and other format characters (RTL-override spoofing), path
  // separators and quote/backslash; make it well-formed so encoding cannot throw on a lone
  // surrogate; truncate by code point so a surrogate pair is never split.
  const cleaned = (d.filename ?? '')
    .toWellFormed()
    // eslint-disable-next-line no-control-regex -- stripping control characters is the point
    .replace(/[\u0000-\u001f\u007f-\u009f"\\/]|\p{Cf}/gu, '')
    .trim();
  const name = Array.from(cleaned).slice(0, 255).join('');
  if (!name) return d.type;
  const ascii = name.replace(/[^\x20-\x7e]/g, '_');
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${d.type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
