// SPDX-License-Identifier: AGPL-3.0-only

// The public avatar module: the two public routes of the lookup service and the job that keeps
// the server-wide cache resolved and fresh. No auth, no workspace, no cookies read.
//
// - `GET /v1/public/avatars/lookup?k=<key>`: `PublicAvatarLookupResponse`, only where the
//   operator serves other servers (`AVATAR_LOOKUP_ENDPOINT`, off by default: on a small server
//   anyone could otherwise learn what its few users receive mail from). The server's own pipeline
//   calls the service in process. A malformed key (not `domain:<org domain>` or
//   `gravatar:<sha256>`, or a subdomain instead of its org domain) is a 400; a consumer mail
//   domain is a valid key that is never a brand, so it answers `none`. A `gravatar:` answer
//   takes at least `GRAVATAR_ANSWER_FLOOR_MS`, so a cached answer and one fetched now (Gravatar
//   usually answers well within it) are harder to tell apart by time.
// - `GET /v1/public/avatars/i/:sha256`: a found public avatar image, by its sha256, from the
//   server-wide image store; immutable for a year, `nosniff`, the avatar CSP.
// Both are also blob routes, so the desktop reaches them through `cophrase://public/avatars/…`.
//
// Neither route writes a request log line (no IPs are kept; Fastify's per-route log level is
// `silent`). An in-process limit per address (IPv6 by its /64) is defence in depth; a CDN or
// proxy in front does the real limiting on a public deployment.
import { isIPv6 } from 'node:net';
import { PublicAvatarKey } from '@cophrase/contracts';
import { defineModule, ServerError, type ModuleApi, type ServerModule } from '@cophrase/server';
import { AVATAR_CSP } from '../routes.ts';
import { PUBLIC_IMAGE_CACHE_CONTROL, servedType } from './images.ts';
import { normalizePublicKey, type PublicAvatarService } from './service.ts';

export const PUBLIC_AVATAR_MODULE_ID = 'public-avatars';
/** Least time a `gravatar:` lookup answer takes on the public route. */
export const GRAVATAR_ANSWER_FLOOR_MS = 500;
export const PUBLIC_AVATAR_RESOLVE_JOB = 'public-avatars.resolve';
export const PUBLIC_AVATAR_LOOKUP_PATH = '/v1/public/avatars/lookup';
export const PUBLIC_AVATAR_IMAGE_PATH = '/v1/public/avatars/i/';

export const PUBLIC_AVATAR_RATE = {
  windowMs: 60_000,
  /** Lookups per client address per window. */
  lookupsPerWindow: 120,
  /** Image reads per client address per window. */
  imagesPerWindow: 600,
  /** Addresses tracked at once; the oldest window is dropped beyond this. */
  maxClients: 10_000,
} as const;

/** Fixed-window counters per client address, in memory only (never logged or stored). */
export class ClientRateLimit {
  readonly #limit: number;
  readonly #windowMs: number;
  readonly #maxClients: number;
  readonly #now: () => number;
  readonly #windows = new Map<string, { start: number; count: number }>();

  constructor(options: {
    limit: number;
    windowMs: number;
    maxClients?: number;
    now?: () => number;
  }) {
    this.#limit = options.limit;
    this.#windowMs = options.windowMs;
    this.#maxClients = options.maxClients ?? PUBLIC_AVATAR_RATE.maxClients;
    this.#now = options.now ?? Date.now;
  }

  /** Counts one request; the seconds to wait when over the limit, else 0. */
  take(client: string): number {
    const at = this.#now();
    let window = this.#windows.get(client);
    if (!window || at - window.start >= this.#windowMs) {
      this.#windows.delete(client);
      window = { start: at, count: 0 };
      this.#windows.set(client, window);
      while (this.#windows.size > this.#maxClients) {
        const oldest = this.#windows.keys().next().value;
        if (oldest === undefined) break;
        this.#windows.delete(oldest);
      }
    }
    window.count += 1;
    if (window.count <= this.#limit) return 0;
    return Math.max(1, Math.ceil((window.start + this.#windowMs - at) / 1000));
  }
}

/**
 * The rate-limit key of a client address: IPv4 as is, IPv6 by its /64 (one host usually holds a
 * whole /64), an IPv4-mapped IPv6 address as its IPv4 address.
 */
export function clientKey(ip: string): string {
  const address = ip
    .replace(/^\[|\]$/g, '')
    .split('%')[0]!
    .toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(address);
  if (mapped) return mapped[1]!;
  if (!isIPv6(address)) return address;
  const [head = '', tail = ''] = address.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = address.includes('::')
    ? [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right]
    : left;
  return `${groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

export interface PublicAvatarModuleOptions {
  service: PublicAvatarService;
  /** Serve `GET /v1/public/avatars/lookup` to other servers (`AVATAR_LOOKUP_ENDPOINT`). */
  lookupEndpoint?: boolean;
  /** Least time of a `gravatar:` answer (default `GRAVATAR_ANSWER_FLOOR_MS`). */
  gravatarFloorMs?: number;
  /** Per-address limits (defaults `PUBLIC_AVATAR_RATE`). */
  lookupsPerWindow?: number;
  imagesPerWindow?: number;
  now?: () => number;
}

export function createPublicAvatarModule(options: PublicAvatarModuleOptions): ServerModule {
  const { service } = options;
  const lookups = new ClientRateLimit({
    limit: options.lookupsPerWindow ?? PUBLIC_AVATAR_RATE.lookupsPerWindow,
    windowMs: PUBLIC_AVATAR_RATE.windowMs,
    ...(options.now ? { now: options.now } : {}),
  });
  const images = new ClientRateLimit({
    limit: options.imagesPerWindow ?? PUBLIC_AVATAR_RATE.imagesPerWindow,
    windowMs: PUBLIC_AVATAR_RATE.windowMs,
    ...(options.now ? { now: options.now } : {}),
  });
  const limited = (wait: number): never => {
    throw new ServerError('rate_limited', 'Too many requests', { retryAfterSeconds: wait });
  };

  const registerLookup = (fastify: ModuleApi['fastify']) => {
    fastify.get(
      PUBLIC_AVATAR_LOOKUP_PATH,
      {
        logLevel: 'silent',
        config: { public: true, blob: true, summary: 'Public avatar lookup (logos, Gravatar)' },
      },
      async (request, reply) => {
        const wait = lookups.take(clientKey(request.ip));
        if (wait > 0) {
          reply.header('retry-after', String(wait));
          limited(wait);
        }
        const query = request.query as Record<string, unknown>;
        const raw = query.k;
        if (
          typeof raw !== 'string' ||
          Object.keys(query).some((name) => name !== 'k') ||
          !PublicAvatarKey.safeParse(raw).success
        ) {
          throw new ServerError('bad_request', 'Invalid avatar key');
        }
        const domain = raw.startsWith('domain:') ? raw.slice('domain:'.length) : null;
        // Keys name organizational domains; consumer mail domains are valid but never brands.
        if (domain && !service.isConsumerMailDomain(domain) && normalizePublicKey(raw) === null) {
          throw new ServerError('bad_request', 'Avatar keys name organizational domains');
        }
        const started = Date.now();
        const answer = await service.lookup(raw);
        if (raw.startsWith('gravatar:')) {
          const left = started + (options.gravatarFloorMs ?? GRAVATAR_ANSWER_FLOOR_MS) - Date.now();
          if (left > 0) await new Promise((resolve) => setTimeout(resolve, left));
        }
        reply.header('cache-control', 'no-store');
        return answer;
      },
    );
  };

  return defineModule({
    id: PUBLIC_AVATAR_MODULE_ID,
    jobs: {
      [PUBLIC_AVATAR_RESOLVE_JOB]: {
        schedule: { everyMs: 60_000 },
        maxAttempts: 1,
        handle: async ({ db, signal }) => {
          await service.drain({ db, signal, limit: 200 });
          await service.prune({ db });
        },
      },
    },
    routes(api) {
      service.attach(api.db);
      if (options.lookupEndpoint) registerLookup(api.fastify);
      api.fastify.get(
        `${PUBLIC_AVATAR_IMAGE_PATH}:sha256`,
        {
          logLevel: 'silent',
          config: { public: true, blob: true, summary: 'A public avatar image' },
        },
        async (request, reply) => {
          const wait = images.take(clientKey(request.ip));
          if (wait > 0) {
            reply.header('retry-after', String(wait));
            limited(wait);
          }
          const { sha256 } = request.params as { sha256?: string };
          const image = sha256 ? await service.image(sha256) : null;
          if (!image) throw new ServerError('not_found', 'No such image');
          reply.header('content-type', servedType(image.mimeType));
          reply.header('content-length', image.bytes.byteLength);
          reply.header('cache-control', PUBLIC_IMAGE_CACHE_CONTROL);
          reply.header('x-content-type-options', 'nosniff');
          reply.header('content-security-policy', AVATAR_CSP);
          reply.header('content-disposition', 'inline');
          return reply.send(Buffer.from(image.bytes));
        },
      );
    },
  });
}
