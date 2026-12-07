// SPDX-License-Identifier: AGPL-3.0-only

// Images from the server's blob routes inside message frames. A body (and a quote or signature)
// renders in a sandboxed `srcdoc` frame whose origin is opaque, so the browser treats its image
// requests as cross-site and sends no session cookie (SameSite). Over HTTP the images are
// fetched here, by the page, with the session, and handed to the frame as `data:` URLs (which
// its policy allows). Other transports (the desktop's own scheme) serve them without a cookie
// and keep their URLs.
import { useQuery } from '@tanstack/react-query';
import { mailStore } from './store.ts';

const BLOB_SRC = /(\ssrc\s*=\s*)(["'])(\/v1\/mail\/blobs\/[^"']+)\2/gi;
const BLOB_REF = /(\s(?:src|href)\s*=\s*)(["'])(\/v1\/mail\/blobs\/[^"']+)\2/gi;

/** Blob routes in sanitized HTML are server paths; point them at loadable URLs. */
export function resolveBlobUrls(html: string, blobUrl: (path: string) => string): string {
  return html.replace(
    BLOB_REF,
    (_match, attr: string, quote: string, path: string) =>
      `${attr}${quote}${blobUrl(path.replaceAll('&amp;', '&'))}${quote}`,
  );
}

function isHttp(url: string): boolean {
  return url.startsWith('http://') || url.startsWith('https://');
}

async function dataUrl(response: Response): Promise<string> {
  const type = (response.headers.get('content-type') ?? 'application/octet-stream').split(';')[0];
  const bytes = new Uint8Array(await response.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return `data:${type!.trim()};base64,${btoa(binary)}`;
}

/**
 * `html` with its blob routes resolved for a sandboxed frame: image sources over HTTP become
 * `data:` URLs fetched with the session (one request per distinct image; a failed one keeps its
 * URL), links and other transports' URLs stay loadable URLs.
 */
export async function frameBlobUrls(
  html: string,
  blobUrl: (path: string) => string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const urls = new Set<string>();
  for (const match of html.matchAll(BLOB_SRC)) {
    const url = blobUrl(match[3]!.replaceAll('&amp;', '&'));
    if (isHttp(url)) urls.add(url);
  }
  const inlined = new Map<string, string>();
  await Promise.all(
    [...urls].map(async (url) => {
      try {
        const response = await fetchImpl(url, { credentials: 'include' });
        if (response.ok) inlined.set(url, await dataUrl(response));
      } catch {
        // Kept as a URL: the frame shows a broken image, as it would have.
      }
    }),
  );
  return html.replace(BLOB_REF, (_match, attr: string, quote: string, path: string) => {
    const url = blobUrl(path.replaceAll('&amp;', '&'));
    const isSrc = /src/i.test(attr);
    return `${attr}${quote}${(isSrc ? inlined.get(url) : undefined) ?? url}${quote}`;
  });
}

/** `frameBlobUrls` of `html` for a message frame; null while its images load. */
export function useFrameHtml(html: string | null | undefined): string | null {
  const store = mailStore();
  const query = useQuery({
    queryKey: ['frame-html', html],
    queryFn: () => frameBlobUrls(html!, store.blobUrl),
    enabled: typeof html === 'string' && html.length > 0,
    staleTime: Infinity,
    gcTime: 60_000,
  });
  return query.data ?? null;
}
