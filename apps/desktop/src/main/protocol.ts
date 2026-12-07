// SPDX-License-Identifier: AGPL-3.0-only

// The `cophrase://` scheme. `cophrase://app/…` serves the renderer's files in packaged builds;
// every other host proxies to the current backend's `blobs` (`cophrase://demo/blobs/x` →
// `GET /v1/demo/blobs/x`): on the built-in server the body streams in chunks from the utility
// process (blob routes and proxied images alike).
import { net, protocol } from 'electron';
import { extname, join, normalize, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BlobRequest, StreamedBlob } from '../shared/blob-stream.ts';
import { APP_HOST, APP_ORIGIN, blobServerPath, SCHEME } from '../shared/channels.ts';

/** Must run before `app` is ready. */
export function registerSchemePrivileges(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        corsEnabled: true,
        codeCache: true,
      },
    },
  ]);
}

/** Request headers worth forwarding to blob routes. */
const FORWARDED_HEADERS = ['accept', 'range', 'if-none-match', 'if-modified-since'];

function forwardedHeaders(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of FORWARDED_HEADERS) {
    const value = headers.get(name);
    if (value !== null) result[name] = value;
  }
  return result;
}

const notFound = () => new Response('Not found', { status: 404 });

/** Where blob reads go: the embedded server's blob port, or the connected server. */
export interface BlobSource {
  fetch(request: BlobRequest, signal?: AbortSignal): Promise<StreamedBlob>;
}

export function handleScheme(options: {
  /** The current server's blobs (changes when the app connects or signs out). */
  blobs: () => BlobSource | undefined;
  /** Directory of the built renderer, or undefined when it comes from the Vite dev server. */
  rendererDir: string | undefined;
}): void {
  const { blobs, rendererDir } = options;

  async function serveRenderer(url: URL): Promise<Response> {
    if (!rendererDir) return notFound();
    const root = normalize(rendererDir);
    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return notFound();
    }
    const file = normalize(join(root, pathname));
    if (file !== root && !file.startsWith(root + sep)) return notFound();
    // Client-side routes (no extension) get the app shell.
    const target = extname(file) ? file : join(root, 'index.html');
    const response = await net.fetch(pathToFileURL(target).toString());
    return response.ok ? response : notFound();
  }

  protocol.handle(SCHEME, async (request) => {
    const url = new URL(request.url);
    if (url.host === APP_HOST) return serveRenderer(url);
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', { status: 405 });
    }
    const source = blobs();
    if (!source) return new Response('Server unavailable', { status: 502 });
    try {
      const blob = await source.fetch(
        {
          method: request.method,
          path: blobServerPath(url),
          headers: forwardedHeaders(request.headers),
        },
        request.signal,
      );
      const headers = new Headers(blob.headers);
      // Blob hosts differ from the renderer's origin; let it read them with fetch too.
      headers.set('access-control-allow-origin', APP_ORIGIN);
      headers.delete('content-length');
      const status = blob.status;
      const hasBody = request.method === 'GET' && status !== 204 && status !== 304;
      if (!hasBody) void blob.body.cancel();
      return new Response(hasBody ? blob.body : null, { status, headers });
    } catch {
      return new Response('Server unavailable', { status: 502 });
    }
  });
}
