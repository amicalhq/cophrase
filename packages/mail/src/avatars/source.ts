// SPDX-License-Identifier: AGPL-3.0-only

// Seams of the avatar pipeline. Sources resolve in the background (`mail.avatars`
// jobs at delivery and in the backfill), never when a row is drawn or a message opened.
//
// Two scopes:
// - `person` sources answer for one exact address of one user (own accounts, provider contact
//   and directory photos, Gravatar). Private photos stay in the workspace blob store and are
//   served only to that user.
// - `public` sources answer for a public key (`domain:<org domain>`, `gravatar:<sha256>`) the
//   same for everyone, cached server-wide in `public_avatars` or asked of the upstream lookup
//   service (`AVATAR_UPSTREAM`).
import type { PublicAvatarKey, PublicAvatarLookupResponse } from '@cophrase/contracts';
import type { AvatarImage } from './sources.ts';

/** Job kind that resolves avatars for new addresses and eligible domains (deduped). */
export const AVATAR_JOB_KIND = 'mail.avatars';

export type AvatarSourceOutcome =
  | {
      kind: 'image';
      image: AvatarImage;
      /** etag or photo URL, when the source has one. */
      version?: string;
    }
  /** The source has nothing for this key (negative-cached: 7 days doubling to 60). */
  | { kind: 'none' }
  /** The lookup failed (backed off: 10 minutes doubling to 1 day). */
  | { kind: 'error'; code: string; retryAfterMs?: number };

export interface PersonAvatarSource {
  readonly kind: 'own_account' | 'google_people' | 'graph' | 'gravatar';
  readonly scope: 'person';
  resolve(request: { address: string; signal?: AbortSignal }): Promise<AvatarSourceOutcome>;
}

export interface PublicAvatarSource {
  readonly kind: 'bimi' | 'website_icon' | 'gravatar';
  readonly scope: 'public';
  resolve(request: { key: PublicAvatarKey; signal?: AbortSignal }): Promise<AvatarSourceOutcome>;
}

export type AvatarSource = PersonAvatarSource | PublicAvatarSource;

/**
 * Where a server resolves public avatars: itself, or another server's lookup endpoint (`url` is
 * its origin, e.g. `https://api.example.com`). From `AVATAR_UPSTREAM`; unset resolves locally.
 */
export type AvatarUpstream =
  | { mode: 'self' }
  /**
   * `imageBase`: where the upstream's images load from (`AVATAR_UPSTREAM_IMAGE_BASE`, ending in
   * `/`); default its own `/v1/public/avatars/i/`. Images are fetched only from there.
   */
  | { mode: 'remote'; url: string; imageBase?: string };

/**
 * The server's public avatar service (`public_avatars`, server-wide), resolving itself or through
 * the upstream. The pipeline asks it at delivery time, only for eligible keys; it never fetches
 * on the caller's thread: a miss starts a background resolution and answers `pending`.
 */
export interface PublicAvatarLookup {
  /**
   * Answers from the server-wide cache; a miss starts a background resolution and answers
   * `pending`. Nothing it resolves depends on the caller: a `found` domain answer carries
   * `domainAge`, and the caller applies its own user's rules (an `unknown` age shows only for a
   * domain the user has written to).
   *
   * `upstream`: the asking user's `privacy.avatars.upstream`. `local` ("From this computer")
   * resolves on this server even when `AVATAR_UPSTREAM` is set; `service` (default) follows
   * `AVATAR_UPSTREAM`. Cached answers are shared either way (public data).
   */
  lookup(
    key: PublicAvatarKey,
    options?: { upstream?: 'service' | 'local' },
  ): Promise<PublicAvatarLookupResponse>;
  /**
   * Org domain by the Public Suffix List, or null if not a domain: the `domain:` key. Brand
   * aliases are applied inside the service, which checks the age of both domains.
   */
  organizationalDomain(domain: string): string | null;
  /** A consumer mail domain (gmail.com, outlook.com, …): never a brand. */
  isConsumerMailDomain(domain: string): boolean;
  /** URL prefix public images load from, ending in `/` (`AvatarsCapability.publicImageBase`). */
  readonly publicImageBase: string;
  /** Where lookups go by default: this server itself, or the configured upstream's endpoint. */
  readonly upstream?: AvatarUpstream;
  /**
   * Optional: a public image's bytes by sha256, or null when the server does not hold it. The
   * composer-chip route (`GET /v1/mail/avatars/:email`) answers with these; without the method
   * it answers 404 for public pictures (the chip draws a monogram).
   */
  image?(sha256: string): Promise<{ mimeType: string; bytes: Uint8Array } | null>;
}
