// SPDX-License-Identifier: AGPL-3.0-only

// Remote avatar sources. The fetchers live with the public avatar service (`public/`): Gravatar
// (`public/gravatar.ts`), BIMI brand logos (`public/bimi.ts`), website icons (`public/icons.ts`)
// and the image checks (`public/image.ts`). This module keeps the shared image types and the
// names the per-user resolver imports.
import { PUBLIC_IMAGE_LIMITS } from './public/image.ts';
import { BIMI_MAX_SVG_BYTES } from './public/bimi.ts';
import { GRAVATAR_SIZE } from './public/gravatar.ts';

export const AVATAR_LIMITS = {
  /** Raster avatars. */
  maxImageBytes: PUBLIC_IMAGE_LIMITS.maxBytes,
  /** BIMI logos (SVG Tiny PS is small by design). */
  maxSvgBytes: BIMI_MAX_SVG_BYTES,
  /** Gravatar size requested, in pixels. */
  gravatarSize: GRAVATAR_SIZE,
} as const;

export type AvatarImageType =
  'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | 'image/svg+xml';

export interface AvatarImage {
  mimeType: AvatarImageType;
  bytes: Uint8Array;
}

export type SourceOutcome =
  | { kind: 'image'; image: AvatarImage }
  /** The source has nothing for this sender (cacheable). */
  | { kind: 'none' }
  /** The request failed (network, refused by policy): not cached for long. */
  | { kind: 'error'; code: string };

export { sniffRaster } from './public/image.ts';
export { fetchGravatar, gravatarUrl } from './public/gravatar.ts';
export {
  dmarcEnforced,
  fetchBimiLogo,
  parseBimi,
  safeSvg,
  systemTxt,
  type TxtLookup,
} from './public/bimi.ts';
