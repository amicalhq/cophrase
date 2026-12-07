// SPDX-License-Identifier: AGPL-3.0-only

// The public avatar lookup service: server-wide cache, sources, routes and upstream client.
export { avatarUpstreamFromConfig, publicAvatarsFromConfig, type PublicAvatars } from './config.ts';
export { isConsumerMailDomain, organizationalDomain, registrableDomain } from './domains.ts';
export { CONSUMER_MAIL_DOMAINS } from './consumer-domains.ts';
export { BRAND_ALIASES } from './brand-aliases.ts';
export { gravatarHash } from './gravatar.ts';
export {
  blobStoreImages,
  PUBLIC_AVATAR_PREFIX,
  PUBLIC_IMAGE_CACHE_CONTROL,
  type PublicAvatarImageStore,
} from './images.ts';
export {
  ClientRateLimit,
  clientKey,
  GRAVATAR_ANSWER_FLOOR_MS,
  createPublicAvatarModule,
  PUBLIC_AVATAR_IMAGE_PATH,
  PUBLIC_AVATAR_LOOKUP_PATH,
  PUBLIC_AVATAR_MODULE_ID,
  PUBLIC_AVATAR_RATE,
  PUBLIC_AVATAR_RESOLVE_JOB,
  type PublicAvatarModuleOptions,
} from './module.ts';
export {
  createPublicAvatarService,
  normalizePublicKey,
  PUBLIC_AVATAR_REFRESH,
  type PublicAvatarImage,
  type PublicAvatarService,
  type PublicAvatarServiceOptions,
} from './service.ts';
