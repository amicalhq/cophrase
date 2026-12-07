// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from 'vitest';
import { frameBlobUrls, resolveBlobUrls } from './frame-blobs.ts';

const api = (path: string) => `https://api.example.com${path}`;
const html =
  '<img src="/v1/mail/blobs/messages/m1/cid/a%40b"><img src=\'/v1/mail/blobs/messages/m1/cid/a%40b\'>' +
  '<a href="/v1/mail/blobs/attachments/x1">file</a><img src="https://elsewhere.example/p.png">';

describe('blob routes in message frames', () => {
  it('points every route at the server', () => {
    expect(resolveBlobUrls(html, api)).toContain(
      'href="https://api.example.com/v1/mail/blobs/attachments/x1"',
    );
  });

  it('inlines images fetched with the session, once each, and keeps links as URLs', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } }),
      ),
    );
    const out = await frameBlobUrls(html, api, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://api.example.com/v1/mail/blobs/messages/m1/cid/a%40b',
      { credentials: 'include' },
    );
    expect(out.match(/data:image\/png;base64,AQID/g)).toHaveLength(2);
    expect(out).toContain('href="https://api.example.com/v1/mail/blobs/attachments/x1"');
    expect(out).toContain('src="https://elsewhere.example/p.png"');
  });

  it('keeps the URL of an image that fails, and leaves other schemes alone', async () => {
    const refused = vi.fn(() => Promise.resolve(new Response(null, { status: 401 })));
    expect(await frameBlobUrls(html, api, refused)).toBe(resolveBlobUrls(html, api));
    const scheme = (path: string) => `app://mail${path}`;
    const untouched = vi.fn(() => Promise.reject(new Error('not called')));
    expect(await frameBlobUrls(html, scheme, untouched)).toBe(resolveBlobUrls(html, scheme));
    expect(untouched).not.toHaveBeenCalled();
  });
});
