// SPDX-License-Identifier: AGPL-3.0-only

// The public avatar service (`PublicAvatarLookup`): company logos and Gravatar pictures, cached
// server-wide in `public_avatars` with their bytes in the public image store (images.ts).
//
// - Domain keys: `lookup` never touches the network. It answers from the table; a miss inserts a
//   `pending` row and starts a background resolution (`drain`), answering `pending`. The table
//   is the queue: the in-process drain runs right after a miss, and the `public-avatars.resolve`
//   job (module.ts) drains whatever is due every minute, refreshes included. A row is leased
//   while it resolves, so several server processes on one database never resolve one key twice.
// - Gravatar keys resolve on the request itself (bounded by the fetch timeout, concurrent
//   requests for one key sharing one resolution), so a key nobody asked for before answers the
//   same as a cached one: the public endpoint can't be used to learn whether some user of this
//   service gets mail from a known address. Every `pending` carries the same `retryAfterSeconds`.
//   Residual: response time still differs (a cold key waits for Gravatar), and a domain key's
//   first answer is `pending` where a cached one is `found`/`none`; domains are low-sensitivity
//   (whether some user gets mail from a company), hashes of addresses are not.
// - Resolving (`origin = 'self'`): Gravatar by hash; a domain first by RDAP age (under 30 days
//   answers `none` until it turns 30 and fetches nothing else), then a square website icon,
//   then BIMI, then a non-square website icon. With `AVATAR_UPSTREAM` (`origin = 'upstream'`)
//   the upstream's lookup endpoint answers instead and each found image is downloaded once into
//   this server's store.
// - Refresh: found images after 30 days, only while some server still asks for them (a lookup
//   in the last 30 days); nothing found after 7 days, doubling to 60; errors after 10 minutes,
//   doubling to a day. An image is replaced only when its sha256 changes.
// - An unreachable upstream leaves cached answers as they are and backs off; this server never
//   falls back to resolving itself unless the caller asks for that (`upstream: 'local'`).
// - Where a row resolves (`origin`) is the path its latest asker chose: every lookup with another
//   choice moves it there before anything resolves it, and background refreshes use it. A row
//   can't know user settings, so a user who switches to "From this computer" moves each key when
//   it is next asked for (at delivery); until then a key last asked for through the upstream is
//   refreshed through the upstream, which only learns again what it already knew.
import { PublicAvatarKey, type PublicAvatarLookupResponse } from '@cophrase/contracts';
import { publicAvatars, type Database, type PublicAvatarMimeType } from '@cophrase/db';
import { and, asc, eq, gte, inArray, isNull, lt, lte, or } from 'drizzle-orm';
import { createAvatarFetcher, type AvatarFetchOptions, type AvatarFetcher } from '../fetch.ts';
import type { AvatarSourceOutcome, AvatarUpstream, PublicAvatarLookup } from '../source.ts';
import { fetchBimiLogo, systemTxt, type TxtLookup } from './bimi.ts';
import {
  brandTarget,
  isConsumerMailDomain,
  organizationalDomain,
  registrableDomain,
} from './domains.ts';
import { fetchGravatarByHash } from './gravatar.ts';
import { fetchWebsiteIcon } from './icons.ts';
import type { PublicAvatarImageStore } from './images.ts';
import { limitFetcher } from './limits.ts';
import { createRdapClient, type DomainAge, type RdapClient } from './rdap.ts';
import {
  createUpstreamClient,
  validateImage,
  type UpstreamClient,
  type UpstreamFetch,
} from './upstream.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const PUBLIC_AVATAR_REFRESH = {
  /** A found image is checked again after this, while still asked for. */
  imageMs: 30 * DAY,
  /** Rows nobody asked for in this long are not refreshed until asked again. */
  requestedWithinMs: 30 * DAY,
  /** Domains younger than this answer `none`. */
  minDomainAgeMs: 30 * DAY,
  noneMs: 7 * DAY,
  noneMaxMs: 60 * DAY,
  errorMs: 10 * MINUTE,
  errorMaxMs: DAY,
  /** How long a resolving process holds a row. */
  leaseMs: 2 * MINUTE,
  /** `retryAfterSeconds` of a fresh miss. */
  pendingRetrySeconds: 30,
  /** `last_requested_at` is written at most this often per row. */
  touchEveryMs: DAY,
  /** `none` and `error` rows nobody asked for in this long are deleted by the job. */
  pruneAfterMs: 90 * DAY,
  /** Bounds of an upstream's `retryAfterSeconds`. */
  upstreamRetryMinSeconds: 30,
  upstreamRetryMaxSeconds: DAY / 1000,
} as const;

type Row = typeof publicAvatars.$inferSelect;
type Update = Partial<typeof publicAvatars.$inferInsert>;

const NONE: PublicAvatarLookupResponse = { status: 'none' };
/** Every `pending` answer is the same (no hint of how long a key has been known). */
const PENDING: PublicAvatarLookupResponse = {
  status: 'pending',
  retryAfterSeconds: PUBLIC_AVATAR_REFRESH.pendingRetrySeconds,
};

export interface PublicAvatarServiceOptions {
  /** The database; or `attach` it later (the module does when the server boots). */
  db?: Database;
  images: PublicAvatarImageStore;
  /**
   * What this server reports to its own clients (`AvatarsCapability.publicImageBase`), ending in
   * `/`: an absolute URL when images are served from their own domain, else this server's
   * relative `/v1/public/avatars/i/` (clients load it through their transport, the desktop
   * through `cophrase://`).
   */
  publicImageBase: string;
  /**
   * Absolute prefix of the `url` in lookup answers (the contract needs an absolute URL; another
   * server downloads from it). Default `publicImageBase` when that is absolute.
   */
  imageUrlBase?: string;
  /** Default: resolve on this server. */
  upstream?: AvatarUpstream;
  /** The upstream client's fetch (tests); default the platform `fetch`. */
  upstreamFetch?: UpstreamFetch;
  /** Replaces the SSRF-safe fetcher (tests); the limits still apply around it. */
  fetcher?: AvatarFetcher;
  /** Seams of the SSRF-safe fetcher (resolver, dialer, timeout). */
  fetch?: AvatarFetchOptions;
  /** TXT lookups for BIMI and DMARC; default the system resolver. */
  txt?: TxtLookup;
  /** RDAP; default IANA's bootstrap through the fetcher. */
  rdap?: RdapClient;
  now?: () => number;
  /** Requests in flight at once (default 4, one per remote host). */
  maxConcurrentFetches?: number;
  /** Keys resolved at once by one drain (default 4). */
  maxConcurrentKeys?: number;
  /** Background resolution failures (the row stays due and is retried). */
  onError?: (error: unknown) => void;
  /** Start a drain right after a miss (default true; tests drain by hand). */
  drainOnMiss?: boolean;
}

export interface PublicAvatarImage {
  bytes: Uint8Array;
  mimeType: PublicAvatarMimeType;
}

export interface PublicAvatarService extends PublicAvatarLookup {
  readonly upstream: AvatarUpstream;
  attach(db: Database): void;
  /** Resolves due rows (misses, refreshes, retries); returns how many it resolved. */
  drain(options?: { db?: Database; signal?: AbortSignal; limit?: number }): Promise<number>;
  /** Waits for the background drain started by misses. */
  idle(): Promise<void>;
  /** Deletes `none` and `error` rows nobody asked for in 90 days; returns how many. */
  prune(options?: { db?: Database }): Promise<number>;
  /** A found image by sha256 (only images some row still names). */
  image(sha256: string): Promise<PublicAvatarImage | null>;
}

/** Back-off after `count` consecutive misses or failures (count ≥ 1). */
function backoff(base: number, max: number, count: number): number {
  return Math.min(max, base * 2 ** Math.max(0, Math.min(count - 1, 20)));
}

/** The key the cache uses for `raw`, or null when it is not eligible for a lookup. */
export function normalizePublicKey(raw: string): PublicAvatarKey | null {
  const parsed = PublicAvatarKey.safeParse(raw);
  if (!parsed.success) return null;
  const key = parsed.data;
  if (!key.startsWith('domain:')) return key;
  const domain = key.slice('domain:'.length);
  // Keys name organizational domains (the sending one: a brand alias is applied when resolving,
  // so the sending domain's own age is still checked); consumer mail domains are never brands.
  if (registrableDomain(domain) !== domain || isConsumerMailDomain(domain)) return null;
  const target = brandTarget(domain);
  if (isConsumerMailDomain(target)) return null;
  return key;
}

/**
 * The age that decides for a sending domain and its brand alias target: any failure or unknown
 * domain decides first, then the younger of two dates (a fresh sending domain can't borrow an
 * old brand's age), then `unknown` when either registry has no RDAP.
 */
export function combineAges(ages: readonly DomainAge[], at: number): DomainAge {
  const error = ages.find((age) => age.kind === 'error');
  if (error) return error;
  if (ages.some((age) => age.kind === 'none')) return { kind: 'none' };
  let youngest: Extract<DomainAge, { kind: 'dated' }> | undefined;
  for (const age of ages) {
    if (age.kind === 'dated' && (!youngest || age.registeredAt > youngest.registeredAt)) {
      youngest = age;
    }
  }
  if (youngest && youngest.registeredAt.getTime() + PUBLIC_AVATAR_REFRESH.minDomainAgeMs > at) {
    return youngest;
  }
  if (ages.some((age) => age.kind === 'unknown')) return { kind: 'unknown' };
  return youngest ?? { kind: 'unknown' };
}

export function createPublicAvatarService(
  options: PublicAvatarServiceOptions,
): PublicAvatarService {
  const now = options.now ?? Date.now;
  const upstreamSetting: AvatarUpstream = options.upstream ?? { mode: 'self' };
  const slash = (value: string) => (value.endsWith('/') ? value : `${value}/`);
  const reportedBase = slash(options.publicImageBase);
  const base = slash(options.imageUrlBase ?? options.publicImageBase);
  if (!/^https?:\/\//.test(base)) {
    throw new Error('The public avatar service needs an absolute image URL base (imageUrlBase)');
  }
  const fetcher = limitFetcher(options.fetcher ?? createAvatarFetcher(options.fetch), {
    maxConcurrent: options.maxConcurrentFetches ?? 4,
  });
  const txt = options.txt ?? systemTxt;
  const rdap = options.rdap ?? createRdapClient({ fetcher, now });
  const upstream: UpstreamClient | null =
    upstreamSetting.mode === 'remote'
      ? createUpstreamClient({
          url: upstreamSetting.url,
          imageBase: upstreamSetting.imageBase,
          fetcher,
          ...(options.upstreamFetch ? { fetch: options.upstreamFetch } : {}),
        })
      : null;
  const maxKeys = options.maxConcurrentKeys ?? 4;
  let attached: Database | undefined = options.db;
  let running: Promise<void> | null = null;
  let again = false;

  const answer = (row: Row, at: number): PublicAvatarLookupResponse => {
    if (row.status === 'found' && row.imageSha256 && row.mimeType) {
      const domain = row.key.startsWith('domain:');
      if (
        domain &&
        row.registeredAt &&
        row.registeredAt.getTime() + PUBLIC_AVATAR_REFRESH.minDomainAgeMs > at
      ) {
        return NONE;
      }
      return {
        status: 'found',
        image: row.imageSha256,
        url: `${base}${row.imageSha256}`,
        kind: domain ? 'brand' : 'gravatar',
        mimeType: row.mimeType,
        ...(domain ? { domainAge: row.rdap === 'dated' ? 'established' : 'unknown' } : {}),
      };
    }
    if (row.status === 'none') return NONE;
    return PENDING;
  };

  /** Gravatar keys: resolves `key` now unless another process holds it; the row afterwards. */
  const inflight = new Map<string, Promise<Row | undefined>>();
  const resolveNow = (
    db: Database,
    key: string,
    origin: Row['origin'],
  ): Promise<Row | undefined> => {
    // Shared only between lookups that chose the same path.
    const slot = `${origin}|${key}`;
    const shared = inflight.get(slot);
    if (shared) return shared;
    const work = (async () => {
      const at = new Date(now());
      const [claimed] = await db
        .update(publicAvatars)
        // The row resolves along the path this request chose, whatever it was made under.
        .set({ origin, leaseUntil: new Date(at.getTime() + PUBLIC_AVATAR_REFRESH.leaseMs) })
        .where(
          and(
            eq(publicAvatars.key, key),
            or(isNull(publicAvatars.leaseUntil), lt(publicAvatars.leaseUntil, at)),
          ),
        )
        .returning();
      if (claimed) await resolveRow(db, claimed);
      const [row] = await db.select().from(publicAvatars).where(eq(publicAvatars.key, key));
      return row;
    })().finally(() => inflight.delete(slot));
    inflight.set(slot, work);
    return work;
  };

  const kick = () => {
    if (options.drainOnMiss === false || !attached) return;
    if (running) {
      again = true;
      return;
    }
    running = (async () => {
      do {
        again = false;
        try {
          await service.drain();
        } catch (error) {
          options.onError?.(error);
        }
      } while (again);
    })().finally(() => {
      running = null;
    });
  };

  /** A source outcome as the row's next state. */
  const settle = async (row: Row, outcome: AvatarSourceOutcome, facts: Update): Promise<Update> => {
    const at = now();
    if (outcome.kind === 'image') {
      const sha256 = await options.images.put(outcome.image.bytes, outcome.image.mimeType);
      return {
        ...facts,
        status: 'found',
        imageSha256: sha256,
        mimeType: outcome.image.mimeType,
        failures: 0,
        misses: 0,
        nextCheckAt: new Date(at + PUBLIC_AVATAR_REFRESH.imageMs),
      };
    }
    if (outcome.kind === 'none') {
      const misses = row.misses + 1;
      return {
        ...facts,
        status: 'none',
        imageSha256: null,
        mimeType: null,
        source: null,
        failures: 0,
        misses,
        nextCheckAt: new Date(
          at + backoff(PUBLIC_AVATAR_REFRESH.noneMs, PUBLIC_AVATAR_REFRESH.noneMaxMs, misses),
        ),
      };
    }
    // Refused by our own per-host queue cap: not the source's failure, try again shortly.
    if (outcome.code === 'busy') {
      return { nextCheckAt: new Date(at + PUBLIC_AVATAR_REFRESH.pendingRetrySeconds * 1000) };
    }
    const failures = row.failures + 1;
    const wait = Math.max(
      outcome.retryAfterMs ?? 0,
      backoff(PUBLIC_AVATAR_REFRESH.errorMs, PUBLIC_AVATAR_REFRESH.errorMaxMs, failures),
    );
    return {
      ...facts,
      // A failed refresh keeps the image it had.
      status: row.status === 'found' ? 'found' : 'error',
      failures,
      nextCheckAt: new Date(at + Math.min(wait, PUBLIC_AVATAR_REFRESH.errorMaxMs)),
    };
  };

  const resolveSelf = async (row: Row): Promise<Update> => {
    if (row.key.startsWith('gravatar:')) {
      const outcome = await fetchGravatarByHash(fetcher, row.key.slice('gravatar:'.length));
      return settle(row, outcome, { source: outcome.kind === 'image' ? 'gravatar' : row.source });
    }
    const org = row.key.slice('domain:'.length);
    // A brand alias shows the target's logo, but only once both domains pass the age rule.
    const target = brandTarget(org);
    const age = combineAges(
      await Promise.all(target === org ? [rdap.age(org)] : [rdap.age(org), rdap.age(target)]),
      now(),
    );
    if (age.kind === 'error') return settle(row, age, {});
    if (age.kind === 'none')
      return settle(row, { kind: 'none' }, { rdap: null, registeredAt: null });
    const facts: Update =
      age.kind === 'dated'
        ? { rdap: 'dated', registeredAt: age.registeredAt }
        : { rdap: 'unknown', registeredAt: null };
    if (age.kind === 'dated') {
      const turns30 = age.registeredAt.getTime() + PUBLIC_AVATAR_REFRESH.minDomainAgeMs;
      if (turns30 > now()) {
        // Too new to show a logo: nothing else is fetched until it turns 30 days.
        return {
          ...facts,
          status: 'none',
          imageSha256: null,
          mimeType: null,
          source: null,
          failures: 0,
          misses: 0,
          nextCheckAt: new Date(turns30 + MINUTE),
        };
      }
    }
    // The website icon first: a square one is the brand's mark, made for small sizes. BIMI
    // logos are often wordmarks (AppSumo's), so BIMI comes next, and a non-square icon (a
    // cropped circle would cut it) is the last resort.
    const icon = await fetchWebsiteIcon(fetcher, target);
    const iconImage = icon.kind === 'image' ? { kind: icon.kind, image: icon.image } : null;
    if (iconImage && icon.kind === 'image' && icon.square) {
      return settle(row, iconImage, { ...facts, source: 'website_icon', iconFound: true });
    }
    const bimi = await fetchBimiLogo(fetcher, txt, target);
    const iconFound = iconImage ? true : icon.kind === 'none' ? false : null;
    if (bimi.kind === 'image') {
      return settle(row, bimi, { ...facts, source: 'bimi', bimiFound: true, iconFound });
    }
    const bimiFound = bimi.kind === 'none' ? false : null;
    if (iconImage) {
      return settle(row, iconImage, { ...facts, source: 'website_icon', bimiFound, iconFound });
    }
    // Something failed and nothing was found: retry soon rather than cache a miss for a week.
    const failed = bimi.kind === 'error' ? bimi : icon.kind === 'error' ? icon : null;
    return settle(row, failed ?? { kind: 'none' }, { ...facts, bimiFound, iconFound });
  };

  const resolveUpstream = async (row: Row, client: UpstreamClient): Promise<Update> => {
    const asked = await client.lookup(row.key);
    if (asked.kind === 'error') return settle(row, asked, {});
    const response = asked.response;
    if (response.status === 'pending') {
      const seconds = Math.min(
        PUBLIC_AVATAR_REFRESH.upstreamRetryMaxSeconds,
        Math.max(PUBLIC_AVATAR_REFRESH.upstreamRetryMinSeconds, response.retryAfterSeconds),
      );
      return { nextCheckAt: new Date(now() + seconds * 1000), failures: 0 };
    }
    if (response.status === 'none') return settle(row, { kind: 'none' }, {});
    const facts: Update = row.key.startsWith('domain:')
      ? { rdap: response.domainAge === 'established' ? 'dated' : 'unknown', registeredAt: null }
      : { source: 'gravatar' };
    if (row.status === 'found' && row.imageSha256 === response.image) {
      const bytes = await stored(response.image);
      // The same bytes reported as another type are checked again as that type.
      if (row.mimeType !== response.mimeType) {
        const refused = validateImage(bytes, response.mimeType, response.kind);
        if (refused) return settle(row, { kind: 'error', code: refused }, {});
      }
      return settle(row, { kind: 'image', image: { mimeType: response.mimeType, bytes } }, facts);
    }
    const image = await client.image(response);
    if (!image.ok) return settle(row, { kind: 'error', code: image.code }, {});
    return settle(
      row,
      { kind: 'image', image: { mimeType: response.mimeType, bytes: image.bytes } },
      facts,
    );
  };

  /** Bytes already in the store (a refresh that found the same image writes nothing new). */
  const stored = async (sha256: string): Promise<Uint8Array> => {
    const bytes = await options.images.get(sha256);
    if (!bytes) throw new Error('public avatar image missing from the store');
    return bytes;
  };

  const resolveRow = async (db: Database, row: Row): Promise<void> => {
    let update: Update;
    try {
      update =
        row.origin === 'upstream' && upstream
          ? await resolveUpstream(row, upstream)
          : await resolveSelf(row);
    } catch (error) {
      options.onError?.(error);
      update = await settle(row, { kind: 'error', code: 'internal' }, {});
    }
    const at = new Date(now());
    // Fenced by this claim's lease: a process whose lease ran out writes nothing.
    await db
      .update(publicAvatars)
      .set({ ...update, checkedAt: at, leaseUntil: null, updatedAt: at })
      .where(
        and(
          eq(publicAvatars.key, row.key),
          row.leaseUntil
            ? eq(publicAvatars.leaseUntil, row.leaseUntil)
            : isNull(publicAvatars.leaseUntil),
        ),
      );
  };

  const service: PublicAvatarService = {
    upstream: upstreamSetting,
    publicImageBase: reportedBase,
    organizationalDomain,
    isConsumerMailDomain,

    attach(db) {
      attached = db;
    },

    async lookup(raw, lookupOptions) {
      const key = normalizePublicKey(raw);
      if (!key) return NONE;
      const db = attached;
      if (!db) return PENDING;
      const at = now();
      const atDate = new Date(at);
      const wantsLocal = lookupOptions?.upstream === 'local';
      const origin = upstream && !wantsLocal ? 'upstream' : 'self';
      const [row] = await db.select().from(publicAvatars).where(eq(publicAvatars.key, key));
      if (!row) {
        await db
          .insert(publicAvatars)
          .values({
            key,
            status: 'pending',
            origin,
            nextCheckAt: atDate,
            lastRequestedAt: atDate,
          })
          .onConflictDoNothing();
        if (key.startsWith('gravatar:')) {
          const resolved = await resolveNow(db, key, origin);
          return resolved ? answer(resolved, now()) : PENDING;
        }
        kick();
        return PENDING;
      }
      // The row follows the latest asker's choice of where lookups go, before anything resolves
      // it (here or in the drain); an unresolved row switching paths is due at once.
      const unresolved = row.status === 'pending' || row.status === 'error';
      const switched = row.origin !== origin;
      const reroute = switched && unresolved;
      const touch = at - row.lastRequestedAt.getTime() >= PUBLIC_AVATAR_REFRESH.touchEveryMs;
      if (touch || switched) {
        await db
          .update(publicAvatars)
          .set({
            ...(touch ? { lastRequestedAt: atDate } : {}),
            ...(switched ? { origin } : {}),
            ...(reroute ? { nextCheckAt: atDate, failures: 0 } : {}),
          })
          .where(eq(publicAvatars.key, key));
      }
      const due = reroute || row.nextCheckAt.getTime() <= at;
      if (key.startsWith('gravatar:') && unresolved && due) {
        const resolved = await resolveNow(db, key, origin);
        return resolved ? answer(resolved, now()) : PENDING;
      }
      // A stale row asked for again may be due now.
      if ((touch || switched) && due) kick();
      return answer(row, at);
    },

    async drain(drainOptions = {}) {
      const db = drainOptions.db ?? attached;
      if (!db) return 0;
      attached ??= db;
      const limit = drainOptions.limit ?? 50;
      let resolved = 0;
      while (resolved < limit && !drainOptions.signal?.aborted) {
        const at = new Date(now());
        const due = await db
          .select({ key: publicAvatars.key })
          .from(publicAvatars)
          .where(
            and(
              lte(publicAvatars.nextCheckAt, at),
              or(isNull(publicAvatars.leaseUntil), lt(publicAvatars.leaseUntil, at)),
              gte(
                publicAvatars.lastRequestedAt,
                new Date(at.getTime() - PUBLIC_AVATAR_REFRESH.requestedWithinMs),
              ),
            ),
          )
          .orderBy(asc(publicAvatars.nextCheckAt))
          .limit(Math.min(maxKeys, limit - resolved));
        if (due.length === 0) break;
        const claimed = await Promise.all(
          due.map(async ({ key }) => {
            const [row] = await db
              .update(publicAvatars)
              .set({ leaseUntil: new Date(at.getTime() + PUBLIC_AVATAR_REFRESH.leaseMs) })
              .where(
                and(
                  eq(publicAvatars.key, key),
                  lte(publicAvatars.nextCheckAt, at),
                  or(isNull(publicAvatars.leaseUntil), lt(publicAvatars.leaseUntil, at)),
                ),
              )
              .returning();
            return row;
          }),
        );
        const rows = claimed.filter((row): row is Row => row !== undefined);
        if (rows.length === 0) break;
        await Promise.all(rows.map((row) => resolveRow(db, row)));
        resolved += rows.length;
      }
      return resolved;
    },

    async prune(pruneOptions = {}) {
      const db = pruneOptions.db ?? attached;
      if (!db) return 0;
      const before = new Date(now() - PUBLIC_AVATAR_REFRESH.pruneAfterMs);
      const removed = await db
        .delete(publicAvatars)
        .where(
          and(
            inArray(publicAvatars.status, ['none', 'error']),
            lt(publicAvatars.lastRequestedAt, before),
          ),
        )
        .returning({ key: publicAvatars.key });
      return removed.length;
    },

    async idle() {
      while (running) await running;
    },

    async image(sha256) {
      const db = attached;
      if (!db || !/^[0-9a-f]{64}$/.test(sha256)) return null;
      const [row] = await db
        .select({ mimeType: publicAvatars.mimeType })
        .from(publicAvatars)
        .where(and(eq(publicAvatars.imageSha256, sha256), eq(publicAvatars.status, 'found')))
        .limit(1);
      if (!row?.mimeType) return null;
      const bytes = await options.images.get(sha256);
      return bytes ? { bytes, mimeType: row.mimeType } : null;
    },
  };
  return service;
}
