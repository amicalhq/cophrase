// SPDX-License-Identifier: AGPL-3.0-only

// Where a provider's `base_url` may point. Outside the desktop app (`deployment: 'remote'`) the
// server must not be turned into a proxy into its own network: the host is resolved and EVERY
// address must be public (the resolved-address policy of mail's safe request client,
// `checkResolvedAddresses`), unless the server config allows private targets
// (`allowPrivateBaseUrls`, for a self-hosted model server). The model calls then connect only to
// the checked address (`pinnedFetch`), so a DNS answer that changes between check and connect
// cannot redirect them. The desktop app allows anything, localhost included (a local model server).
//
// Webhook endpoints reuse the same check with `requireHttps` (outside the desktop app it refuses
// `http:`) and their own private-target option (`allowPrivateWebhookTargets`), through
// `webhookUrlPolicy`.
import type { Deployment } from '@cophrase/contracts';
import type { AiModuleOptions } from '../contribution.ts';
import { checkResolvedAddresses, isForbiddenAddress, type ResolvedAddress } from '@cophrase/mail';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Agent, buildConnector, fetch as undiciFetch } from 'undici';

/** Resolves a hostname to all its addresses (A and AAAA). */
export type HostResolver = (hostname: string) => Promise<ResolvedAddress[]>;

export const systemHostResolver: HostResolver = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((entry) => ({
    address: entry.address,
    family: entry.family,
  }));

export type BaseUrlRefusal =
  'invalid_url' | 'not_http' | 'not_https' | 'credentials' | 'no_address' | 'blocked_address';

export interface BaseUrlPolicy {
  deployment: Deployment;
  /** Outside the desktop app: private, loopback and link-local targets are allowed. */
  allowPrivate: boolean;
  /**
   * Outside the desktop app: refuse `http:` (`not_https`), even when `allowPrivate`. Webhooks set
   * it; provider base URLs do not. The desktop app ignores it (the user's own machine and network).
   */
  requireHttps?: boolean;
  resolve?: HostResolver;
}

export type BaseUrlCheck =
  | {
      ok: true;
      url: URL;
      /** Outside the desktop app: the address the connection must use. Null in the app. */
      pinned: ResolvedAddress | null;
    }
  | { ok: false; reason: BaseUrlRefusal };

/** Names that resolve locally whatever DNS says. */
const LOCAL_NAMES = ['localhost', '.localhost', '.local', '.internal', '.home.arpa', '.lan'];

function bare(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
}

/** URL syntax only: `http:` or `https:`, no credentials. */
export function parseBaseUrl(
  raw: string,
): { ok: true; url: URL } | { ok: false; reason: BaseUrlRefusal } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    return { ok: false, reason: 'not_http' };
  if (url.username !== '' || url.password !== '') return { ok: false, reason: 'credentials' };
  if (url.hostname === '') return { ok: false, reason: 'invalid_url' };
  return { ok: true, url };
}

/**
 * Checks a base URL for a call or a save. Outside the desktop app without `allowPrivate`, local
 * names, IP literals and hostnames with any non-public address are refused. With `allowPrivate`,
 * the host is still resolved once and the connection pinned to that address.
 */
export async function checkBaseUrl(raw: string, policy: BaseUrlPolicy): Promise<BaseUrlCheck> {
  const parsed = parseBaseUrl(raw);
  if (!parsed.ok) return parsed;
  const { url } = parsed;
  if (policy.deployment === 'embedded') return { ok: true, url, pinned: null };
  if (policy.requireHttps && url.protocol !== 'https:') return { ok: false, reason: 'not_https' };

  const host = bare(url.hostname);
  if (
    !policy.allowPrivate &&
    LOCAL_NAMES.some((name) => host === name || (name.startsWith('.') && host.endsWith(name)))
  ) {
    return { ok: false, reason: 'blocked_address' };
  }
  const family = isIP(host);
  if (family !== 0) {
    if (!policy.allowPrivate && isForbiddenAddress(host)) {
      return { ok: false, reason: 'blocked_address' };
    }
    return { ok: true, url, pinned: { address: host, family } };
  }
  let addresses: ResolvedAddress[];
  try {
    addresses = (await (policy.resolve ?? systemHostResolver)(host)).filter(
      (entry) => isIP(entry.address) !== 0,
    );
  } catch {
    return { ok: false, reason: 'no_address' };
  }
  if (policy.allowPrivate) {
    const first = addresses[0];
    return first ? { ok: true, url, pinned: first } : { ok: false, reason: 'no_address' };
  }
  const checked = checkResolvedAddresses(addresses);
  return checked.ok ? { ok: true, url, pinned: checked.pinned } : checked;
}

/**
 * The egress policy for webhook endpoints: `https:` only outside the desktop app, private targets
 * only with `allowPrivateWebhookTargets` (separate from `allowPrivateBaseUrls`, default off).
 * Checked on save and before every delivery; deliveries connect through `pinnedFetch` to the
 * checked address.
 */
export function webhookUrlPolicy(
  options: Pick<AiModuleOptions, 'allowPrivateWebhookTargets' | 'deployment' | 'resolveHost'>,
  deployment?: Deployment,
): BaseUrlPolicy {
  return {
    deployment: deployment ?? options.deployment ?? 'remote',
    allowPrivate: options.allowPrivateWebhookTargets ?? false,
    requireHttps: true,
    ...(options.resolveHost ? { resolve: options.resolveHost } : {}),
  };
}

/** Agents by host and pinned address, reused across calls; the oldest is closed past the cap. */
const agents = new Map<string, Agent>();
const MAX_AGENTS = 32;

function pinnedAgent(host: string, pinned: ResolvedAddress): Agent {
  const key = `${host}\n${pinned.address}`;
  const cached = agents.get(key);
  if (cached) {
    // Most recently used last.
    agents.delete(key);
    agents.set(key, cached);
    return cached;
  }
  const base = buildConnector({});
  const agent = new Agent({
    connect: (options, callback) => {
      if (bare(options.hostname) !== host) {
        callback(new Error('blocked_address'), null);
        return;
      }
      base(
        {
          ...options,
          hostname: pinned.address,
          ...(isIP(host) === 0 ? { servername: options.servername ?? host } : {}),
        },
        callback,
      );
    },
  });
  agents.set(key, agent);
  while (agents.size > MAX_AGENTS) {
    const [oldestKey, oldest] = agents.entries().next().value!;
    agents.delete(oldestKey);
    void oldest.close().catch(() => {});
  }
  return agent;
}

/** Pinned agents currently cached (tests). */
export function pinnedAgentCount(): number {
  return agents.size;
}

/**
 * A fetch that connects only to `pinned` for `hostname` (TLS still verifies the certificate
 * against the hostname) and refuses any other host. Redirects are refused outright
 * (`redirect: 'error'`): a model endpoint has no reason to send one, and following it would
 * leave the checked address.
 */
export function pinnedFetch(hostname: string, pinned: ResolvedAddress): typeof globalThis.fetch {
  const agent = pinnedAgent(bare(hostname), pinned);
  return ((input: Parameters<typeof undiciFetch>[0], init?: Parameters<typeof undiciFetch>[1]) =>
    undiciFetch(input, {
      ...init,
      redirect: 'error',
      dispatcher: agent,
    })) as unknown as typeof globalThis.fetch;
}
