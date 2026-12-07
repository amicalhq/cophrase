// SPDX-License-Identifier: AGPL-3.0-only

// Test helpers for code that uses the mail module.
import type { SanitizeFn } from './options.ts';

/**
 * A stand-in sanitizer for tests only: it returns the HTML unchanged except for rewriting
 * `src="cid:..."` through `rewriteUrl` and counting (and, when blocked, blanking) remote
 * `<img src="http...">` (through `proxyImage` when allowed and given). It is not a sanitizer and must never serve real mail.
 */
export const passThroughSanitize: SanitizeFn = (html, { rewriteUrl, remoteImages, proxyImage }) => {
  let blocked = 0;
  const out = html.replace(
    /(<img\b[^>]*\bsrc=)(["'])([^"']*)\2/gi,
    (match, head: string, quote: string, url: string) => {
      const rewritten = rewriteUrl(url);
      if (rewritten !== null) return `${head}${quote}${rewritten}${quote}`;
      if (/^https?:/i.test(url) && remoteImages === 'block') {
        blocked += 1;
        return `${head}${quote}${quote} data-blocked-src=${quote}${url}${quote}`;
      }
      if (/^https?:/i.test(url) && proxyImage) {
        const proxied = proxyImage(url.replaceAll('&amp;', '&'));
        return `${head}${quote}${(proxied ?? '').replaceAll('&', '&amp;')}${quote}`;
      }
      return match;
    },
  );
  return { html: out, remoteImages: blocked };
};
