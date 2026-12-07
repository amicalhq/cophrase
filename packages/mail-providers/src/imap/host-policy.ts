// SPDX-License-Identifier: AGPL-3.0-only

// Which IMAP servers an adapter may connect to. A server that links user-supplied hosts must not
// become a probe into its own network, so with `allowPrivate: false` the host is resolved once,
// every address is checked against the blocked ranges, and the connection is pinned to the
// validated address (TLS still verifies the certificate against the hostname). Errors never
// include resolved addresses.
import { BlockList, isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';
import { ProviderError } from '../adapter.ts';

export interface ImapHostPolicy {
  /**
   * False where the server must not reach internal addresses: loopback, private, link-local,
   * CGNAT, multicast and metadata addresses are refused. True (the default without a policy) for
   * the desktop app, where a local mail bridge on 127.0.0.1 is legitimate.
   */
  allowPrivate: boolean;
  /** Ports allowed besides 993 and 143. */
  allowedPorts?: number[];
  /** Hostnames (operator overrides) exempt from the address check; still resolved and pinned. */
  allowHosts?: string[];
}

export interface ResolvedAddress {
  address: string;
  family: number;
}

export type HostResolver = (hostname: string) => Promise<ResolvedAddress[]>;

export const DEFAULT_IMAP_PORTS: readonly number[] = [993, 143];

export const defaultResolver: HostResolver = (hostname) =>
  dnsLookup(hostname, { all: true, verbatim: true });

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], // "this network", including 0.0.0.0
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT (also covers 100.100.100.200 metadata)
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, including 169.254.169.254 metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // benchmarking
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved and broadcast
] as const)
  blocked.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b:1::', 48], // local-use NAT64
  ['100::', 64], // discard
  ['fc00::', 7], // ULA, including fd00:ec2::254 metadata
  ['fe80::', 10], // link-local
  ['fec0::', 10], // deprecated site-local
  ['ff00::', 8], // multicast
] as const)
  blocked.addSubnet(network, prefix, 'ipv6');

/** The IPv4 address embedded in an IPv4-mapped IPv6 address (`::ffff:a.b.c.d` or hex form). */
function mappedIpv4(address: string): string | null {
  const lower = address.toLowerCase();
  const dotted = /^(?:0{0,4}:){0,5}:?ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (dotted) return dotted[1]!;
  const hex = /^(?:0{0,4}:){0,5}:?ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (!hex) return null;
  const high = parseInt(hex[1]!, 16);
  const low = parseInt(hex[2]!, 16);
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

/** Whether an IP literal falls in a range refused without `allowPrivate`. */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blocked.check(address, 'ipv4');
  if (family === 6) {
    const v4 = mappedIpv4(address);
    // IPv4-mapped addresses are judged as the IPv4 address they carry. (A BlockList IPv6 rule
    // over ::ffff:0:0/96 would also match every plain IPv4 check, so none is added.)
    if (v4 !== null) return isBlockedAddress(v4);
    return blocked.check(address, 'ipv6');
  }
  return true; // not an IP literal: never "allowed" by accident
}

function refused(label = 'IMAP'): ProviderError {
  return new HostRefusedError(`${label} server address is not allowed`);
}

/** The host or port is refused by the policy (never a network failure). */
export class HostRefusedError extends ProviderError {
  constructor(message: string) {
    super('provider', message);
    this.name = 'HostRefusedError';
  }
}

/** SMTP submission ports: 465 (implicit TLS) and 587 (STARTTLS). Port 25 is never used. */
export const DEFAULT_SMTP_PORTS: readonly number[] = [465, 587];
const RELAY_PORT = 25;

function normalizeHost(host: string): string {
  return host
    .trim()
    .replace(/^\[(.*)\]$/, '$1')
    .replace(/\.$/, '')
    .toLowerCase();
}

/**
 * Applies `policy` to a configured host and port. Returns the address to connect to and the TLS
 * server name (the hostname, or none for an IP literal). Without a policy nothing is checked and
 * the hostname is used as given.
 */
export async function resolveImapHost(
  host: string,
  port: number,
  policy: ImapHostPolicy | undefined,
  resolve: HostResolver = defaultResolver,
): Promise<{ connectHost: string; servername: string | undefined }> {
  if (!policy) return { connectHost: host, servername: undefined };
  const allowedPorts = new Set([...DEFAULT_IMAP_PORTS, ...(policy.allowedPorts ?? [])]);
  if (!Number.isInteger(port) || !allowedPorts.has(port)) {
    throw new HostRefusedError('IMAP server port is not allowed');
  }
  return resolveAddress(host, policy, resolve, 'IMAP');
}

/**
 * The SMTP counterpart of `resolveImapHost`. The port rule applies with or without a policy:
 * 465 and 587 (plus `extraPorts`, which tests use for a local server), never 25. The address
 * rule is the IMAP one (the same policy object serves both).
 */
export async function resolveSmtpHost(
  host: string,
  port: number,
  policy: ImapHostPolicy | undefined,
  resolve: HostResolver = defaultResolver,
  extraPorts: readonly number[] = [],
): Promise<{ connectHost: string; servername: string | undefined }> {
  const allowedPorts = new Set([...DEFAULT_SMTP_PORTS, ...extraPorts]);
  allowedPorts.delete(RELAY_PORT);
  if (!Number.isInteger(port) || !allowedPorts.has(port)) {
    throw new HostRefusedError('SMTP server port is not allowed');
  }
  if (!policy) {
    const hostname = normalizeHost(host);
    if (hostname === '') throw refused('SMTP');
    return { connectHost: hostname, servername: undefined };
  }
  return resolveAddress(host, policy, resolve, 'SMTP');
}

async function resolveAddress(
  host: string,
  policy: ImapHostPolicy,
  resolve: HostResolver,
  label: 'IMAP' | 'SMTP',
): Promise<{ connectHost: string; servername: string | undefined }> {
  const hostname = normalizeHost(host);
  if (hostname === '') throw refused(label);
  const exempt = (policy.allowHosts ?? []).some((h) => normalizeHost(h) === hostname);
  const checkAddress = !policy.allowPrivate && !exempt;

  if (isIP(hostname) !== 0) {
    if (checkAddress && isBlockedAddress(hostname)) throw refused(label);
    return { connectHost: hostname, servername: undefined };
  }
  if (!checkAddress) return { connectHost: host, servername: undefined };

  let addresses: ResolvedAddress[];
  try {
    addresses = await resolve(hostname);
  } catch {
    throw new ProviderError('network', `${label} server name could not be resolved`);
  }
  // Pin to the first acceptable address: the TCP connection never re-resolves the name, so a
  // second answer (DNS rebinding) cannot redirect it.
  const pinned = addresses.find((a) => isIP(a.address) !== 0 && !isBlockedAddress(a.address));
  if (!pinned) throw refused(label);
  return { connectHost: pinned.address, servername: hostname };
}
