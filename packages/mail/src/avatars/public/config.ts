// SPDX-License-Identifier: AGPL-3.0-only

// The public avatar service from server configuration:
//
// - `AVATAR_UPSTREAM`: unset resolves on this server; an origin asks that server's lookup
//   endpoint. `AVATAR_UPSTREAM_IMAGE_BASE`: the only place its images are downloaded from.
// - `AVATAR_LOOKUP_ENDPOINT`: serve the lookup endpoint to other servers.
//
// Where images live and where clients load them are options: by default under
// `public_avatars/` in the server's own blob store, loaded through this server's image route.
import type { ServerConfig } from '@cophrase/config';
import { DEFAULT_PUBLIC_URL, type BlobStore, type ServerModule } from '@cophrase/server';
import type { AvatarUpstream } from '../source.ts';
import { blobStoreImages, type PublicAvatarImageStore } from './images.ts';
import { createPublicAvatarModule, PUBLIC_AVATAR_IMAGE_PATH } from './module.ts';
import {
  createPublicAvatarService,
  type PublicAvatarService,
  type PublicAvatarServiceOptions,
} from './service.ts';

type AvatarConfig = Pick<
  ServerConfig,
  'AVATAR_UPSTREAM' | 'AVATAR_UPSTREAM_IMAGE_BASE' | 'AVATAR_LOOKUP_ENDPOINT'
>;

export function avatarUpstreamFromConfig(
  config: Pick<ServerConfig, 'AVATAR_UPSTREAM' | 'AVATAR_UPSTREAM_IMAGE_BASE'>,
): AvatarUpstream {
  if (!config.AVATAR_UPSTREAM) return { mode: 'self' };
  return {
    mode: 'remote',
    url: new URL(config.AVATAR_UPSTREAM).origin,
    ...(config.AVATAR_UPSTREAM_IMAGE_BASE ? { imageBase: config.AVATAR_UPSTREAM_IMAGE_BASE } : {}),
  };
}

export interface PublicAvatars {
  service: PublicAvatarService;
  module: ServerModule;
}

/** The service and its module for `config`; `overrides` are test seams. */
export function publicAvatarsFromConfig(
  config: AvatarConfig,
  options: {
    /** The server's blob store. */
    blobStore: BlobStore;
    /** Where images live. Default: `public_avatars/` in `blobStore`. */
    images?: PublicAvatarImageStore;
    /**
     * What clients are told (`AvatarsCapability.publicImageBase`), for images served from a
     * domain of their own. Default: this server's relative image route.
     */
    publicImageBase?: string;
    /**
     * The absolute prefix of lookup answers' `url`. Default: the image route on
     * `DEFAULT_PUBLIC_URL`.
     */
    imageUrlBase?: string;
    onError?: (error: unknown) => void;
    overrides?: Partial<PublicAvatarServiceOptions>;
  },
): PublicAvatars {
  const service = createPublicAvatarService({
    images: options.images ?? blobStoreImages(options.blobStore),
    publicImageBase: options.publicImageBase ?? PUBLIC_AVATAR_IMAGE_PATH,
    imageUrlBase: options.imageUrlBase ?? `${DEFAULT_PUBLIC_URL}${PUBLIC_AVATAR_IMAGE_PATH}`,
    upstream: avatarUpstreamFromConfig(config),
    ...(options.onError ? { onError: options.onError } : {}),
    ...options.overrides,
  });
  return {
    service,
    module: createPublicAvatarModule({ service, lookupEndpoint: config.AVATAR_LOOKUP_ENDPOINT }),
  };
}
