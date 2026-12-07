// SPDX-License-Identifier: AGPL-3.0-only

// The one-click client against a local HTTP server: an injected resolver plays DNS and an
// injected dialer connects every "pinned" address to the local server (and records it), so no
// request ever leaves the machine.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { postOneClick, type DialTarget, type Resolver } from './client.ts';
import { isForbiddenAddress } from './policy.ts';

type Handler = (request: IncomingMessage, response: ServerResponse, body: string) => void;

const PUBLIC = '93.184.215.14';
const PUBLIC_V6 = '2606:2800:21f:cb07:6820:80da:af6b:8b2c';

let port = 0;
let handler: Handler = (_req, res) => res.writeHead(200).end('ok');
const requests: {
  host: string | undefined;
  path: string;
  method: string;
  body: string;
  headers: IncomingMessage['headers'];
}[] = [];
const server = createServer((request, response) => {
  let body = '';
  request.on('data', (chunk: Buffer) => (body += chunk.toString()));
  request.on('end', () => {
    requests.push({
      host: request.headers.host,
      path: request.url ?? '',
      method: request.method ?? '',
      body,
      headers: request.headers,
    });
    handler(request, response, body);
  });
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
  handler = (_req, res) => res.writeHead(200).end('ok');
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

const run = (url: string, resolve: Resolver, timeoutMs?: number) =>
  postOneClick(url, { resolve, dial, ...(timeoutMs ? { timeoutMs } : {}) });

describe('one-click POST', () => {
  it('posts the RFC 8058 body to the pinned public address', async () => {
    const outcome = await run(
      'https://lists.example.com/u/abc?token=1',
      dns({ 'lists.example.com': [PUBLIC] }),
    );
    expect(outcome).toEqual({ status: 'confirmed', httpStatus: 200 });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: 'POST',
      path: '/u/abc?token=1',
      body: 'List-Unsubscribe=One-Click',
      host: 'lists.example.com',
    });
    expect(requests[0]!.headers.cookie).toBeUndefined();
    expect(requests[0]!.headers.referer).toBeUndefined();
    expect(requests[0]!.headers.authorization).toBeUndefined();
    expect(dialed.map((d) => [d.address, d.port, d.servername])).toEqual([
      [PUBLIC, 443, 'lists.example.com'],
    ]);
  });

  it('reports 202 as requested and 4xx/5xx as failed', async () => {
    handler = (_req, res) => res.writeHead(202).end();
    expect(await run('https://a.example.com/', dns({ 'a.example.com': [PUBLIC] }))).toEqual({
      status: 'requested',
      httpStatus: 202,
    });
    handler = (_req, res) => res.writeHead(500).end();
    expect(await run('https://a.example.com/', dns({ 'a.example.com': [PUBLIC] }))).toEqual({
      status: 'failed',
      code: 'http_error',
      httpStatus: 500,
    });
  });

  it.each([
    ['loopback', '127.0.0.1'],
    ['private 10/8', '10.1.2.3'],
    ['private 192.168/16', '192.168.1.10'],
    ['private 172.16/12', '172.20.0.1'],
    ['link-local metadata', '169.254.169.254'],
    ['CGNAT', '100.100.100.200'],
    ['unspecified', '0.0.0.0'],
    ['IPv6 loopback', '::1'],
    ['IPv6 link-local', 'fe80::1'],
    ['IPv6 ULA metadata', 'fd00:ec2::254'],
    ['IPv4-mapped IPv6 (dotted)', '::ffff:127.0.0.1'],
    ['IPv4-mapped IPv6 (hex)', '::ffff:7f00:1'],
    ['IPv4-mapped public IPv6', '::ffff:93.184.215.14'],
    ['NAT64', '64:ff9b::7f00:1'],
    ['6to4', '2002:7f00:1::1'],
    ['multicast', '239.1.1.1'],
  ])('refuses a host resolving to %s', async (_name, address) => {
    const outcome = await run('https://evil.example.com/', dns({ 'evil.example.com': [address] }));
    expect(outcome).toEqual({ status: 'failed', code: 'blocked_address' });
    expect(dialed).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });

  it('refuses a host with one private address among public ones (A and AAAA)', async () => {
    const outcome = await run(
      'https://mixed.example.com/',
      dns({ 'mixed.example.com': [PUBLIC, PUBLIC_V6, '10.0.0.5'] }),
    );
    expect(outcome).toEqual({ status: 'failed', code: 'blocked_address' });
    expect(dialed).toHaveLength(0);
  });

  it('refuses a host without addresses', async () => {
    expect(await run('https://none.example.com/', dns({}))).toEqual({
      status: 'failed',
      code: 'no_address',
    });
  });

  it('resolves once and connects to the checked address (DNS rebinding)', async () => {
    let calls = 0;
    const rebinding = dns({
      'rebind.example.com': () => (calls++ === 0 ? [PUBLIC] : ['127.0.0.1']),
    });
    const outcome = await run('https://rebind.example.com/', rebinding);
    expect(outcome.status).toBe('confirmed');
    expect(resolutions).toEqual(['rebind.example.com']);
    expect(dialed.map((d) => d.address)).toEqual([PUBLIC]);
  });

  it.each([
    ['http', 'http://lists.example.com/u', 'not_https'],
    ['another port', 'https://lists.example.com:8443/u', 'port'],
    ['an IPv4 literal', 'https://127.0.0.1/u', 'ip_literal'],
    ['an IPv6 literal', 'https://[::1]/u', 'ip_literal'],
    ['a numeric host', 'https://2130706433/u', 'ip_literal'],
    ['credentials', 'https://user:pass@lists.example.com/u', 'credentials'],
    ['localhost', 'https://localhost/u', 'ip_literal'],
    ['javascript', 'javascript:alert(1)', 'not_https'],
  ])('refuses %s before any lookup', async (_name, url, code) => {
    const outcome = await run(url, dns({ 'lists.example.com': [PUBLIC] }));
    expect(outcome).toEqual({ status: 'failed', code });
    expect(resolutions).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });

  it.each([301, 302, 303])('refuses a %s redirect', async (status) => {
    handler = (_req, res) =>
      res.writeHead(status, { location: 'https://other.example.com/done' }).end();
    const outcome = await run(
      'https://lists.example.com/u',
      dns({ 'lists.example.com': [PUBLIC], 'other.example.com': [PUBLIC] }),
    );
    expect(outcome).toEqual({ status: 'failed', code: 'redirect_method' });
    expect(requests).toHaveLength(1);
  });

  it.each([307, 308])(
    'follows a %s redirect to https, re-checked, keeping the POST',
    async (status) => {
      handler = (req, res) => {
        if (req.headers.host === 'lists.example.com') {
          res.writeHead(status, { location: 'https://final.example.com/done' }).end();
        } else res.writeHead(204).end();
      };
      const outcome = await run(
        'https://lists.example.com/u',
        dns({ 'lists.example.com': [PUBLIC], 'final.example.com': [PUBLIC_V6] }),
      );
      expect(outcome).toEqual({ status: 'confirmed', httpStatus: 204 });
      expect(requests.map((r) => [r.host, r.method, r.body])).toEqual([
        ['lists.example.com', 'POST', 'List-Unsubscribe=One-Click'],
        ['final.example.com', 'POST', 'List-Unsubscribe=One-Click'],
      ]);
      expect(resolutions).toEqual(['lists.example.com', 'final.example.com']);
      expect(dialed.map((d) => d.address)).toEqual([PUBLIC, PUBLIC_V6]);
    },
  );

  it('refuses a 307 to a host resolving to a private address', async () => {
    handler = (_req, res) =>
      res.writeHead(307, { location: 'https://inside.example.com/admin' }).end();
    const outcome = await run(
      'https://lists.example.com/u',
      dns({ 'lists.example.com': [PUBLIC], 'inside.example.com': ['192.168.0.1'] }),
    );
    expect(outcome).toEqual({ status: 'failed', code: 'blocked_address' });
    expect(requests).toHaveLength(1);
  });

  it.each([
    ['http', 'http://final.example.com/', 'not_https'],
    ['a literal', 'https://169.254.169.254/latest/meta-data', 'ip_literal'],
    ['another port', 'https://final.example.com:444/', 'port'],
  ])('refuses a 308 to %s', async (_name, location, code) => {
    handler = (_req, res) => res.writeHead(308, { location }).end();
    const outcome = await run(
      'https://lists.example.com/u',
      dns({ 'lists.example.com': [PUBLIC], 'final.example.com': [PUBLIC] }),
    );
    expect(outcome).toEqual({ status: 'failed', code });
  });

  it('stops after three redirects', async () => {
    handler = (req, res) =>
      res.writeHead(307, { location: `https://lists.example.com/hop${requests.length}` }).end();
    const outcome = await run(
      'https://lists.example.com/u',
      dns({ 'lists.example.com': [PUBLIC] }),
    );
    expect(outcome).toEqual({ status: 'failed', code: 'redirect_limit' });
    expect(requests).toHaveLength(4);
  });

  it('reads at most 64 KB of a large response and still completes', async () => {
    let written = 0;
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      const chunk = Buffer.alloc(16 * 1024, 'x');
      const pump = () => {
        while (written < 8 * 1024 * 1024) {
          written += chunk.length;
          if (!res.write(chunk)) {
            res.once('drain', pump);
            return;
          }
        }
        res.end();
      };
      res.on('error', () => {});
      pump();
    };
    const outcome = await run('https://big.example.com/', dns({ 'big.example.com': [PUBLIC] }));
    expect(outcome).toEqual({ status: 'confirmed', httpStatus: 200 });
    expect(written).toBeLessThan(8 * 1024 * 1024);
  });

  it('times out a slow response', async () => {
    handler = () => {
      // Never answers.
    };
    const started = Date.now();
    const outcome = await run(
      'https://slow.example.com/',
      dns({ 'slow.example.com': [PUBLIC] }),
      300,
    );
    expect(outcome).toEqual({ status: 'failed', code: 'timeout' });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('times out a body that trickles in', async () => {
    handler = (_req, res) => {
      res.writeHead(200);
      const timer = setInterval(() => res.write('.'), 50);
      res.on('close', () => clearInterval(timer));
    };
    const outcome = await run(
      'https://drip.example.com/',
      dns({ 'drip.example.com': [PUBLIC] }),
      300,
    );
    expect(outcome).toEqual({ status: 'failed', code: 'timeout' });
  });
});

describe('isForbiddenAddress', () => {
  it.each([
    '127.0.0.1',
    '10.0.0.1',
    '172.31.255.255',
    '192.168.0.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '255.255.255.255',
    '224.0.0.1',
    '198.18.0.1',
    '192.0.2.1',
    '::',
    '::1',
    '::127.0.0.1',
    '::ffff:10.0.0.1',
    '::ffff:a00:1',
    '0:0:0:0:0:ffff:7f00:1',
    'fe80::1',
    'fe80::1%en0',
    'fc00::1',
    'fd12:3456::1',
    'ff02::1',
    '64:ff9b::a00:1',
    '2002:a00:1::',
    '2001:0:4136:e378::1',
    '2001:db8::1',
    // Outside global unicast (2000::/3): not public whatever the deny-list says.
    '4000::1',
    '1000::1',
    'e000::1',
    'not-an-ip',
  ])('forbids %s', (address) => {
    expect(isForbiddenAddress(address)).toBe(true);
  });

  it.each(['93.184.215.14', '8.8.8.8', '1.1.1.1', '2606:4700::1111', '2a00:1450:4001:80b::200e'])(
    'allows %s',
    (address) => {
      expect(isForbiddenAddress(address)).toBe(false);
    },
  );
});
