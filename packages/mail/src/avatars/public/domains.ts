// SPDX-License-Identifier: AGPL-3.0-only

// Domains of public avatar keys, on the server only: the organizational domain by the Public
// Suffix List (`tldts`, with the list's private section, so `site.pages.example` stays its own
// domain), the brand alias map, and the consumer mail domain list.
import { getDomain } from 'tldts';
import { BRAND_ALIASES } from './brand-aliases.ts';
import { CONSUMER_MAIL_DOMAINS } from './consumer-domains.ts';

/** A lowercase DNS name with an alphabetic top-level label (the `domain:` key grammar). */
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

const CONSUMER = new Set(CONSUMER_MAIL_DOMAINS);

function normalize(domain: string): string | null {
  const d = domain.trim().toLowerCase().replace(/\.$/, '');
  return DOMAIN.test(d) ? d : null;
}

/** The registrable domain by the Public Suffix List (private section included), or null. */
export function registrableDomain(domain: string): string | null {
  const d = normalize(domain);
  if (!d) return null;
  const org = getDomain(d, { allowPrivateDomains: true });
  return org && DOMAIN.test(org) ? org : null;
}

/**
 * True when the domain's registrable domain sits under a privately run suffix (a hosting
 * platform's), not an ICANN registry: no registry knows when it was made, so RDAP can't date it.
 */
export function underPrivateSuffix(domain: string): boolean {
  const d = normalize(domain);
  if (!d) return false;
  return getDomain(d, { allowPrivateDomains: true }) !== getDomain(d);
}

/**
 * Organizational domain by the Public Suffix List, or null: the key of a domain lookup. Brand
 * aliases are not applied here; the service applies them when it resolves (`brandTarget`) and
 * still checks the sending domain's own age.
 */
export function organizationalDomain(domain: string): string | null {
  return registrableDomain(domain);
}

/** The org domain whose logo an org domain shows: its brand alias target, else itself. */
export function brandTarget(orgDomain: string): string {
  return BRAND_ALIASES[orgDomain] ?? orgDomain;
}

/** A consumer mail domain (or a subdomain of one): never a brand. */
export function isConsumerMailDomain(domain: string): boolean {
  const d = normalize(domain);
  if (!d) return false;
  if (CONSUMER.has(d)) return true;
  const org = registrableDomain(d);
  return org !== null && CONSUMER.has(org);
}
