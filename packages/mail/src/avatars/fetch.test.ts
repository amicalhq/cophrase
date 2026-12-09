// SPDX-License-Identifier: AGPL-3.0-only

// The avatar fetcher and the public avatar sources (Gravatar, BIMI, website icons, RDAP) against
// a local HTTP server: an injected resolver plays DNS, an injected dialer connects every pinned
// address to the local server, and TXT and RDAP answers are fakes, so nothing leaves the
// machine. Mirrors the one-click unsubscribe SSRF suite (src/unsubscribe/client.test.ts). The
// lookup service's key and per-address checks are in public/service.test.ts.
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DialTarget, Resolver } from '../net/safe-request.ts';
import { AVATAR_USER_AGENT, createAvatarFetcher } from './fetch.ts';
import { gifBytes, icoBytes, jpegBytes, pngBytes, webpBytes } from './public/fixtures.ts';
import { fetchGravatarByHash, gravatarHash } from './public/gravatar.ts';
import { fetchWebsiteIcon, manifestIcons, pageLinks } from './public/icons.ts';
import { checkRaster, icoPngEntries, rasterInfo } from './public/image.ts';
import { servedType } from './public/images.ts';
import { limitFetcher } from './public/limits.ts';
import { createRdapClient } from './public/rdap.ts';
import { createUpstreamClient } from './public/upstream.ts';
import {
  AVATAR_LIMITS,
  dmarcEnforced,
  fetchBimiLogo,
  fetchGravatar,
  gravatarUrl,
  parseBimi,
  safeSvg,
  sniffRaster,
  type TxtLookup,
} from './sources.ts';

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

/** CI sets TIMING_SCALE: a shared CI runner is several times slower than a developer machine. */
const TIMING_SCALE = Number(process.env.TIMING_SCALE) || 1;
const PUBLIC = '93.184.215.14';
const PNG = pngBytes(128, 128);
const SVG = Buffer.from(
  '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 10 10"><title>Brand</title><defs><linearGradient id="g"/></defs><rect width="10" height="10" fill="url(#g)"/><use xlink:href="#g"/></svg>',
);

let port = 0;
let handler: Handler = (_req, res) => res.writeHead(200, { 'content-type': 'image/png' }).end(PNG);
const requests: {
  host: string | undefined;
  path: string;
  method: string;
  headers: IncomingMessage['headers'];
}[] = [];
const server = createServer((request, response) => {
  requests.push({
    host: request.headers.host,
    path: request.url ?? '',
    method: request.method ?? '',
    headers: request.headers,
  });
  handler(request, response);
});

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

let dialed: DialTarget[] = [];
let resolutions: string[] = [];
beforeEach(() => {
  requests.length = 0;
  dialed = [];
  resolutions = [];
  handler = (_req, res) => res.writeHead(200, { 'content-type': 'image/png' }).end(PNG);
});

const dial = (target: DialTarget) =>
  new Promise<Socket>((resolve, reject) => {
    dialed.push(target);
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });

function dns(table: Record<string, string[] | (() => string[])>): Resolver {
  return (hostname) => {
    resolutions.push(hostname);
    const entry = table[hostname];
    const addresses = typeof entry === 'function' ? entry() : (entry ?? []);
    return Promise.resolve(
      addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
    );
  };
}

const fetcherFor = (resolve: Resolver, timeoutMs?: number) =>
  createAvatarFetcher({ resolve, dial, ...(timeoutMs ? { timeoutMs } : {}) });
const get = (url: string, resolve: Resolver, maxBytes = 1024) =>
  fetcherFor(resolve)(url, { maxBytes, accept: 'image/png' });

describe('avatar fetcher: SSRF', () => {
  it('GETs from the pinned public address without cookies, referrer or credentials', async () => {
    const r = await get('https://img.example.com/a.png?s=1', dns({ 'img.example.com': [PUBLIC] }));
    expect(r).toMatchObject({ ok: true, status: 200, contentType: 'image/png' });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: 'GET',
      path: '/a.png?s=1',
      host: 'img.example.com',
    });
    expect(requests[0]!.headers.cookie).toBeUndefined();
    expect(requests[0]!.headers.referer).toBeUndefined();
    expect(requests[0]!.headers.authorization).toBeUndefined();
    expect(dialed.map((d) => [d.address, d.port, d.servername])).toEqual([
      [PUBLIC, 443, 'img.example.com'],
    ]);
  });

  it.each([
    ['loopback', '127.0.0.1'],
    ['private 10/8', '10.1.2.3'],
    ['private 192.168/16', '192.168.1.10'],
    ['link-local metadata', '169.254.169.254'],
    ['CGNAT', '100.100.100.200'],
    ['IPv6 loopback', '::1'],
    ['IPv6 ULA metadata', 'fd00:ec2::254'],
    ['IPv4-mapped IPv6', '::ffff:127.0.0.1'],
    ['NAT64', '64:ff9b::7f00:1'],
  ])('refuses a host resolving to %s', async (_name, address) => {
    const r = await get('https://evil.example.com/a.png', dns({ 'evil.example.com': [address] }));
    expect(r).toEqual({ ok: false, code: 'blocked_address' });
    expect(dialed).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });

  it('refuses a host with one private address among public ones', async () => {
    const r = await get(
      'https://mixed.example.com/',
      dns({ 'mixed.example.com': [PUBLIC, '10.0.0.5'] }),
    );
    expect(r).toEqual({ ok: false, code: 'blocked_address' });
  });

  it('resolves once per hop and connects only to the checked address (DNS rebinding)', async () => {
    let calls = 0;
    const r = await get(
      'https://rebind.example.com/',
      dns({ 'rebind.example.com': () => (calls++ === 0 ? [PUBLIC] : ['127.0.0.1']) }),
    );
    expect(r).toMatchObject({ ok: true, status: 200 });
    expect(resolutions).toEqual(['rebind.example.com']);
    expect(dialed.map((d) => d.address)).toEqual([PUBLIC]);
  });

  it.each([
    ['http', 'http://img.example.com/a', 'not_https'],
    ['another port', 'https://img.example.com:8443/a', 'port'],
    ['an IPv4 literal', 'https://127.0.0.1/a', 'ip_literal'],
    ['an IPv6 literal', 'https://[::1]/a', 'ip_literal'],
    ['a numeric host', 'https://2130706433/a', 'ip_literal'],
    ['credentials', 'https://u:p@img.example.com/a', 'credentials'],
    ['localhost', 'https://localhost/a', 'ip_literal'],
    ['a .internal name', 'https://metadata.google.internal/a', 'ip_literal'],
    ['a data URL', 'data:image/png;base64,AAAA', 'not_https'],
  ])('refuses %s before any lookup', async (_name, url, code) => {
    const r = await get(url, dns({ 'img.example.com': [PUBLIC] }));
    expect(r).toEqual({ ok: false, code });
    expect(resolutions).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });

  it.each([301, 302, 303, 307, 308])(
    'follows a %s redirect to a public https host, re-checked',
    async (status) => {
      handler = (req, res) => {
        if (req.headers.host === 'img.example.com')
          res.writeHead(status, { location: 'https://cdn.example.com/b.png' }).end();
        else res.writeHead(200, { 'content-type': 'image/png' }).end(PNG);
      };
      const r = await get(
        'https://img.example.com/a.png',
        dns({ 'img.example.com': [PUBLIC], 'cdn.example.com': [PUBLIC] }),
      );
      expect(r).toMatchObject({ ok: true, status: 200 });
      expect(requests.map((q) => q.host)).toEqual(['img.example.com', 'cdn.example.com']);
      expect(resolutions).toEqual(['img.example.com', 'cdn.example.com']);
    },
  );

  it.each([
    ['a private address', 'https://internal.example.com/x', 'blocked_address'],
    ['http', 'http://cdn.example.com/x', 'not_https'],
    ['an IP literal', 'https://169.254.169.254/latest/meta-data', 'ip_literal'],
    ['localhost', 'https://localhost:443/x', 'ip_literal'],
    ['another port', 'https://cdn.example.com:8080/x', 'port'],
  ])('refuses a redirect to %s', async (_name, location, code) => {
    handler = (_req, res) => res.writeHead(302, { location }).end();
    const r = await get(
      'https://img.example.com/a.png',
      dns({
        'img.example.com': [PUBLIC],
        'internal.example.com': ['10.0.0.1'],
        'cdn.example.com': [PUBLIC],
      }),
    );
    expect(r).toEqual({ ok: false, code });
    expect(requests).toHaveLength(1);
  });

  it('stops after 3 redirects', async () => {
    handler = (req, res) =>
      res.writeHead(302, { location: `https://img.example.com${req.url}x` }).end();
    const r = await get('https://img.example.com/a', dns({ 'img.example.com': [PUBLIC] }));
    expect(r).toEqual({ ok: false, code: 'redirect_limit' });
    expect(requests).toHaveLength(4);
  });

  it('refuses an oversized body, declared or streamed', async () => {
    handler = (_req, res) =>
      res
        .writeHead(200, { 'content-type': 'image/png', 'content-length': '5000' })
        .end(Buffer.alloc(5000));
    expect(await get('https://img.example.com/a', dns({ 'img.example.com': [PUBLIC] }))).toEqual({
      ok: false,
      code: 'too_large',
    });
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.write(Buffer.alloc(800));
      res.end(Buffer.alloc(800));
    };
    expect(await get('https://img.example.com/a', dns({ 'img.example.com': [PUBLIC] }))).toEqual({
      ok: false,
      code: 'too_large',
    });
  });

  it('gives up at the deadline', async () => {
    handler = () => {}; // never answers
    const r = await fetcherFor(dns({ 'slow.example.com': [PUBLIC] }), 200)(
      'https://slow.example.com/',
      {
        maxBytes: 10,
        accept: '*/*',
      },
    );
    expect(r).toEqual({ ok: false, code: 'timeout' });
  });
});

describe('Gravatar', () => {
  const resolve = dns({ 'gravatar.com': [PUBLIC] });

  it('asks by SHA-256 of the normalised address with d=404', () => {
    const hash = createHash('sha256').update('ada@example.com').digest('hex');
    expect(gravatarUrl('  Ada@Example.COM ')).toBe(
      `https://gravatar.com/avatar/${hash}?s=128&d=404&r=g`,
    );
  });

  it('returns the image when it sniffs as a raster', async () => {
    const r = await fetchGravatar(fetcherFor(resolve), 'ada@example.com');
    expect(r).toMatchObject({ kind: 'image', image: { mimeType: 'image/png' } });
    expect(requests[0]!.path).toMatch(/^\/avatar\/[0-9a-f]{64}\?s=128&d=404&r=g$/);
  });

  it('a 404 is a cacheable miss', async () => {
    handler = (_req, res) => res.writeHead(404).end();
    expect(await fetchGravatar(fetcherFor(resolve), 'ada@example.com')).toEqual({ kind: 'none' });
  });

  it.each([
    ['HTML', 'text/html', Buffer.from('<html><script>x</script></html>')],
    ['SVG', 'image/svg+xml', SVG],
    ['a lying content type', 'image/png', Buffer.from('GIF? no: plain text')],
    ['an animated PNG', 'image/png', pngBytes(128, 128, { animated: true })],
    ['an animated GIF', 'image/gif', gifBytes(128, 128, 2)],
    ['an animated WebP', 'image/webp', webpBytes(128, 128, { animated: true })],
    ['a tiny image', 'image/png', pngBytes(16, 16)],
    ['a huge image', 'image/png', pngBytes(4096, 4096)],
  ])('shows nothing for a refused picture (%s)', async (_name, type, body) => {
    handler = (_req, res) => res.writeHead(200, { 'content-type': type }).end(body);
    expect(await fetchGravatar(fetcherFor(resolve), 'ada@example.com')).toEqual({ kind: 'none' });
  });

  it('refuses an oversized image without keeping it', async () => {
    handler = (_req, res) =>
      res
        .writeHead(200, { 'content-type': 'image/png' })
        .end(Buffer.concat([PNG, Buffer.alloc(AVATAR_LIMITS.maxImageBytes)]));
    expect(await fetchGravatar(fetcherFor(resolve), 'ada@example.com')).toEqual({ kind: 'none' });
  });

  it('asks by key hash with a generic user agent', async () => {
    const hash = gravatarHash('ada@example.com');
    const r = await fetchGravatarByHash(fetcherFor(resolve), hash);
    expect(r.kind).toBe('image');
    expect(requests[0]!.path).toBe(`/avatar/${hash}?s=128&d=404&r=g`);
    expect(requests[0]!.headers['user-agent']).toBe(AVATAR_USER_AGENT);
    expect(await fetchGravatarByHash(fetcherFor(resolve), 'not-a-hash')).toEqual({ kind: 'none' });
    expect(requests).toHaveLength(1);
  });

  it('a network failure is an error (retried), not a miss', async () => {
    const r = await fetchGravatarByHash(
      fetcherFor(dns({ 'gravatar.com': ['10.0.0.1'] })),
      gravatarHash('ada@example.com'),
    );
    expect(r).toEqual({ kind: 'error', code: 'blocked_address' });
  });

  it('sniffs PNG, JPEG, GIF and WebP only', () => {
    expect(sniffRaster(PNG)).toBe('image/png');
    expect(sniffRaster(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(sniffRaster(Buffer.from('GIF89a'))).toBe('image/gif');
    expect(sniffRaster(Buffer.from('RIFF\0\0\0\0WEBPVP8 '))).toBe('image/webp');
    expect(sniffRaster(SVG)).toBeNull();
  });
});

describe('BIMI', () => {
  const records: Record<string, string[]> = {
    'default._bimi.brand.example': ['v=BIMI1; l=https://logos.example.com/brand.svg; a='],
    '_dmarc.brand.example': ['v=DMARC1; p=reject; rua=mailto:d@brand.example'],
  };
  const txt =
    (table: Record<string, string[]>): TxtLookup =>
    (name) =>
      Promise.resolve(table[name] ?? []);
  const resolve = dns({ 'logos.example.com': [PUBLIC], 'internal.example.com': ['10.0.0.9'] });
  const svgHandler: Handler = (_req, res) =>
    res.writeHead(200, { 'content-type': 'image/svg+xml' }).end(SVG);

  it('fetches the logo of a domain with an enforced DMARC policy', async () => {
    handler = svgHandler;
    const r = await fetchBimiLogo(fetcherFor(resolve), txt(records), 'brand.example');
    expect(r).toMatchObject({ kind: 'image', image: { mimeType: 'image/svg+xml' } });
    expect(requests.map((q) => [q.host, q.path])).toEqual([['logos.example.com', '/brand.svg']]);
  });

  it('falls back to the parent domain', async () => {
    handler = svgHandler;
    const r = await fetchBimiLogo(fetcherFor(resolve), txt(records), 'mail.brand.example');
    expect(r.kind).toBe('image');
  });

  it("honours the parent's subdomain policy (sp=) for a subdomain", async () => {
    handler = svgHandler;
    const lax = { ...records, '_dmarc.brand.example': ['v=DMARC1; p=reject; sp=none'] };
    expect(await fetchBimiLogo(fetcherFor(resolve), txt(lax), 'mail.brand.example')).toEqual({
      kind: 'none',
    });
    // The domain itself still uses p=.
    expect((await fetchBimiLogo(fetcherFor(resolve), txt(lax), 'brand.example')).kind).toBe(
      'image',
    );
    const strict = { ...records, '_dmarc.brand.example': ['v=DMARC1; p=none; sp=quarantine'] };
    expect((await fetchBimiLogo(fetcherFor(resolve), txt(strict), 'mail.brand.example')).kind).toBe(
      'image',
    );
  });

  it.each([
    ['no record', {}],
    ['a declined record', { ...records, 'default._bimi.brand.example': ['v=BIMI1; l=;'] }],
    [
      'an http logo',
      { ...records, 'default._bimi.brand.example': ['v=BIMI1; l=http://logos.example.com/b.svg'] },
    ],
    [
      'two records',
      {
        ...records,
        'default._bimi.brand.example': [
          'v=BIMI1; l=https://a.example/x.svg',
          'v=BIMI1; l=https://b.example/y.svg',
        ],
      },
    ],
    ['no DMARC', { 'default._bimi.brand.example': records['default._bimi.brand.example']! }],
    ['DMARC p=none', { ...records, '_dmarc.brand.example': ['v=DMARC1; p=none'] }],
    [
      'DMARC pct below 100',
      { ...records, '_dmarc.brand.example': ['v=DMARC1; p=quarantine; pct=50'] },
    ],
  ])('makes no request with %s', async (_name, table) => {
    const r = await fetchBimiLogo(fetcherFor(resolve), txt(table), 'brand.example');
    expect(r).toEqual({ kind: 'none' });
    expect(requests).toHaveLength(0);
  });

  it('refuses a logo on a private host', async () => {
    const table = {
      ...records,
      'default._bimi.brand.example': ['v=BIMI1; l=https://internal.example.com/x.svg'],
    };
    const r = await fetchBimiLogo(fetcherFor(resolve), txt(table), 'brand.example');
    expect(r).toEqual({ kind: 'error', code: 'blocked_address' });
    expect(dialed).toHaveLength(0);
  });

  it('refuses a redirect to a private host', async () => {
    handler = (_req, res) =>
      res.writeHead(302, { location: 'https://internal.example.com/x.svg' }).end();
    const r = await fetchBimiLogo(fetcherFor(resolve), txt(records), 'brand.example');
    expect(r).toEqual({ kind: 'error', code: 'blocked_address' });
  });

  it.each([
    ['PNG bytes', 'image/png', PNG],
    ['HTML', 'text/html', Buffer.from('<html></html>')],
    [
      'SVG with a script',
      'image/svg+xml',
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
    ],
    ['SVG with an event handler', 'image/svg+xml', Buffer.from('<svg onload="alert(1)"></svg>')],
    [
      'SVG with foreign content',
      'image/svg+xml',
      Buffer.from('<svg><foreignObject><iframe/></foreignObject></svg>'),
    ],
    [
      'SVG with an external image',
      'image/svg+xml',
      Buffer.from('<svg><image href="https://t.example/x.png"/></svg>'),
    ],
    [
      'SVG with an external reference',
      'image/svg+xml',
      Buffer.from('<svg><use xlink:href="https://t.example/x.svg#a"/></svg>'),
    ],
    [
      'SVG with entities',
      'image/svg+xml',
      Buffer.from('<!DOCTYPE svg [<!ENTITY x "y">]><svg>&x;</svg>'),
    ],
    [
      'SVG with a style block',
      'image/svg+xml',
      Buffer.from('<svg><style>@import url(https://t.example/x.css)</style></svg>'),
    ],
    [
      'SVG with a CSS url',
      'image/svg+xml',
      Buffer.from('<svg><rect style="fill:url(https://t.example/p)"/></svg>'),
    ],
    [
      'SVG with a link',
      'image/svg+xml',
      Buffer.from('<svg><a href="javascript:alert(1)"><rect/></a></svg>'),
    ],
    [
      'SVG with a namespaced XHTML script',
      'image/svg+xml',
      Buffer.from(
        '<svg xmlns:h="http://www.w3.org/1999/xhtml"><h:script>alert(1)</h:script></svg>',
      ),
    ],
    [
      'SVG with a namespaced attribute',
      'image/svg+xml',
      Buffer.from('<svg><rect ev:event="x"/></svg>'),
    ],
    ['SVG with CDATA', 'image/svg+xml', Buffer.from('<svg><text><![CDATA[<x>]]></text></svg>')],
    [
      'SVG with a processing instruction',
      'image/svg+xml',
      Buffer.from('<svg><?php x ?><rect/></svg>'),
    ],
    [
      'SVG with an unknown element',
      'image/svg+xml',
      Buffer.from('<svg><animate attributeName="href"/></svg>'),
    ],
    [
      'SVG with a stray angle bracket',
      'image/svg+xml',
      Buffer.from('<svg><rect/><<script>x</svg>'),
    ],
    [
      'SVG with an angle bracket in a quoted value',
      'image/svg+xml',
      Buffer.from('<svg><rect title="a>b" x="1"/></svg>'),
    ],
    [
      'SVG with a character reference',
      'image/svg+xml',
      Buffer.from('<svg><rect style="fill:u&#114;l(https://t.example/p)"/></svg>'),
    ],
    [
      'SVG with a CSS escape',
      'image/svg+xml',
      Buffer.from('<svg><rect style="fill:\\75 rl(https://t.example/p)"/></svg>'),
    ],
  ])('refuses a non-SVG or unsafe SVG response (%s)', async (_name, type, body) => {
    handler = (_req, res) => res.writeHead(200, { 'content-type': type }).end(body);
    expect(await fetchBimiLogo(fetcherFor(resolve), txt(records), 'brand.example')).toEqual({
      kind: 'error',
      code: 'not_svg',
    });
  });

  it('refuses an oversized SVG', async () => {
    handler = (_req, res) =>
      res
        .writeHead(200, { 'content-type': 'image/svg+xml' })
        .end(Buffer.alloc(AVATAR_LIMITS.maxSvgBytes + 1, 0x20));
    expect(await fetchBimiLogo(fetcherFor(resolve), txt(records), 'brand.example')).toEqual({
      kind: 'error',
      code: 'too_large',
    });
  });

  it('parses records strictly', () => {
    expect(parseBimi('v=BIMI1; l=https://a.example/x.svg')).toBe('https://a.example/x.svg');
    expect(parseBimi('v=BIMI1; l=')).toBeNull();
    expect(parseBimi('v=BIMI2; l=https://a.example/x.svg')).toBeNull();
    expect(parseBimi('v=BIMI1; l=https://a.example/x.svg,https://b.example/y.svg')).toBeNull();
    expect(dmarcEnforced('v=DMARC1; p=quarantine')).toBe(true);
    expect(dmarcEnforced('v=DMARC1; p=reject; pct=100')).toBe(true);
    expect(dmarcEnforced('v=DMARC1; p=none')).toBe(false);
    expect(safeSvg(SVG)).toBe(true);
  });
});

describe('image checks', () => {
  it.each([
    ['PNG', pngBytes(64, 48), 'image/png', 64, 48],
    ['JPEG', jpegBytes(120, 100), 'image/jpeg', 120, 100],
    ['GIF', gifBytes(40, 50), 'image/gif', 40, 50],
    ['WebP', webpBytes(256, 128), 'image/webp', 256, 128],
  ])('reads %s header dimensions', (_name, bytes, type, width, height) => {
    expect(rasterInfo(bytes)).toEqual({ type, width, height, animated: false });
    expect(checkRaster(bytes)).toMatchObject({ ok: true });
  });

  it.each([
    ['an APNG', pngBytes(64, 64, { animated: true }), 'animated'],
    ['an animated GIF', gifBytes(64, 64, 3), 'animated'],
    ['an animated WebP', webpBytes(64, 64, { animated: true }), 'animated'],
    ['under 32 px', pngBytes(31, 64), 'too_small'],
    ['over 1024 px', jpegBytes(1025, 100), 'too_big'],
    ['over 256 KB', Buffer.concat([pngBytes(64, 64), Buffer.alloc(256 * 1024)]), 'too_large'],
    ['SVG', SVG, 'not_image'],
    ['a truncated PNG', pngBytes(64, 64).subarray(0, 20), 'not_image'],
  ])('refuses %s', (_name, bytes, reason) => {
    expect(checkRaster(bytes)).toEqual({ ok: false, reason });
  });

  it('keeps a website icon floor of 48 px', () => {
    expect(checkRaster(pngBytes(32, 32), { minSide: 48 })).toEqual({
      ok: false,
      reason: 'too_small',
    });
  });

  it('takes only the PNG entries of an ICO, largest first, unchanged', () => {
    const small = pngBytes(16, 16);
    const large = pngBytes(64, 64);
    const bmp = Buffer.concat([Buffer.from([40, 0, 0, 0]), Buffer.alloc(60)]);
    const entries = icoPngEntries(icoBytes([small, bmp, large]));
    expect(entries).toHaveLength(2);
    expect(Buffer.from(entries[0]!).equals(large)).toBe(true);
    expect(Buffer.from(entries[1]!).equals(small)).toBe(true);
    expect(icoPngEntries(icoBytes([bmp]))).toEqual([]);
  });
});

describe('website icons', () => {
  const resolve = dns({
    'brand.example': [PUBLIC],
    'www.brand.example': [PUBLIC],
    'static.brand.example': [PUBLIC],
    'cdn.other.example': [PUBLIC],
    'internal.brand.example': ['10.0.0.9'],
  });
  const routes =
    (table: Record<string, (res: ServerResponse) => void>): Handler =>
    (req, res) => {
      const route = table[`${req.headers.host}${req.url}`];
      if (route) route(res);
      else res.writeHead(404).end();
    };

  it('reads apple-touch-icon, manifest and icon links, skipping SVG and small icons', () => {
    const links = pageLinks(
      `<html><head>
        <link rel="icon" href="/favicon-16.png" sizes="16x16">
        <link rel="icon" type="image/svg+xml" href="/logo.svg">
        <link rel="icon" href="/favicon-96.png" sizes="96x96">
        <link rel="apple-touch-icon" href="/touch.png">
        <link rel="manifest" href="/site.webmanifest">
      </head></html>`,
      'https://www.brand.example/',
    );
    expect(links.apple).toEqual([{ url: 'https://www.brand.example/touch.png', size: 180 }]);
    expect(links.icons.map((i) => i.url)).toEqual([
      'https://www.brand.example/favicon-96.png',
      'https://www.brand.example/favicon-16.png',
    ]);
    expect(links.manifest).toBe('https://www.brand.example/site.webmanifest');
    expect(
      manifestIcons(
        JSON.stringify({
          icons: [
            { src: 'i/192.png', sizes: '192x192' },
            { src: 'i/mono.png', sizes: '512x512', purpose: 'monochrome' },
            { src: 'i/logo.svg', sizes: 'any' },
          ],
        }),
        'https://www.brand.example/site.webmanifest',
      ),
    ).toEqual([{ url: 'https://www.brand.example/i/192.png', size: 192 }]);
  });

  it('fetches the apple-touch-icon of the org domain home page', async () => {
    const icon = pngBytes(180, 180);
    handler = routes({
      'brand.example/': (res) =>
        res.writeHead(301, { location: 'https://www.brand.example/' }).end(),
      'www.brand.example/': (res) =>
        res
          .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          .end('<link rel="apple-touch-icon" href="https://static.brand.example/t.png">'),
      'static.brand.example/t.png': (res) =>
        res.writeHead(200, { 'content-type': 'image/png' }).end(icon),
    });
    const r = await fetchWebsiteIcon(fetcherFor(resolve), 'brand.example');
    expect(r).toMatchObject({ kind: 'image', image: { mimeType: 'image/png' } });
    expect(requests.map((q) => `${q.host}${q.path}`)).toEqual([
      'brand.example/',
      'www.brand.example/',
      'static.brand.example/t.png',
    ]);
    expect(requests.every((q) => q.headers['user-agent'] === AVATAR_USER_AGENT)).toBe(true);
  });

  it('reads at most 128 KB of the page', async () => {
    const filler = 'x'.repeat(140 * 1024);
    handler = routes({
      'brand.example/': (res) =>
        res
          .writeHead(200, { 'content-type': 'text/html' })
          .end(`<html>${filler}<link rel="apple-touch-icon" href="/late.png">`),
      'brand.example/favicon.ico': (res) =>
        res.writeHead(200, { 'content-type': 'image/x-icon' }).end(icoBytes([pngBytes(64, 64)])),
    });
    const r = await fetchWebsiteIcon(fetcherFor(resolve), 'brand.example');
    expect(r).toMatchObject({ kind: 'image', image: { mimeType: 'image/png' } });
    expect(requests.map((q) => q.path)).not.toContain('/late.png');
  });

  it('falls back to /apple-touch-icon.png, then the PNG entries of /favicon.ico', async () => {
    const entry = pngBytes(64, 64);
    handler = routes({
      'brand.example/': (res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<p>hi'),
      'brand.example/favicon.ico': (res) =>
        res
          .writeHead(200, { 'content-type': 'image/x-icon' })
          .end(icoBytes([pngBytes(16, 16), entry])),
    });
    const r = await fetchWebsiteIcon(fetcherFor(resolve), 'brand.example');
    expect(r).toMatchObject({ kind: 'image' });
    expect(Buffer.from((r as { image: { bytes: Uint8Array } }).image.bytes).equals(entry)).toBe(
      true,
    );
    expect(requests.map((q) => q.path)).toEqual(['/', '/apple-touch-icon.png', '/favicon.ico']);
  });

  it('follows icon links the page declares to a CDN, but guessed paths stay on the org domain', async () => {
    const icon = pngBytes(180, 180);
    handler = routes({
      'brand.example/': (res) =>
        res
          .writeHead(200, { 'content-type': 'text/html' })
          .end('<link rel="icon" href="https://cdn.other.example/i.png">'),
      'cdn.other.example/i.png': (res) =>
        res.writeHead(200, { 'content-type': 'image/png' }).end(icon),
    });
    const r = await fetchWebsiteIcon(fetcherFor(resolve), 'brand.example');
    expect(r).toMatchObject({ kind: 'image', square: true });
    expect(requests.map((q) => `${q.host}${q.path}`)).toEqual([
      'brand.example/',
      'cdn.other.example/i.png',
    ]);
  });

  it('never leaves the org domain for guessed paths, nor reaches private addresses', async () => {
    handler = routes({
      'brand.example/': (res) =>
        res
          .writeHead(200, { 'content-type': 'text/html' })
          .end('<link rel="apple-touch-icon" href="https://internal.brand.example/t.png">'),
      'brand.example/apple-touch-icon.png': (res) =>
        res.writeHead(302, { location: 'https://cdn.other.example/t.png' }).end(),
      'brand.example/favicon.ico': (res) =>
        res.writeHead(302, { location: 'https://internal.brand.example/f.ico' }).end(),
    });
    const r = await fetchWebsiteIcon(fetcherFor(resolve), 'brand.example');
    expect(r).toEqual({ kind: 'none' });
    expect(requests.map((q) => q.host)).not.toContain('cdn.other.example');
    expect(dialed.map((d) => d.address)).not.toContain('10.0.0.9');
  });

  it('prefers a square icon, and the size nearest 180 px, over the first one found', async () => {
    const wide = pngBytes(300, 100);
    const small = pngBytes(64, 64);
    const ideal = pngBytes(192, 192);
    handler = routes({
      'brand.example/': (res) =>
        res
          .writeHead(200, { 'content-type': 'text/html' })
          .end(
            '<link rel="icon" href="/wide.png"><link rel="icon" href="/small.png">' +
              '<link rel="icon" href="/ideal.png">',
          ),
      'brand.example/wide.png': (res) =>
        res.writeHead(200, { 'content-type': 'image/png' }).end(wide),
      'brand.example/small.png': (res) =>
        res.writeHead(200, { 'content-type': 'image/png' }).end(small),
      'brand.example/ideal.png': (res) =>
        res.writeHead(200, { 'content-type': 'image/png' }).end(ideal),
    });
    const r = await fetchWebsiteIcon(fetcherFor(resolve), 'brand.example');
    expect(r).toMatchObject({ kind: 'image', square: true });
    expect(Buffer.from((r as { image: { bytes: Uint8Array } }).image.bytes).equals(ideal)).toBe(
      true,
    );
    // A good square icon ends the search.
    expect(requests.map((q) => q.path)).not.toContain('/apple-touch-icon.png');
  });

  it('reports a non-square icon when nothing square is offered', async () => {
    handler = routes({
      'brand.example/apple-touch-icon.png': (res) =>
        res.writeHead(200, { 'content-type': 'image/png' }).end(pngBytes(670, 740)),
    });
    expect(await fetchWebsiteIcon(fetcherFor(resolve), 'brand.example')).toMatchObject({
      kind: 'image',
      square: false,
    });
  });

  it.each([
    ['an animated PNG', pngBytes(180, 180, { animated: true })],
    ['an icon under 48 px', pngBytes(32, 32)],
    ['an oversized icon', Buffer.concat([pngBytes(180, 180), Buffer.alloc(256 * 1024)])],
  ])('refuses %s', async (_name, body) => {
    handler = routes({
      'brand.example/apple-touch-icon.png': (res) =>
        res.writeHead(200, { 'content-type': 'image/png' }).end(body),
    });
    expect(await fetchWebsiteIcon(fetcherFor(resolve), 'brand.example')).toEqual({ kind: 'none' });
  });

  it('is an error only when nothing answered', async () => {
    const r = await fetchWebsiteIcon(
      fetcherFor(dns({ 'brand.example': ['127.0.0.1'] })),
      'brand.example',
    );
    expect(r).toEqual({ kind: 'error', code: 'blocked_address' });
    expect(requests).toHaveLength(0);
  });
});

describe('RDAP domain age', () => {
  const BOOTSTRAP = JSON.stringify({
    services: [
      [['example'], ['https://rdap.registry.example/']],
      [['test'], ['https://internal.registry.example/rdap']],
    ],
  });
  const resolve = dns({
    'data.iana.org': [PUBLIC],
    'rdap.registry.example': [PUBLIC],
    'internal.registry.example': ['192.168.0.2'],
  });
  const rdapHandler =
    (domains: Record<string, string | null>): Handler =>
    (req, res) => {
      if (req.headers.host === 'data.iana.org') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(BOOTSTRAP);
        return;
      }
      const name = decodeURIComponent((req.url ?? '').replace(/^\/domain\//, ''));
      const date = domains[name];
      if (date === undefined) {
        res.writeHead(404).end();
        return;
      }
      const events = date ? [{ eventAction: 'registration', eventDate: date }] : [];
      res
        .writeHead(200, { 'content-type': 'application/rdap+json' })
        .end(JSON.stringify({ events }));
    };

  it('dates a domain from its registry, through the bootstrap file (cached)', async () => {
    handler = rdapHandler({ 'brand.example': '2001-02-03T00:00:00Z', 'quiet.example': null });
    const client = createRdapClient({ fetcher: fetcherFor(resolve) });
    expect(await client.age('brand.example')).toEqual({
      kind: 'dated',
      registeredAt: new Date('2001-02-03T00:00:00Z'),
    });
    expect(await client.age('quiet.example')).toEqual({ kind: 'unknown' });
    expect(await client.age('gone.example')).toEqual({ kind: 'none' });
    expect(requests.filter((q) => q.host === 'data.iana.org')).toHaveLength(1);
  });

  it('a registry without RDAP is unknown, without a request to it', async () => {
    handler = rdapHandler({});
    const client = createRdapClient({ fetcher: fetcherFor(resolve) });
    expect(await client.age('brand.invalid')).toEqual({ kind: 'unknown' });
    expect(requests.map((q) => q.host)).toEqual(['data.iana.org']);
  });

  it('refuses a registry on a private address', async () => {
    handler = rdapHandler({});
    const client = createRdapClient({ fetcher: fetcherFor(resolve) });
    expect(await client.age('brand.test')).toEqual({ kind: 'error', code: 'blocked_address' });
  });
});

describe('upstream images', () => {
  const image = pngBytes(128, 128);
  const sha = createHash('sha256').update(image).digest('hex');
  const resolve = dns({
    'avatars.upstream.example': [PUBLIC],
    'evil.example': [PUBLIC],
    'inside.upstream.example': ['10.1.1.1'],
  });
  const client = (imageBase?: string) =>
    createUpstreamClient({
      url: 'https://api.upstream.example',
      imageBase: imageBase ?? 'https://avatars.upstream.example/',
      fetcher: fetcherFor(resolve),
      fetch: () => Promise.reject(new Error('not used')),
    });
  const found = (url: string, hash = sha) =>
    ({
      status: 'found',
      image: hash,
      url,
      kind: 'gravatar',
      mimeType: 'image/png',
    }) as const;

  it('downloads exactly <image base><sha256> through the SSRF-safe fetcher', async () => {
    handler = (_req, res) => res.writeHead(200, { 'content-type': 'image/png' }).end(image);
    const r = await client().image(found(`https://avatars.upstream.example/${sha}`));
    expect(r).toMatchObject({ ok: true });
    expect(requests.map((q) => `${q.host}${q.path}`)).toEqual([`avatars.upstream.example/${sha}`]);
    expect(dialed.map((d) => d.address)).toEqual([PUBLIC]);
  });

  it.each([
    ['a foreign origin', `https://evil.example/${sha}`],
    ['a path mismatch', `https://avatars.upstream.example/other/${sha}`],
    ['http', `http://avatars.upstream.example/${sha}`],
    ['a query', `https://avatars.upstream.example/${sha}?x=1`],
  ])('refuses %s without a request', async (_name, url) => {
    expect(await client().image(found(url))).toEqual({ ok: false, code: 'upstream_url' });
    expect(requests).toHaveLength(0);
  });

  it('refuses bytes that do not hash to the answer', async () => {
    handler = (_req, res) =>
      res.writeHead(200, { 'content-type': 'image/png' }).end(pngBytes(64, 64));
    const r = await client().image(found(`https://avatars.upstream.example/${sha}`));
    expect(r).toEqual({ ok: false, code: 'upstream_mismatch' });
  });

  it('refuses an http image base and a private image host', async () => {
    const http = await client('http://avatars.upstream.example/').image(
      found(`http://avatars.upstream.example/${sha}`),
    );
    expect(http).toEqual({ ok: false, code: 'upstream_url' });
    const inside = await client('https://inside.upstream.example/').image(
      found(`https://inside.upstream.example/${sha}`),
    );
    expect(inside).toEqual({ ok: false, code: 'blocked_address' });
    expect(requests).toHaveLength(0);
  });
});

describe('fetch limits', () => {
  it('runs at most one request per host and four at once', async () => {
    let active = 0;
    let peak = 0;
    const perHost = new Map<string, number>();
    let hostPeak = 0;
    const slow = limitFetcher(async (url) => {
      const host = new URL(url).hostname;
      active += 1;
      perHost.set(host, (perHost.get(host) ?? 0) + 1);
      peak = Math.max(peak, active);
      hostPeak = Math.max(hostPeak, perHost.get(host)!);
      await new Promise((done) => setTimeout(done, 5));
      active -= 1;
      perHost.set(host, perHost.get(host)! - 1);
      return { ok: false, code: 'network' };
    });
    await Promise.all(
      Array.from({ length: 24 }, (_, i) =>
        slow(`https://h${i % 6}.example.com/`, { maxBytes: 1, accept: '*/*' }),
      ),
    );
    expect(peak).toBe(4);
    expect(hostPeak).toBe(1);
  });
});

describe('adversarial markup', () => {
  const SIZE = 128 * 1024;
  const timed = (run: () => unknown) => {
    const started = performance.now();
    run();
    return performance.now() - started;
  };

  it.each([
    ['one unclosed link tag', `<link ${'a'.repeat(SIZE)}`],
    ['endless attribute names', `<link ${'a '.repeat(SIZE / 2)}>`],
    ['many unclosed link tags', '<link '.repeat(SIZE / 6)],
    ['many link tags before one >', `${'<link a'.repeat(SIZE / 7)}>`],
    ['many comment openers', '<!--'.repeat(SIZE / 4)],
    ['unterminated quotes', `<link href="${'x'.repeat(SIZE)}`],
  ])('scans 128 KB of HTML with %s in under 50 ms', (_name, html) => {
    expect(timed(() => pageLinks(html, 'https://brand.example/'))).toBeLessThan(50 * TIMING_SCALE);
  });

  it.each([
    ['one unclosed svg tag', `<svg ${'a'.repeat(SIZE)}`],
    ['endless attribute names', `<svg ${'a '.repeat(SIZE / 2)}>`],
    ['many comment openers', `<svg>${'<!--'.repeat(SIZE / 4)}`],
    ['many unclosed tags', `<svg>${'<rect a'.repeat(SIZE / 7)}`],
    ['many tags before one >', `<svg>${'<rect a'.repeat(SIZE / 7)}>`],
    ['endless href spaces', `<svg><use href${' '.repeat(SIZE)}`],
  ])('checks 128 KB of SVG with %s in under 50 ms', (_name, svg) => {
    const bytes = Buffer.from(svg);
    let result = true;
    expect(timed(() => (result = safeSvg(bytes)))).toBeLessThan(50 * TIMING_SCALE);
    expect(result).toBe(false);
  });
});

describe('SVG encodings and expansion', () => {
  const svg = (body: string, declaration = '') =>
    Buffer.from(`${declaration}<svg xmlns="http://www.w3.org/2000/svg">${body}</svg>`);

  it('accepts a shape whose path data runs past 4 KB', () => {
    const d = `M0,0${' l1.25,-0.75'.repeat(600)}z`;
    expect(d.length).toBeGreaterThan(4096);
    expect(safeSvg(svg(`<path fill="#c00" d="${d}"/>`))).toBe(true);
  });

  it('accepts UTF-8, declared or not', () => {
    expect(safeSvg(svg('<rect/>'))).toBe(true);
    expect(safeSvg(svg('<rect/>', '<?xml version="1.0" encoding="UTF-8"?>'))).toBe(true);
  });

  it.each([
    ['another declared encoding', svg('<rect/>', '<?xml version="1.0" encoding="ISO-2022-JP"?>')],
    ['an escape byte in an attribute', svg('<rect fill="a\u001b(Bonload"/>')],
    ['a NUL', svg('<rect/>\u0000')],
    [
      'a UTF-16 byte order mark',
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<svg></svg>', 'utf16le')]),
    ],
    ['mismatched closing tags', svg('<g><rect></g></rect>')],
    ['a second root', Buffer.from('<svg></svg><svg></svg>')],
  ])('refuses %s', (_name, bytes) => {
    expect(safeSvg(bytes)).toBe(false);
  });

  it('refuses a <use> expansion bomb and <use> cycles, allows a plain <use>', () => {
    let defs = '<rect id="l0" width="1" height="1"/>';
    for (let level = 1; level <= 12; level++) {
      defs += `<g id="l${level}">${Array.from({ length: 10 }, () => `<use href="#l${level - 1}"/>`).join('')}</g>`;
    }
    expect(safeSvg(svg(`<defs>${defs}</defs><use href="#l12"/>`))).toBe(false);
    expect(safeSvg(svg('<g id="a"><use href="#a"/></g>'))).toBe(false);
    expect(safeSvg(svg('<use id="u" href="#u"/>'))).toBe(false);
    expect(safeSvg(svg('<defs><rect id="r"/></defs><use href="#r"/><use href="#r"/>'))).toBe(true);
  });

  it('caps the element count', () => {
    expect(safeSvg(svg('<rect/>'.repeat(1998)))).toBe(true);
    expect(safeSvg(svg('<rect/>'.repeat(2000)))).toBe(false);
  });

  it('stores and serves SVG as UTF-8', () => {
    expect(servedType('image/svg+xml')).toBe('image/svg+xml; charset=utf-8');
    expect(servedType('image/png')).toBe('image/png');
  });
});

describe('per-host queue', () => {
  it('refuses requests beyond the queue as busy, and allows Gravatar four at once', async () => {
    const gates: (() => void)[] = [];
    let active = 0;
    let peak = 0;
    const held = limitFetcher(
      async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise<void>((done) => gates.push(done));
        active -= 1;
        return { ok: false, code: 'network' };
      },
      { maxConcurrent: 8, maxWaitingPerHost: 2 },
    );
    const one = Array.from({ length: 4 }, () =>
      held('https://slow.example.com/', { maxBytes: 1, accept: '*/*' }),
    );
    // One running, two waiting: the fourth is refused at once.
    expect(await one[3]).toEqual({ ok: false, code: 'busy' });
    const gravatar = Array.from({ length: 4 }, () =>
      held('https://gravatar.com/avatar/x', { maxBytes: 1, accept: '*/*' }),
    );
    await new Promise((done) => setTimeout(done, 5));
    expect(peak).toBe(5);
    while (gates.length > 0) {
      gates.shift()!();
      await new Promise((done) => setTimeout(done, 1));
    }
    await Promise.all([...one.slice(0, 3), ...gravatar]);
  });
});
