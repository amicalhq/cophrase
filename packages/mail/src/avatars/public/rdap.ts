// SPDX-License-Identifier: AGPL-3.0-only

// Domain age by RDAP: the registry's RDAP server for a top-level domain comes from IANA's
// bootstrap registry (cached for a day), then `domain/<org domain>` answers with events, of
// which `registration` is the creation date. Both requests go through the SSRF-safe fetcher.
//
// - `dated`: the registration date.
// - `unknown`: the registry has no RDAP service, its answer carries no registration date, or
//   the domain sits under a privately run suffix (no registry dates it).
// - `none`: the registry says the domain doesn't exist.
// - `error`: the lookup failed (retried with back-off).
import type { AvatarFetcher } from '../fetch.ts';
import { underPrivateSuffix } from './domains.ts';

export const RDAP_BOOTSTRAP_URL = 'https://data.iana.org/rdap/dns.json';

export const RDAP_LIMITS = {
  bootstrapMaxBytes: 512 * 1024,
  answerMaxBytes: 128 * 1024,
  bootstrapTtlMs: 24 * 3_600_000,
} as const;

export type DomainAge =
  | { kind: 'dated'; registeredAt: Date }
  | { kind: 'unknown' }
  | { kind: 'none' }
  | { kind: 'error'; code: string };

/** Base URLs by top-level domain (or longer suffix), from the bootstrap file. */
export type RdapBootstrap = Map<string, string>;

export function parseBootstrap(json: string): RdapBootstrap | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  const services = (parsed as { services?: unknown } | null)?.services;
  if (!Array.isArray(services)) return null;
  const map: RdapBootstrap = new Map();
  for (const service of services) {
    if (!Array.isArray(service) || service.length < 2) continue;
    const [suffixes, urls] = service as [unknown, unknown];
    if (!Array.isArray(suffixes) || !Array.isArray(urls)) continue;
    const url = urls.find((u): u is string => typeof u === 'string' && /^https:\/\//i.test(u));
    if (!url) continue;
    for (const suffix of suffixes) {
      if (typeof suffix === 'string')
        map.set(suffix.toLowerCase(), url.endsWith('/') ? url : `${url}/`);
    }
  }
  return map;
}

/** The RDAP base for a domain: its longest suffix listed in the bootstrap file. */
export function rdapBase(bootstrap: RdapBootstrap, domain: string): string | null {
  const labels = domain.toLowerCase().split('.');
  for (let i = 1; i < labels.length; i++) {
    const base = bootstrap.get(labels.slice(i).join('.'));
    if (base) return base;
  }
  return null;
}

/** The `registration` event's date of an RDAP domain answer, or null. */
export function registrationDate(json: string): Date | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  const events = (parsed as { events?: unknown } | null)?.events;
  if (!Array.isArray(events)) return null;
  for (const event of events) {
    const { eventAction, eventDate } = (event ?? {}) as Record<string, unknown>;
    if (eventAction !== 'registration' || typeof eventDate !== 'string') continue;
    const date = new Date(eventDate);
    if (!Number.isNaN(date.getTime())) return date;
  }
  return null;
}

export interface RdapClient {
  age(orgDomain: string): Promise<DomainAge>;
}

export function createRdapClient(options: {
  fetcher: AvatarFetcher;
  now?: () => number;
  bootstrapUrl?: string;
}): RdapClient {
  const now = options.now ?? Date.now;
  let cached: { map: RdapBootstrap; at: number } | null = null;
  let loading: Promise<RdapBootstrap | null> | null = null;

  const bootstrap = async (): Promise<RdapBootstrap | null> => {
    if (cached && now() - cached.at < RDAP_LIMITS.bootstrapTtlMs) return cached.map;
    loading ??= (async () => {
      try {
        const r = await options.fetcher(options.bootstrapUrl ?? RDAP_BOOTSTRAP_URL, {
          maxBytes: RDAP_LIMITS.bootstrapMaxBytes,
          accept: 'application/json',
        });
        const map =
          r.ok && r.status === 200 ? parseBootstrap(new TextDecoder().decode(r.body)) : null;
        if (map) cached = { map, at: now() };
        // A failed refresh keeps using the stale copy.
        return map ?? cached?.map ?? null;
      } finally {
        loading = null;
      }
    })();
    return loading;
  };

  return {
    async age(orgDomain) {
      if (underPrivateSuffix(orgDomain)) return { kind: 'unknown' };
      const map = await bootstrap();
      if (!map) return { kind: 'error', code: 'rdap_bootstrap' };
      const base = rdapBase(map, orgDomain);
      if (!base) return { kind: 'unknown' };
      const r = await options.fetcher(`${base}domain/${encodeURIComponent(orgDomain)}`, {
        maxBytes: RDAP_LIMITS.answerMaxBytes,
        accept: 'application/rdap+json,application/json',
      });
      if (!r.ok) return { kind: 'error', code: r.code };
      if (r.status === 404) return { kind: 'none' };
      if (r.status !== 200) return { kind: 'error', code: `http_${r.status}` };
      const date = registrationDate(new TextDecoder().decode(r.body));
      return date ? { kind: 'dated', registeredAt: date } : { kind: 'unknown' };
    },
  };
}
