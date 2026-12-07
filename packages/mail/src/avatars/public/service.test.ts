// SPDX-License-Identifier: AGPL-3.0-only

// The public avatar service and its routes on PGlite and (with TEST_DATABASE_URL) Postgres:
// lookups answer from `public_avatars`, misses resolve in the background, the refresh table,
// eligibility (domain age, consumer domains, malformed keys), Gravatar answering alike for cold
// and cached keys, the upstream mode, and the per-address limit. Sources are fakes: a fetcher
// keyed by URL, TXT and RDAP answers; nothing leaves the machine.
import { loadServerConfig } from '@cophrase/config';
import { publicAvatars, type DatabaseHandle, ensureLocalIdentity } from '@cophrase/db';
import { createTestPglite, createTestPostgres, testPostgresUrl } from '@cophrase/db/testing';
import { createServer, FilesystemBlobStore, localServerIdentity } from '@cophrase/server';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AvatarFetcher } from '../fetch.ts';
import { AVATAR_CSP } from '../routes.ts';
import type { AvatarUpstream } from '../source.ts';
import { pngBytes } from './fixtures.ts';
import { gravatarHash } from './gravatar.ts';
import { blobStoreImages } from './images.ts';
import { clientKey, createPublicAvatarModule } from './module.ts';
import type { DomainAge } from './rdap.ts';
import {
  combineAges,
  createPublicAvatarService,
  PUBLIC_AVATAR_REFRESH,
  type PublicAvatarService,
} from './service.ts';
import type { UpstreamFetch } from './upstream.ts';

const DAY = 86_400_000;
const BASE = 'https://avatars.example.test/';
const START = Date.parse('2026-06-01T00:00:00Z');

const DRIVERS = [
  { name: 'pglite', enabled: true, create: () => createTestPglite() },
  {
    name: 'postgres',
    enabled: testPostgresUrl() !== undefined,
    create: () => createTestPostgres(),
  },
];

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`public avatars on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let dir: string;
    let clock = START;
    let routes: Record<string, () => { status: number; body?: Uint8Array; type?: string }> = {};
    let fetched: string[] = [];
    let ages: Record<string, DomainAge> = {};
    let upstreamAnswers: Record<string, unknown> = {};
    let upstreamUp = true;

    const fetcher: AvatarFetcher = (url) => {
      fetched.push(url);
      const route = routes[url];
      if (!route) {
        return Promise.resolve({
          ok: true,
          status: 404,
          contentType: '',
          body: new Uint8Array(0),
          url,
        });
      }
      const r = route();
      return Promise.resolve({
        ok: true,
        status: r.status,
        contentType: r.type ?? 'application/octet-stream',
        body: r.body ?? new Uint8Array(0),
        url,
      });
    };
    const upstreamFetch: UpstreamFetch = (url) => {
      fetched.push(url);
      if (!upstreamUp) return Promise.reject(new Error('unreachable'));
      const key = new URL(url).searchParams.get('k') ?? '';
      return Promise.resolve(
        new Response(JSON.stringify(upstreamAnswers[key] ?? { status: 'none' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    };

    function service(upstream?: AvatarUpstream): PublicAvatarService {
      return createPublicAvatarService({
        db: handle.db,
        images: blobStoreImages(new FilesystemBlobStore({ root: dir })),
        publicImageBase: BASE,
        fetcher,
        txt: (name) => Promise.resolve(txtRecords[name] ?? []),
        rdap: { age: (domain) => Promise.resolve(ages[domain] ?? { kind: 'unknown' }) },
        now: () => clock,
        drainOnMiss: false,
        ...(upstream ? { upstream, upstreamFetch } : {}),
      });
    }

    let txtRecords: Record<string, string[]> = {};
    const bimiLogo = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
    );
    const bimiSite = (domain: string) => {
      txtRecords[`default._bimi.${domain}`] = [`v=BIMI1; l=https://bimi.${domain}/logo.svg`];
      txtRecords[`_dmarc.${domain}`] = ['v=DMARC1; p=reject'];
      routes[`https://bimi.${domain}/logo.svg`] = () => ({
        status: 200,
        body: bimiLogo,
        type: 'image/svg+xml',
      });
    };

    const icon = pngBytes(180, 180);
    const iconSite = (domain: string, bytes = icon) => {
      routes[`https://${domain}/apple-touch-icon.png`] = () => ({
        status: 200,
        body: bytes,
        type: 'image/png',
      });
    };

    beforeAll(async () => {
      handle = await driver.create();
      dir = await mkdtemp(join(tmpdir(), 'cophrase-public-avatars-'));
    });
    afterAll(async () => {
      await handle.close();
      await rm(dir, { recursive: true, force: true });
    });
    beforeEach(async () => {
      await handle.db.delete(publicAvatars);
      clock = START;
      routes = {};
      fetched = [];
      ages = {};
      upstreamAnswers = {};
      upstreamUp = true;
      txtRecords = {};
    });

    it('prefers a square website icon to BIMI, and BIMI to a non-square icon', async () => {
      const s = service();
      bimiSite('square.example');
      iconSite('square.example');
      bimiSite('wide.example');
      iconSite('wide.example', pngBytes(300, 120));
      bimiSite('bimionly.example');
      for (const d of ['square.example', 'wide.example', 'bimionly.example']) {
        await s.lookup(`domain:${d}`);
      }
      await s.drain();
      const rows = await handle.db.select().from(publicAvatars);
      const byKey = Object.fromEntries(rows.map((row) => [row.key, row]));
      expect(byKey['domain:square.example']).toMatchObject({
        source: 'website_icon',
        mimeType: 'image/png',
      });
      // The square icon ends the search before BIMI is looked up.
      expect(fetched).not.toContain('https://bimi.square.example/logo.svg');
      expect(byKey['domain:wide.example']).toMatchObject({
        source: 'bimi',
        mimeType: 'image/svg+xml',
        iconFound: true,
      });
      expect(byKey['domain:bimionly.example']).toMatchObject({
        source: 'bimi',
        iconFound: false,
      });
    });

    it('falls back to a non-square website icon when there is no BIMI logo', async () => {
      const s = service();
      iconSite('wideonly.example', pngBytes(300, 120));
      await s.lookup('domain:wideonly.example');
      await s.drain();
      const [row] = await handle.db.select().from(publicAvatars);
      expect(row).toMatchObject({ source: 'website_icon', bimiFound: false, iconFound: true });
    });

    it('answers a domain miss pending, resolves it in the background, then found', async () => {
      const s = service();
      ages['brand.example'] = { kind: 'dated', registeredAt: new Date(START - 400 * DAY) };
      iconSite('brand.example');
      expect(await s.lookup('domain:brand.example')).toEqual({
        status: 'pending',
        retryAfterSeconds: PUBLIC_AVATAR_REFRESH.pendingRetrySeconds,
      });
      expect(fetched).toEqual([]);
      expect(await s.drain()).toBe(1);
      expect(await s.lookup('domain:brand.example')).toEqual({
        status: 'found',
        image: sha(icon),
        url: `${BASE}${sha(icon)}`,
        kind: 'brand',
        mimeType: 'image/png',
        domainAge: 'established',
      });
      const image = await s.image(sha(icon));
      expect(image && Buffer.from(image.bytes).equals(icon)).toBe(true);
      const [row] = await handle.db.select().from(publicAvatars);
      expect(row).toMatchObject({ source: 'website_icon', iconFound: true, rdap: 'dated' });
    });

    it('answers none for a domain under 30 days and fetches nothing until it turns 30', async () => {
      const s = service();
      ages['fresh.example'] = { kind: 'dated', registeredAt: new Date(START - 3 * DAY) };
      iconSite('fresh.example');
      await s.lookup('domain:fresh.example');
      await s.drain();
      expect(await s.lookup('domain:fresh.example')).toEqual({ status: 'none' });
      expect(fetched).toEqual([]);
      const [row] = await handle.db.select().from(publicAvatars);
      expect(row!.nextCheckAt.getTime()).toBeGreaterThanOrEqual(START + 27 * DAY);
      clock = START + 28 * DAY;
      await s.lookup('domain:fresh.example');
      expect(await s.drain()).toBe(1);
      expect(await s.lookup('domain:fresh.example')).toMatchObject({
        status: 'found',
        domainAge: 'established',
      });
    });

    it('reports a domain without RDAP as unknown age (the asking server decides)', async () => {
      const s = service();
      iconSite('norda.example');
      await s.lookup('domain:norda.example');
      await s.drain();
      expect(await s.lookup('domain:norda.example')).toMatchObject({
        status: 'found',
        domainAge: 'unknown',
      });
    });

    it.each([
      ['a consumer mail domain', 'domain:gmail.com'],
      ['a subdomain of one', 'domain:mail.yahoo.co.uk'],
      ['a subdomain instead of its org domain', 'domain:mail.brand.example'],
      ['a public suffix', 'domain:co.uk'],
      ['a malformed key', 'domain:Brand.Example'],
      ['an unknown kind', 'person:ada@example.com'],
      ['a short hash', 'gravatar:abc'],
    ])('answers none without a row or request for %s', async (_name, key) => {
      const s = service();
      expect(await s.lookup(key)).toEqual({ status: 'none' });
      expect(await handle.db.select().from(publicAvatars)).toEqual([]);
      expect(fetched).toEqual([]);
    });

    it('answers a Gravatar key alike whether cold or cached', async () => {
      const s = service();
      const face = pngBytes(128, 128);
      const hit = gravatarHash('ada@example.com');
      const miss = gravatarHash('nobody@example.com');
      const failing = gravatarHash('flaky@example.com');
      routes[`https://gravatar.com/avatar/${hit}?s=128&d=404&r=g`] = () => ({
        status: 200,
        body: face,
        type: 'image/png',
      });
      routes[`https://gravatar.com/avatar/${failing}?s=128&d=404&r=g`] = () => ({ status: 503 });
      const cold = {
        hit: await s.lookup(`gravatar:${hit}`),
        miss: await s.lookup(`gravatar:${miss}`),
        failing: await s.lookup(`gravatar:${failing}`),
      };
      const warm = {
        hit: await s.lookup(`gravatar:${hit}`),
        miss: await s.lookup(`gravatar:${miss}`),
        failing: await s.lookup(`gravatar:${failing}`),
      };
      expect(cold).toEqual(warm);
      expect(cold.hit).toEqual({
        status: 'found',
        image: sha(face),
        url: `${BASE}${sha(face)}`,
        kind: 'gravatar',
        mimeType: 'image/png',
      });
      expect(cold.miss).toEqual({ status: 'none' });
      expect(cold.failing).toEqual({
        status: 'pending',
        retryAfterSeconds: PUBLIC_AVATAR_REFRESH.pendingRetrySeconds,
      });
      expect(fetched).toHaveLength(3);
    });

    it('shares one resolution between concurrent lookups of a key', async () => {
      const s = service();
      const hash = gravatarHash('busy@example.com');
      await Promise.all([s.lookup(`gravatar:${hash}`), s.lookup(`gravatar:${hash}`)]);
      expect(fetched).toHaveLength(1);
    });

    it('backs off misses (7 days doubling to 60) and errors (10 minutes doubling to a day)', async () => {
      const s = service();
      await s.lookup('domain:empty.example');
      const next = async () => {
        await s.drain();
        const [row] = await handle.db
          .select()
          .from(publicAvatars)
          .where(eq(publicAvatars.key, 'domain:empty.example'));
        const wait = row!.nextCheckAt.getTime() - clock;
        clock = row!.nextCheckAt.getTime();
        await s.lookup('domain:empty.example');
        return wait;
      };
      expect([await next(), await next(), await next(), await next(), await next()]).toEqual([
        7 * DAY,
        14 * DAY,
        28 * DAY,
        56 * DAY,
        60 * DAY,
      ]);
      ages['broken.example'] = { kind: 'error', code: 'timeout' };
      await s.lookup('domain:broken.example');
      const waits: number[] = [];
      for (let i = 0; i < 9; i++) {
        await s.drain();
        const [row] = await handle.db
          .select()
          .from(publicAvatars)
          .where(eq(publicAvatars.key, 'domain:broken.example'));
        waits.push(row!.nextCheckAt.getTime() - clock);
        clock = row!.nextCheckAt.getTime();
      }
      expect(waits.map((w) => w / 60_000)).toEqual([10, 20, 40, 80, 160, 320, 640, 1280, 1440]);
      expect(await s.lookup('domain:broken.example')).toEqual({
        status: 'pending',
        retryAfterSeconds: PUBLIC_AVATAR_REFRESH.pendingRetrySeconds,
      });
    });

    it('refreshes an image after 30 days only while asked for, replacing it only on change', async () => {
      const s = service();
      iconSite('fresh2.example');
      await s.lookup('domain:fresh2.example');
      await s.drain();
      // Asked for within 30 days: refreshed; same bytes, same image.
      clock = START + 20 * DAY;
      await s.lookup('domain:fresh2.example');
      clock = START + 31 * DAY;
      expect(await s.drain()).toBe(1);
      expect(await s.lookup('domain:fresh2.example')).toMatchObject({ image: sha(icon) });
      // A new icon replaces it at the next refresh.
      const next = pngBytes(192, 192);
      iconSite('fresh2.example', next);
      clock = START + 50 * DAY;
      await s.lookup('domain:fresh2.example');
      clock = START + 62 * DAY;
      expect(await s.drain()).toBe(1);
      expect(await s.lookup('domain:fresh2.example')).toMatchObject({ image: sha(next) });
      // Nobody asks for 30 days: no refresh.
      clock = START + 130 * DAY;
      expect(await s.drain()).toBe(0);
    });

    describe('with an upstream', () => {
      const upstream: AvatarUpstream = {
        mode: 'remote',
        url: 'https://api.upstream.test',
        imageBase: 'https://img.upstream.test/',
      };
      const logo = pngBytes(96, 96);

      it('asks the upstream, downloads the image once and serves it from here', async () => {
        const s = service(upstream);
        upstreamAnswers['domain:brand.example'] = {
          status: 'found',
          image: sha(logo),
          url: `https://img.upstream.test/${sha(logo)}`,
          kind: 'brand',
          mimeType: 'image/png',
          domainAge: 'unknown',
        };
        routes[`https://img.upstream.test/${sha(logo)}`] = () => ({
          status: 200,
          body: logo,
          type: 'image/png',
        });
        await s.lookup('domain:brand.example');
        await s.drain();
        expect(await s.lookup('domain:brand.example')).toEqual({
          status: 'found',
          image: sha(logo),
          url: `${BASE}${sha(logo)}`,
          kind: 'brand',
          mimeType: 'image/png',
          domainAge: 'unknown',
        });
        expect(fetched).toEqual([
          'https://api.upstream.test/v1/public/avatars/lookup?k=domain%3Abrand.example',
          `https://img.upstream.test/${sha(logo)}`,
        ]);
      });

      it('bounds the upstream retry and re-checks an image reported as another type', async () => {
        const s = service(upstream);
        upstreamAnswers['domain:wait.example'] = { status: 'pending', retryAfterSeconds: 1 };
        await s.lookup('domain:wait.example');
        await s.drain();
        let [row] = await handle.db.select().from(publicAvatars);
        expect(row!.nextCheckAt.getTime() - clock).toBe(30_000);
        upstreamAnswers['domain:wait.example'] = {
          status: 'pending',
          retryAfterSeconds: 10_000_000,
        };
        clock += 30_000;
        await s.drain();
        [row] = await handle.db.select().from(publicAvatars);
        expect(row!.nextCheckAt.getTime() - clock).toBe(DAY);

        upstreamAnswers['domain:brand.example'] = {
          status: 'found',
          image: sha(logo),
          url: `https://img.upstream.test/${sha(logo)}`,
          kind: 'brand',
          mimeType: 'image/png',
          domainAge: 'established',
        };
        routes[`https://img.upstream.test/${sha(logo)}`] = () => ({
          status: 200,
          body: logo,
          type: 'image/png',
        });
        await s.lookup('domain:brand.example');
        await s.drain();
        // Same bytes, now claimed to be a WebP: refused, the PNG kept.
        upstreamAnswers['domain:brand.example'] = {
          ...(upstreamAnswers['domain:brand.example'] as object),
          mimeType: 'image/webp',
        };
        clock += 31 * DAY;
        await s.lookup('domain:brand.example');
        await s.drain();
        expect(await s.lookup('domain:brand.example')).toMatchObject({
          status: 'found',
          mimeType: 'image/png',
        });
        const [brand] = await handle.db
          .select()
          .from(publicAvatars)
          .where(eq(publicAvatars.key, 'domain:brand.example'));
        expect(brand!.failures).toBe(1);
      });

      it('refuses an image URL other than the configured base', async () => {
        const s = service(upstream);
        upstreamAnswers['domain:brand.example'] = {
          status: 'found',
          image: sha(logo),
          url: `https://elsewhere.test/${sha(logo)}`,
          kind: 'brand',
          mimeType: 'image/png',
          domainAge: 'established',
        };
        await s.lookup('domain:brand.example');
        await s.drain();
        expect((await s.lookup('domain:brand.example')).status).toBe('pending');
        expect(fetched.filter((url) => url.includes('elsewhere'))).toEqual([]);
      });

      it('never resolves itself when the upstream is down, unless asked to', async () => {
        const s = service(upstream);
        upstreamUp = false;
        iconSite('brand.example');
        await s.lookup('domain:brand.example');
        await s.drain();
        expect(await s.lookup('domain:brand.example')).toMatchObject({ status: 'pending' });
        expect(fetched.every((url) => url.startsWith('https://api.upstream.test/'))).toBe(true);
        // "From this computer": resolve here.
        await s.lookup('domain:brand.example', { upstream: 'local' });
        await s.drain();
        expect(await s.lookup('domain:brand.example', { upstream: 'local' })).toMatchObject({
          status: 'found',
          image: sha(icon),
        });
      });

      it('resolves a Gravatar row along the path of the request, not the one it was made on', async () => {
        const s = service(upstream);
        const hash = gravatarHash('ada@example.com');
        const gravatarUrl = `https://gravatar.com/avatar/${hash}?s=128&d=404&r=g`;
        const face = pngBytes(128, 128);
        routes[gravatarUrl] = () => ({ status: 503 });
        // Made through the upstream, which is down: errored.
        upstreamUp = false;
        expect(await s.lookup(`gravatar:${hash}`)).toMatchObject({ status: 'pending' });
        expect(fetched.filter((url) => url === gravatarUrl)).toEqual([]);
        // "From this computer": resolved here, the upstream not asked again.
        fetched = [];
        routes[gravatarUrl] = () => ({ status: 200, body: face, type: 'image/png' });
        expect(await s.lookup(`gravatar:${hash}`, { upstream: 'local' })).toMatchObject({
          status: 'found',
          image: sha(face),
        });
        expect(fetched).toEqual([gravatarUrl]);

        // The other way: made on this computer (failing), then asked through the service.
        const other = gravatarHash('grace@example.com');
        const otherUrl = `https://gravatar.com/avatar/${other}?s=128&d=404&r=g`;
        routes[otherUrl] = () => ({ status: 503 });
        await s.lookup(`gravatar:${other}`, { upstream: 'local' });
        fetched = [];
        upstreamUp = true;
        upstreamAnswers[`gravatar:${other}`] = { status: 'none' };
        expect(await s.lookup(`gravatar:${other}`)).toEqual({ status: 'none' });
        expect(fetched).toEqual([
          `https://api.upstream.test/v1/public/avatars/lookup?k=gravatar%3A${other}`,
        ]);
      });

      it('moves an unresolved domain row to the path of the latest request', async () => {
        const s = service(upstream);
        iconSite('brand.example');
        await s.lookup('domain:brand.example', { upstream: 'local' });
        // Asked through the service before it resolved: the drain asks the upstream only.
        await s.lookup('domain:brand.example');
        const [row] = await handle.db.select().from(publicAvatars);
        expect(row!.origin).toBe('upstream');
        await s.drain();
        expect(fetched).toEqual([
          'https://api.upstream.test/v1/public/avatars/lookup?k=domain%3Abrand.example',
        ]);
      });
    });

    it('answers pending for a key refused by the per-host queue, without counting a failure', async () => {
      const s = createPublicAvatarService({
        db: handle.db,
        images: blobStoreImages(new FilesystemBlobStore({ root: dir })),
        publicImageBase: BASE,
        fetcher: () => Promise.resolve({ ok: false, code: 'busy' }),
        now: () => clock,
        drainOnMiss: false,
      });
      const hash = gravatarHash('queued@example.com');
      expect(await s.lookup(`gravatar:${hash}`)).toEqual({
        status: 'pending',
        retryAfterSeconds: PUBLIC_AVATAR_REFRESH.pendingRetrySeconds,
      });
      const [row] = await handle.db.select().from(publicAvatars);
      expect(row).toMatchObject({ status: 'pending', failures: 0 });
    });

    it('prunes misses and errors nobody asked for in 90 days', async () => {
      const s = service();
      routes = {};
      await s.lookup(`gravatar:${gravatarHash('gone@example.com')}`);
      iconSite('kept.example');
      await s.lookup('domain:kept.example');
      await s.drain();
      clock = START + 91 * DAY;
      expect(await s.prune()).toBe(1);
      const keys = (await handle.db.select().from(publicAvatars)).map((row) => row.key);
      expect(keys).toEqual(['domain:kept.example']);
    });

    it('writes nothing from a resolution whose lease was taken over', async () => {
      const s = service();
      ages['slow.example'] = { kind: 'dated', registeredAt: new Date(START - 400 * DAY) };
      let release: () => void = () => {};
      const blocked = new Promise<void>((done) => (release = done));
      let claimed: () => void = () => {};
      const fetching = new Promise<void>((done) => (claimed = done));
      routes['https://slow.example/apple-touch-icon.png'] = () => ({
        status: 200,
        body: icon,
        type: 'image/png',
      });
      const slow = createPublicAvatarService({
        db: handle.db,
        images: blobStoreImages(new FilesystemBlobStore({ root: dir })),
        publicImageBase: BASE,
        fetcher: async (url, limits) => {
          claimed();
          await blocked;
          return fetcher(url, limits);
        },
        txt: () => Promise.resolve([]),
        rdap: { age: (domain) => Promise.resolve(ages[domain] ?? { kind: 'unknown' }) },
        now: () => clock,
        drainOnMiss: false,
      });
      await s.lookup('domain:slow.example');
      const draining = slow.drain();
      await fetching;
      // The lease runs out and another process resolves the key (to nothing).
      await handle.db
        .update(publicAvatars)
        .set({ leaseUntil: null, status: 'none', nextCheckAt: new Date(START + 7 * DAY) })
        .where(eq(publicAvatars.key, 'domain:slow.example'));
      release();
      await draining;
      const [row] = await handle.db.select().from(publicAvatars);
      expect(row).toMatchObject({ status: 'none', imageSha256: null });
    });

    it('decides a brand alias by the younger, or less known, of both domains', () => {
      const old = { kind: 'dated', registeredAt: new Date(START - 400 * DAY) } as const;
      const young = { kind: 'dated', registeredAt: new Date(START - 2 * DAY) } as const;
      expect(combineAges([old, young], START)).toEqual(young);
      expect(combineAges([young, old], START)).toEqual(young);
      expect(combineAges([old, { kind: 'unknown' }], START)).toEqual({ kind: 'unknown' });
      expect(combineAges([old, { kind: 'none' }], START)).toEqual({ kind: 'none' });
      expect(combineAges([old, { kind: 'error', code: 'timeout' }], START)).toEqual({
        kind: 'error',
        code: 'timeout',
      });
      expect(combineAges([old], START)).toEqual(old);
    });

    describe('routes', () => {
      let app: FastifyInstance;
      let s: PublicAvatarService;

      beforeAll(async () => {
        s = service();
        const serverConfig = loadServerConfig({ NODE_ENV: 'test' });
        app = await createServer({
          config: serverConfig,
          db: handle.db,
          modules: [
            createPublicAvatarModule({
              service: s,
              lookupEndpoint: true,
              gravatarFloorMs: 0,
              lookupsPerWindow: 30,
              now: () => clock,
            }),
          ],
          deployment: 'embedded',
          serverIdentity: localServerIdentity('embedded', {}, await ensureLocalIdentity(handle.db)),
        });
      });
      afterAll(async () => {
        await app.close();
      });

      const get = (url: string, ip = '203.0.113.7') =>
        app.inject({ method: 'GET', url, remoteAddress: ip });

      it('answers lookups without auth and refuses malformed keys with 400', async () => {
        expect((await get('/v1/public/avatars/lookup?k=domain:gmail.com')).json()).toEqual({
          status: 'none',
        });
        expect(
          (await get('/v1/public/avatars/lookup?k=domain:brand.example')).json(),
        ).toMatchObject({ status: 'pending' });
        for (const bad of [
          '',
          '?k=',
          '?k=domain:mail.brand.example',
          '?k=gravatar:xyz',
          '?k=domain:brand.example&w=1',
          '?k=../../etc/passwd',
        ]) {
          expect((await get(`/v1/public/avatars/lookup${bad}`)).statusCode).toBe(400);
        }
      });

      it('serves found images immutable, nosniff, with the avatar CSP; nothing else', async () => {
        ages['brand.example'] = { kind: 'dated', registeredAt: new Date(START - 400 * DAY) };
        iconSite('brand.example');
        await get('/v1/public/avatars/lookup?k=domain:brand.example', '203.0.113.8');
        await s.drain();
        const r = await get(`/v1/public/avatars/i/${sha(icon)}`, '203.0.113.8');
        expect(r.statusCode).toBe(200);
        expect(r.headers['content-type']).toBe('image/png');
        expect(r.headers['cache-control']).toBe('public, max-age=31536000, immutable');
        expect(r.headers['x-content-type-options']).toBe('nosniff');
        expect(r.headers['content-security-policy']).toBe(AVATAR_CSP);
        expect(Buffer.from(r.rawPayload).equals(icon)).toBe(true);
        expect(
          (await get(`/v1/public/avatars/i/${'0'.repeat(64)}`, '203.0.113.8')).statusCode,
        ).toBe(404);
        expect((await get('/v1/public/avatars/i/..%2f..%2fetc', '203.0.113.8')).statusCode).toBe(
          404,
        );
      });

      it('serves no lookup endpoint unless configured, and keeps a floor on Gravatar answers', async () => {
        const serverConfig = loadServerConfig({ NODE_ENV: 'test' });
        const quiet = await createServer({
          config: serverConfig,
          db: handle.db,
          modules: [createPublicAvatarModule({ service: s, gravatarFloorMs: 150 })],
          deployment: 'embedded',
          serverIdentity: localServerIdentity('embedded', {}, await ensureLocalIdentity(handle.db)),
        });
        expect(
          (
            await quiet.inject({
              method: 'GET',
              url: '/v1/public/avatars/lookup?k=domain:gmail.com',
            })
          ).statusCode,
        ).toBe(404);
        await quiet.close();
        const slow = await createServer({
          config: serverConfig,
          db: handle.db,
          modules: [
            createPublicAvatarModule({ service: s, lookupEndpoint: true, gravatarFloorMs: 150 }),
          ],
          deployment: 'embedded',
          serverIdentity: localServerIdentity('embedded', {}, await ensureLocalIdentity(handle.db)),
        });
        const hash = gravatarHash('ada@example.com');
        await s.lookup(`gravatar:${hash}`);
        const started = Date.now();
        const r = await slow.inject({
          method: 'GET',
          url: `/v1/public/avatars/lookup?k=gravatar:${hash}`,
        });
        expect(r.statusCode).toBe(200);
        expect(Date.now() - started).toBeGreaterThanOrEqual(145);
        await slow.close();
      });

      it('keys the limit of IPv6 clients on their /64', () => {
        expect(clientKey('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64');
        expect(clientKey('2001:db8:1:2::9')).toBe('2001:db8:1:2::/64');
        expect(clientKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
        expect(clientKey('::ffff:203.0.113.9')).toBe('203.0.113.9');
        expect(clientKey('203.0.113.9')).toBe('203.0.113.9');
      });

      it('limits lookups per client address', async () => {
        const codes: number[] = [];
        for (let i = 0; i < 31; i++) {
          codes.push(
            (await get('/v1/public/avatars/lookup?k=domain:gmail.com', '198.51.100.1')).statusCode,
          );
        }
        expect(codes.slice(0, 30).every((c) => c === 200)).toBe(true);
        const limited = await get('/v1/public/avatars/lookup?k=domain:gmail.com', '198.51.100.1');
        expect(limited.statusCode).toBe(429);
        expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
        // Another address is unaffected; the window passes.
        expect(
          (await get('/v1/public/avatars/lookup?k=domain:gmail.com', '198.51.100.2')).statusCode,
        ).toBe(200);
        clock += 61_000;
        expect(
          (await get('/v1/public/avatars/lookup?k=domain:gmail.com', '198.51.100.1')).statusCode,
        ).toBe(200);
      });
    });
  });
}
