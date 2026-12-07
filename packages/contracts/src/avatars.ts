// SPDX-License-Identifier: Apache-2.0

// Sender avatars: the synced avatar map entity, the public lookup API, and the shared rules every
// client uses to pick and draw an avatar (`pickAvatar`, `avatarInitials`, `avatarTone`), so a
// sender looks the same on every device, theme and surface.
import { z } from 'zod';
import { Capability } from './capabilities.ts';

/** Feed entity name of the avatar map. */
export const AVATAR_ENTITY = 'avatar';

/**
 * - `person`: a private photo (the user's own account, a provider contact or directory entry);
 *   `image` is a per-user image id served by `GET /v1/mail/avatars/image/:id`.
 * - `public`: a public person picture (Gravatar); `image` is the sha256 of the bytes.
 * - `brand`: a company logo for an exact From domain (BIMI or website icon); `image` is a sha256.
 */
export const AvatarKind = z.enum(['person', 'public', 'brand']);
export type AvatarKind = z.infer<typeof AvatarKind>;

/** Lowercase hex sha256: the name of a public avatar image. */
export const AvatarSha256 = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * One entry of the per-user avatar map. `key` is an exact lowercased address for `person` and
 * `public` entries, and an exact lowercased From domain (no `@`) for `brand` entries; the server
 * applies the Public Suffix List when it resolves, the client never does. The entity id is the
 * key. Absent key: draw a monogram.
 */
export const Avatar = z.object({
  key: z.string().min(1).max(320),
  kind: AvatarKind,
  image: z.string().min(1).max(128),
  revision: z.number().int().nonnegative(),
});
export type Avatar = z.infer<typeof Avatar>;

/** True when `key` names a domain (brand entry) rather than an address. */
export function isAvatarDomainKey(key: string): boolean {
  return !key.includes('@');
}

/** The brand key for an address: its exact domain, lowercased. */
export function avatarDomainOf(address: string): string {
  const a = address.trim().toLowerCase();
  return a.slice(a.lastIndexOf('@') + 1);
}

// ---------------------------------------------------------------------------------------------
// Rules

export interface PickAvatarInput {
  /** The sender's address (any case). */
  address: string;
  /** Map lookup: entry by key, or undefined. */
  lookup: (key: string) => Avatar | undefined;
  /**
   * Whether a brand logo may show: the message's From authenticated and it is not Spam. Surfaces
   * without a message (attendees, palette, composer chips) pass false.
   */
  brandAllowed: boolean;
  /** "Use initials" for this sender or its domain (`avatarInitialsOverride`). */
  initialsOnly: boolean;
}

export type PickedAvatar =
  | { kind: 'person' | 'public'; image: string }
  | { kind: 'brand'; image: string; domain: string }
  | { kind: 'monogram' };

/** override → monogram; person/public picture → photo; allowed brand → logo; else monogram. */
export function pickAvatar(input: PickAvatarInput): PickedAvatar {
  if (input.initialsOnly) return { kind: 'monogram' };
  const address = input.address.trim().toLowerCase();
  if (!address.includes('@')) return { kind: 'monogram' };
  const person = input.lookup(address);
  if (person && person.kind !== 'brand') return { kind: person.kind, image: person.image };
  if (input.brandAllowed) {
    const domain = avatarDomainOf(address);
    const brand = input.lookup(domain);
    if (brand && brand.kind === 'brand') return { kind: 'brand', image: brand.image, domain };
  }
  return { kind: 'monogram' };
}

/** Initials for an avatar: first letters of the first and last name, else of the address. */
export function avatarInitials(name: string | null | undefined, email: string): string {
  const words = (name ?? '')
    .replace(/[<>"'()[\]{}]/g, ' ')
    .split(/\s+/)
    .filter((w) => /\p{L}|\p{N}/u.test(w) && !w.includes('@'));
  const first = (w: string) => (w.match(/[\p{L}\p{N}]/u)?.[0] ?? '').toLocaleUpperCase();
  if (words.length >= 2) return first(words[0]!) + first(words[words.length - 1]!);
  if (words.length === 1) return first(words[0]!);
  return first(email.split('@')[0] ?? '') || '?';
}

/** Number of monogram tones (theme tokens `avatar-1` … `avatar-12`). */
export const AVATAR_TONE_COUNT = 12;

/**
 * The monogram tone (1…12) for a key: FNV-1a (32-bit) of the trimmed, lowercased key (an address,
 * or a domain for a brand monogram) over its UTF-8 bytes, mod 12, plus 1.
 */
export function avatarTone(key: string): number {
  const bytes = new TextEncoder().encode(key.trim().toLowerCase());
  let hash = 0x811c9dc5;
  for (const b of bytes) {
    hash ^= b;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return (hash % AVATAR_TONE_COUNT) + 1;
}

/** Whether "Use initials" applies to `address` under the user's overrides. */
export function avatarInitialsOverride(
  address: string,
  overrides: { senders: readonly string[]; domains: readonly string[] },
): boolean {
  const a = address.trim().toLowerCase();
  return overrides.senders.includes(a) || overrides.domains.includes(avatarDomainOf(a));
}

// ---------------------------------------------------------------------------------------------
// Public lookup API (no auth): `GET /v1/public/avatars/lookup?k=…` and
// `GET /v1/public/avatars/i/:sha256`.

export const PUBLIC_AVATAR_API_VERSION = 1;

/** `domain:<org domain>` or `gravatar:<sha256 of the trimmed, lowercased address>`. */
export const PublicAvatarKey = z
  .string()
  .max(270)
  .regex(
    /^(?:domain:(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}|gravatar:[0-9a-f]{64})$/,
  );
export type PublicAvatarKey = z.infer<typeof PublicAvatarKey>;

export const PublicAvatarLookupQuery = z.strictObject({ k: PublicAvatarKey });

export const PublicAvatarLookupResponse = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('found'),
    /** sha256 of the image bytes, its name everywhere. */
    image: AvatarSha256,
    /** Absolute URL of the image (the service's public image base plus the sha256). */
    url: z.url(),
    kind: z.enum(['brand', 'gravatar']),
    mimeType: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml']),
    /**
     * Domain keys: `established` when RDAP dates the domain at least 30 days old; `unknown` when
     * its registry has no RDAP. The asking server shows an `unknown` logo only if its user has
     * written to the domain (a fact the service is never told). Domains under 30 days answer
     * `none`. Absent for Gravatar.
     */
    domainAge: z.enum(['established', 'unknown']).optional(),
  }),
  /** Nothing to show (cached miss, or the key is not eligible). */
  z.object({ status: z.literal('none') }),
  /** Being resolved; ask again later. */
  z.object({ status: z.literal('pending'), retryAfterSeconds: z.number().int().positive() }),
]);
export type PublicAvatarLookupResponse = z.infer<typeof PublicAvatarLookupResponse>;

/**
 * `avatars`: the server keeps the avatar map. `publicImageBase` is the URL prefix public images
 * (`brand`, `public`) load from, ending in `/` (`<base><sha256>`); person images load from
 * `/v1/mail/avatars/image/:id`. Missing capability: avatars are off (initials, composer chips
 * only).
 *
 * `lookupUpstream`: the origin of the lookup endpoint public lookups can go through instead of
 * this server asking Gravatar and sender websites itself, when the server follows each user's
 * `privacy.avatars.upstream` choice. Missing: the server makes every lookup itself (or as its
 * own configuration says), and there is no choice to offer.
 */
export const AvatarsCapability = Capability.and(
  z.object({
    version: z.literal(1),
    publicImageBase: z.string().min(1),
    lookupUpstream: z.url().optional(),
  }),
);
export type AvatarsCapability = z.infer<typeof AvatarsCapability>;
