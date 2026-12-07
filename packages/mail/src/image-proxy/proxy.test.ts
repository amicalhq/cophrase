// SPDX-License-Identifier: AGPL-3.0-only

// The image proxy against a local HTTP server: an injected resolver plays DNS and an injected
// dialer connects every pinned address to the local server (and records it), so no request
// leaves the machine. Covers the token gate, the SSRF rules (private, loopback, link-local,
// IPv6-mapped, redirects inward, DNS rebinding), content sniffing, the size cap, the timeout,
// the per-user limits and the cache.
import { imageProxyPath, type ImageProxyQuery } from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import { createHash, randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { BlobCache } from '../blob-cache.ts';
import { createDnsResolver, type DialTarget, type Resolver } from '../net/safe-request.ts';
import { checkImageUrl, sniffImage } from './policy.ts';
import { ImageProxy, type ImageProxyOptions } from './proxy.ts';

const PUBLIC = '93.184.215.14';
const PUBLIC_V6 = '2606:2800:21f:cb07:6820:80da:af6b:8b2c';
const USER = newId('usr');
const KEY = randomBytes(32).toString('base64');

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0]);
const WEBP = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([0x1a, 0, 0, 0]),
  Buffer.from('WEBPVP8 '),
  Buffer.alloc(18),
]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

let port = 0;
let routes: Record<string, Handler> = {};
const requests: { host: string | undefined; path: string; headers: IncomingMessage['headers'] }[] =
  [];
const server = createServer((request, response) => {
  requests.push({ host: request.headers.host, path: request.url ?? '', headers: request.headers });
  const handler = routes[request.url ?? ''];
  if (handler) handler(request, response);
  else response.writeHead(404).end();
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
  routes = {
    '/a.png': (_req, res) => res.writeHead(200, { 'content-type': 'image/png' }).end(PNG),
  };
});

/** Every pinned address goes to the local test server. */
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

const PUBLIC_DNS = dns({
  'img.example.com': [PUBLIC],
  'v6.example.com': [PUBLIC_V6],
  'cdn.example.net': [PUBLIC],
});

function proxyWith(options: Partial<ImageProxyOptions> = {}): ImageProxy {
  return new ImageProxy({
    key: KEY,
    publicUrl: 'https://mail.example.org',
    resolve: PUBLIC_DNS,
    dial,
    ...options,
  });
}

/** The query a reader would send for `url`, minted for `user`. */
function queryFor(proxy: ImageProxy, url: string, user: Id<'usr'> = USER): ImageProxyQuery {
  const proxied = proxy.minter(user).proxy(url);
  expect(proxied).not.toBeNull();
  const params = new URL(proxied!).searchParams;
  return { u: params.get('u')!, t: params.get('t')! };
}

const exists = () => Promise.resolve(true);

async function get(proxy: ImageProxy, url: string) {
  return proxy.serve(queryFor(proxy, url), exists);
}

describe('image proxy: tokens and users', () => {
  it('serves a minted URL', async () => {
    const proxy = proxyWith();
    const proxied = proxy.minter(USER).proxy('https://img.example.com/a.png');
    expect(proxied).toBe(
      `https://mail.example.org${imageProxyPath('https://img.example.com/a.png', new URL(proxied!).searchParams.get('t')!)}`,
    );
    const outcome = await get(proxy, 'https://img.example.com/a.png');
    expect(outcome).toMatchObject({ ok: true, contentType: 'image/png' });
    expect(outcome.ok && Buffer.from(outcome.body).equals(PNG)).toBe(true);
    expect(dialed.map((d) => [d.address, d.protocol, d.port, d.servername])).toEqual([
      [PUBLIC, 'https:', 443, 'img.example.com'],
    ]);
  });

  it('refuses missing, malformed, foreign-user, tampered and expired tokens', async () => {
    let now = Date.now();
    const proxy = proxyWith({ now: () => now });
    const url = 'https://img.example.com/a.png';
    const good = queryFor(proxy, url);
    const serve = (query: unknown) => proxy.serve(query, exists);
    expect(await serve({ u: url })).toMatchObject({ status: 403, code: 'missing_token' });
    expect(await serve({ u: url, t: 'nope' })).toMatchObject({
      status: 403,
      code: 'malformed_token',
    });
    const other = newId('usr');
    const foreign = good.t.replace(USER, other);
    expect(await serve({ u: url, t: foreign })).toMatchObject({
      status: 403,
      code: 'invalid_token',
    });
    expect(await serve({ u: 'https://img.example.com/b.png', t: good.t })).toMatchObject({
      status: 403,
      code: 'invalid_token',
    });
    // Minted under another server's key.
    const elsewhere = queryFor(proxyWith({ key: randomBytes(32).toString('base64') }), url);
    expect(await serve(elsewhere)).toMatchObject({ status: 403, code: 'invalid_token' });
    now += 26 * 3600 * 1000;
    expect(await serve(good)).toMatchObject({ status: 403, code: 'expired_token' });
    expect(await serve({ u: 'not a url', t: good.t })).toMatchObject({ status: 400 });
    expect(requests).toEqual([]);
  });

  it('refuses a user that no longer exists', async () => {
    const proxy = proxyWith();
    const query = queryFor(proxy, 'https://img.example.com/a.png');
    expect(await proxy.serve(query, () => Promise.resolve(false))).toMatchObject({
      status: 403,
      code: 'unknown_user',
    });
    expect(requests).toEqual([]);
  });

  it('mints nothing for URLs it would never fetch', () => {
    const minter = proxyWith().minter(USER);
    for (const url of [
      'https://127.0.0.1/a.png',
      'https://[::1]/a.png',
      'https://img.example.com:8443/a.png',
      'http://img.example.com:8080/a.png',
      'https://user:pw@img.example.com/a.png',
      'https://localhost/a.png',
      'https://printer.local/a.png',
      'ftp://img.example.com/a.png',
      `https://img.example.com/${'a'.repeat(5000)}`,
    ]) {
      expect(minter.proxy(url), url).toBeNull();
    }
  });
});

describe('image proxy: where it connects', () => {
  it('fetches http on port 80 over plain TCP', async () => {
    const outcome = await get(proxyWith(), 'http://img.example.com/a.png');
    expect(outcome.ok).toBe(true);
    expect(dialed.map((d) => [d.protocol, d.port])).toEqual([['http:', 80]]);
  });

  it('refuses private, loopback, link-local, metadata and IPv6-mapped addresses', async () => {
    for (const address of [
      '10.0.0.5',
      '127.0.0.1',
      '169.254.169.254',
      '192.168.1.1',
      '100.100.100.200',
      '::1',
      'fe80::1',
      'fd00:ec2::254',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
      '64:ff9b::a00:1',
    ]) {
      const proxy = proxyWith({ resolve: dns({ 'img.example.com': [address] }) });
      expect(await get(proxy, 'https://img.example.com/a.png'), address).toMatchObject({
        ok: false,
        status: 502,
        code: 'blocked_address',
      });
    }
    expect(dialed).toEqual([]);
    expect(requests).toEqual([]);
  });

  it('refuses a host when any one of its addresses is private', async () => {
    const proxy = proxyWith({ resolve: dns({ 'img.example.com': [PUBLIC, '10.1.2.3'] }) });
    expect(await get(proxy, 'https://img.example.com/a.png')).toMatchObject({
      code: 'blocked_address',
    });
    expect(dialed).toEqual([]);
  });

  it('serves IPv6 public hosts pinned to the checked address', async () => {
    const outcome = await get(proxyWith(), 'https://v6.example.com/a.png');
    expect(outcome.ok).toBe(true);
    expect(dialed.map((d) => d.address)).toEqual([PUBLIC_V6]);
  });

  it('follows redirects, each re-checked, and refuses one that points inward', async () => {
    routes['/hop'] = (_req, res) =>
      res.writeHead(302, { location: 'https://cdn.example.net/a.png' }).end();
    routes['/inward'] = (_req, res) =>
      res.writeHead(301, { location: 'http://internal.example.com/a.png' }).end();
    routes['/literal'] = (_req, res) =>
      res.writeHead(307, { location: 'http://169.254.169.254/latest/meta-data' }).end();
    routes['/port'] = (_req, res) =>
      res.writeHead(308, { location: 'https://cdn.example.net:8443/a.png' }).end();
    const resolve = dns({
      'img.example.com': [PUBLIC],
      'cdn.example.net': [PUBLIC],
      'internal.example.com': ['10.0.0.8'],
    });
    const proxy = proxyWith({ resolve });
    expect((await get(proxy, 'https://img.example.com/hop')).ok).toBe(true);
    expect(resolutions).toEqual(['img.example.com', 'cdn.example.net']);
    dialed = [];
    expect(await get(proxy, 'https://img.example.com/inward')).toMatchObject({
      code: 'blocked_address',
    });
    expect(await get(proxy, 'https://img.example.com/literal')).toMatchObject({
      code: 'ip_literal',
    });
    expect(await get(proxy, 'https://img.example.com/port')).toMatchObject({ code: 'port' });
    // Only the first hop of each was ever connected to.
    expect(dialed.map((d) => d.servername)).toEqual([
      'img.example.com',
      'img.example.com',
      'img.example.com',
    ]);
  });

  it('follows at most three redirects', async () => {
    for (let i = 0; i < 4; i++) {
      routes[`/r${i}`] = (_req, res) =>
        res.writeHead(302, { location: `https://img.example.com/r${i + 1}` }).end();
    }
    routes['/r3'] = (_req, res) => res.writeHead(302, { location: '/a.png' }).end();
    const proxy = proxyWith();
    expect((await get(proxy, 'https://img.example.com/r1')).ok).toBe(true);
    expect(await get(proxy, 'https://img.example.com/r0')).toMatchObject({
      code: 'redirect_limit',
    });
  });

  it('resolves once per hop and connects to the checked address (DNS rebinding)', async () => {
    let lookups = 0;
    // The first answer is public; any later one points at the metadata service.
    const rebinding = dns({
      'img.example.com': () => (lookups++ === 0 ? [PUBLIC] : ['169.254.169.254']),
    });
    const outcome = await get(proxyWith({ resolve: rebinding }), 'https://img.example.com/a.png');
    expect(outcome.ok).toBe(true);
    expect(lookups).toBe(1);
    expect(dialed.map((d) => d.address)).toEqual([PUBLIC]);
  });

  it('forwards no cookies, referrer or client headers', async () => {
    await get(proxyWith(), 'https://img.example.com/a.png');
    const headers = requests[0]!.headers;
    expect(Object.keys(headers).sort()).toEqual(['accept', 'connection', 'host', 'user-agent']);
    expect(headers['user-agent']).toBe('CoPhrase image proxy');
    expect(headers.host).toBe('img.example.com');
  });
});

describe('image proxy: what it serves', () => {
  it('serves PNG, JPEG, GIF and WebP by their bytes, whatever the header says', async () => {
    const images: [string, Buffer, string][] = [
      ['/p', PNG, 'image/png'],
      ['/j', JPEG, 'image/jpeg'],
      ['/g', GIF, 'image/gif'],
      ['/w', WEBP, 'image/webp'],
    ];
    for (const [path, body] of images) {
      routes[path] = (_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(body);
    }
    const proxy = proxyWith();
    for (const [path, body, type] of images) {
      const outcome = await get(proxy, `https://img.example.com${path}`);
      expect(outcome, path).toMatchObject({ ok: true, contentType: type });
      expect(outcome.ok && Buffer.from(outcome.body).equals(body)).toBe(true);
    }
  });

  it('refuses SVG and other non-images, even labelled as images', async () => {
    routes['/s.svg'] = (_req, res) =>
      res.writeHead(200, { 'content-type': 'image/svg+xml' }).end(SVG);
    routes['/h'] = (_req, res) =>
      res.writeHead(200, { 'content-type': 'image/png' }).end('<html><script>x</script>');
    routes['/e'] = (_req, res) => res.writeHead(200, { 'content-type': 'image/png' }).end();
    const proxy = proxyWith();
    for (const path of ['/s.svg', '/h', '/e']) {
      expect(await get(proxy, `https://img.example.com${path}`), path).toMatchObject({
        status: 502,
        code: 'not_image',
      });
    }
    expect(await get(proxy, 'https://img.example.com/missing.png')).toMatchObject({
      code: 'http_error',
    });
    expect(sniffImage(SVG)).toBeNull();
  });

  it('refuses bodies over the cap, declared or streamed', async () => {
    const big = Buffer.concat([PNG, Buffer.alloc(4096)]);
    routes['/declared'] = (_req, res) =>
      res.writeHead(200, { 'content-length': String(big.length) }).end(big);
    routes['/streamed'] = (_req, res) => {
      res.writeHead(200);
      res.write(big.subarray(0, 2048));
      res.end(big.subarray(2048));
    };
    const proxy = proxyWith({ maxBytes: 1024 });
    expect(await get(proxy, 'https://img.example.com/declared')).toMatchObject({
      code: 'too_large',
    });
    expect(await get(proxy, 'https://img.example.com/streamed')).toMatchObject({
      code: 'too_large',
    });
  });

  it('gives up at the deadline', async () => {
    routes['/slow'] = (_req, res) => {
      res.writeHead(200);
      res.write(PNG.subarray(0, 8));
      // Never finishes.
    };
    const started = Date.now();
    const outcome = await get(proxyWith({ timeoutMs: 300 }), 'https://img.example.com/slow');
    expect(outcome).toMatchObject({ code: 'timeout' });
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('image proxy: limits and cache', () => {
  it('limits requests per user per minute', async () => {
    let now = Date.now();
    const proxy = proxyWith({ perUserPerMinute: 2, now: () => now });
    const query = queryFor(proxy, 'https://img.example.com/a.png');
    expect((await proxy.serve(query, exists)).ok).toBe(true);
    expect((await proxy.serve(query, exists)).ok).toBe(true);
    expect(await proxy.serve(query, exists)).toMatchObject({ status: 429, code: 'rate_limited' });
    // Another user has their own budget.
    const other = queryFor(proxy, 'https://img.example.com/a.png', newId('usr'));
    expect((await proxy.serve(other, exists)).ok).toBe(true);
    now += 61_000;
    expect((await proxy.serve(query, exists)).ok).toBe(true);
  });

  it('limits concurrent fetches per user', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    routes['/held'] = (_req, res) => {
      void gate.then(() => res.writeHead(200).end(PNG));
    };
    const proxy = proxyWith({ maxConcurrentPerUser: 1, maxWaitingPerUser: 1 });
    const first = get(proxy, 'https://img.example.com/held');
    // Let the first fetch take the slot before the others arrive.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = get(proxy, 'https://img.example.com/a.png');
    const third = await get(proxy, 'https://cdn.example.net/a.png');
    expect(third).toMatchObject({ status: 429, code: 'busy' });
    release();
    expect((await first).ok).toBe(true);
    expect((await second).ok).toBe(true);
  });

  it('caches images in the blob cache until the entry expires', async () => {
    const stored = new Map<string, Buffer>();
    const blobCache: BlobCache = {
      get: (key) => Promise.resolve(stored.get(key) ?? null),
      put: (data) => {
        const key = createHash('sha256').update(data).digest('hex');
        stored.set(key, Buffer.from(data));
        return Promise.resolve(key);
      },
      delete: (key) => Promise.resolve(void stored.delete(key)),
    };
    let now = Date.now();
    const proxy = proxyWith({ blobCache, cacheTtlMs: 60_000, now: () => now });
    const first = await get(proxy, 'https://img.example.com/a.png');
    expect(first).toMatchObject({ ok: true, maxAgeSeconds: 60 });
    expect(stored.size).toBe(1);
    const second = await get(proxy, 'https://img.example.com/a.png');
    expect(second.ok && Buffer.from(second.body).equals(PNG)).toBe(true);
    expect(requests).toHaveLength(1);
    now += 61_000;
    expect((await get(proxy, 'https://img.example.com/a.png')).ok).toBe(true);
    expect(requests).toHaveLength(2);
  });

  it('deletes a blob once no entry holds it, on expiry', async () => {
    const stored = new Map<string, Buffer>();
    const deleted: string[] = [];
    const blobCache: BlobCache = {
      get: (key) => Promise.resolve(stored.get(key) ?? null),
      put: (data) => {
        const key = createHash('sha256').update(data).digest('hex');
        stored.set(key, Buffer.from(data));
        return Promise.resolve(key);
      },
      delete: (key) => {
        deleted.push(key);
        stored.delete(key);
        return Promise.resolve();
      },
    };
    routes['/same.png'] = (_req, res) => res.writeHead(200).end(PNG);
    routes['/other.gif'] = (_req, res) => res.writeHead(200).end(GIF);
    const pngKey = createHash('sha256').update(PNG).digest('hex');
    let now = Date.now();
    const proxy = proxyWith({ blobCache, cacheTtlMs: 60_000, now: () => now });
    expect((await get(proxy, 'https://img.example.com/a.png')).ok).toBe(true);
    now += 30_000;
    // The same bytes under another URL share the blob.
    expect((await get(proxy, 'https://img.example.com/same.png')).ok).toBe(true);
    expect(stored.size).toBe(1);
    // A request for anything sweeps expired entries: a.png's is gone, same.png still holds it.
    now += 31_000;
    expect((await get(proxy, 'https://img.example.com/other.gif')).ok).toBe(true);
    expect(deleted).toEqual([]);
    expect(stored.has(pngKey)).toBe(true);
    // Once the last holder expires, the blob goes.
    now += 61_000;
    expect((await get(proxy, 'https://img.example.com/other.gif')).ok).toBe(true);
    expect(deleted).toContain(pngKey);
    expect(stored.has(pngKey)).toBe(false);
  });

  it('bounds fetches across users and refuses a request that waits too long', async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    routes['/held'] = (_req, res) => {
      void held.then(() => res.writeHead(200).end(PNG));
    };
    const proxy = proxyWith({ maxConcurrent: 1, maxQueueWaitMs: 200 });
    const first = get(proxy, 'https://img.example.com/held');
    await new Promise((resolve) => setTimeout(resolve, 50));
    const other = newId('usr');
    const started = Date.now();
    const waited = await proxy.serve(
      queryFor(proxy, 'https://cdn.example.net/a.png', other),
      exists,
    );
    expect(waited).toMatchObject({ status: 429, code: 'busy' });
    expect(Date.now() - started).toBeLessThan(2000);
    release();
    expect((await first).ok).toBe(true);
    expect(requests.map((r) => r.host)).toEqual(['img.example.com']);
  });

  it('drops a queued request when its client goes away', async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    routes['/held'] = (_req, res) => {
      void held.then(() => res.writeHead(200).end(PNG));
    };
    const proxy = proxyWith({ maxConcurrentPerUser: 1 });
    const first = get(proxy, 'https://img.example.com/held');
    await new Promise((resolve) => setTimeout(resolve, 50));
    const gone = new AbortController();
    const queued = proxy.serve(
      queryFor(proxy, 'https://cdn.example.net/a.png'),
      exists,
      gone.signal,
    );
    gone.abort();
    expect(await queued).toMatchObject({ code: 'busy' });
    release();
    expect((await first).ok).toBe(true);
    // The abandoned request never reached the remote host.
    expect(requests.map((r) => r.host)).toEqual(['img.example.com']);
  });
});

describe('connecting and resolving', () => {
  it('tries the next checked address when one fails to connect', async () => {
    const SECOND = '93.184.215.15';
    const failingFirst = (target: DialTarget) =>
      target.address === PUBLIC ? Promise.reject(new Error('ECONNREFUSED')) : dial(target);
    const proxy = proxyWith({
      resolve: dns({ 'img.example.com': [PUBLIC, SECOND] }),
      dial: (target) => {
        if (target.address === PUBLIC) dialed.push(target);
        return failingFirst(target);
      },
    });
    expect((await get(proxy, 'https://img.example.com/a.png')).ok).toBe(true);
    expect(dialed.map((d) => d.address)).toEqual([PUBLIC, SECOND]);
  });

  it('cancels a DNS lookup when the request is aborted', async () => {
    // A DNS server that never answers.
    const silent = createSocket('udp4');
    await new Promise<void>((resolve) => silent.bind(0, '127.0.0.1', resolve));
    const resolve = createDnsResolver({
      servers: [`127.0.0.1:${silent.address().port}`],
      timeoutMs: 5000,
      tries: 1,
    });
    try {
      await expect(resolve('img.example.com', AbortSignal.abort())).rejects.toThrow();
      const started = Date.now();
      await expect(resolve('img.example.com', AbortSignal.timeout(100))).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      silent.close();
    }
  });
});

describe('image URL policy', () => {
  it('accepts https on 443 and http on 80 to DNS names only', () => {
    expect(checkImageUrl('https://img.example.com/a.png').ok).toBe(true);
    expect(checkImageUrl('https://img.example.com:443/a.png').ok).toBe(true);
    expect(checkImageUrl('http://img.example.com:80/a.png').ok).toBe(true);
    expect(checkImageUrl('http://img.example.com:443/a.png')).toEqual({
      ok: false,
      reason: 'port',
    });
    expect(checkImageUrl('https://0x7f.1/a.png')).toEqual({ ok: false, reason: 'ip_literal' });
    expect(checkImageUrl('https://2130706433/a.png')).toEqual({ ok: false, reason: 'ip_literal' });
    expect(checkImageUrl('https://[::ffff:7f00:1]/a.png')).toEqual({
      ok: false,
      reason: 'ip_literal',
    });
    expect(checkImageUrl('file:///etc/passwd').ok).toBe(false);
    expect(checkImageUrl('data:image/png;base64,AAAA').ok).toBe(false);
  });
});
