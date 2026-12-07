// SPDX-License-Identifier: AGPL-3.0-only

// The renderer's Content Security Policy, injected at build time (build/index.ts).

export interface RendererPolicyOptions {
  /** The Vite dev server needs inline scripts (React refresh) and its websocket. */
  dev: boolean;
  /** `'sha256-…'` of the inline color-scheme script, for production builds. */
  scriptHash: string;
}

/**
 * Email bodies render in sandboxed `srcdoc` iframes (no scripts, opaque origin) with their
 * own CSP. A srcdoc document also inherits this policy, so this one must allow what bodies
 * legitimately load: `cophrase:` blob routes for inline parts, and `https:` images once the
 * reader chooses "Load images" (the body's own CSP only allows them then). `srcdoc`
 * documents are not fetched, so `frame-src 'none'` does not block them (checked in
 * Chromium) while still refusing any framed URL.
 */
export function rendererPolicy({ dev, scriptHash }: RendererPolicyOptions): string {
  return [
    "default-src 'none'",
    dev ? "script-src 'self' 'unsafe-inline'" : `script-src 'self' ${scriptHash}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: cophrase: https:",
    "media-src 'self' blob: cophrase:",
    "font-src 'self' data:",
    dev ? "connect-src 'self' cophrase: ws://localhost:*" : "connect-src 'self' cophrase:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-src 'none'",
  ].join('; ');
}
