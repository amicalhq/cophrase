// SPDX-License-Identifier: AGPL-3.0-only

// Linking options from server configuration, for hosts that do not build them by hand.
import type { ServerConfig } from '@cophrase/config';
import { DEFAULT_PUBLIC_URL } from '@cophrase/server';
import type { SecretCipher } from '../broker/secrets.ts';
import { createSelfBroker } from '../broker/self-broker.ts';
import {
  builtInClientsFromConfig,
  OAuthClientResolver,
  type BuiltInClients,
} from '../oauth/clients.ts';
import type { IdentityPageText, LinkingOptions } from './options.ts';

/**
 * Linking with the built-in OAuth clients from `config` (or the host's `builtInClients`) and
 * `cipher`, which seals credentials (desktop: safeStorage through the main process). Without a
 * cipher, linking is off (undefined), since credentials could not be stored encrypted.
 */
export function linkingFromConfig(
  config: Pick<
    ServerConfig,
    'GOOGLE_DESKTOP_CLIENT_ID' | 'GOOGLE_DESKTOP_CLIENT_SECRET' | 'MICROSOFT_DEFAULT_CLIENT_ID'
  >,
  options: {
    cipher: SecretCipher | undefined;
    /** The built-in OAuth clients. Default: `builtInClientsFromConfig(config)`. */
    builtInClients?: BuiltInClients;
    /** `LinkingOptions.publicUrl`. Default `DEFAULT_PUBLIC_URL`. */
    publicUrl?: string;
    /** `LinkingOptions.appReturnUrl`. Default: the public URL. */
    appReturnUrl?: string;
    /** `LinkingOptions.signInUrl`, from the host's identity. */
    signInUrl?: string;
    /** `LinkingOptions.identityText`. */
    identityText?: IdentityPageText;
    /** `LinkingOptions.linkedRedirects`. */
    linkedRedirects?: Readonly<Record<string, string>>;
  },
): LinkingOptions | undefined {
  const { cipher } = options;
  if (!cipher) return undefined;
  const broker = createSelfBroker({
    cipher,
    clients: new OAuthClientResolver({
      builtIn: options.builtInClients ?? builtInClientsFromConfig(config),
      cipher,
    }),
  });
  return {
    broker,
    publicUrl: options.publicUrl ?? DEFAULT_PUBLIC_URL,
    // OAuth callbacks return to the app.
    ...(options.appReturnUrl ? { appReturnUrl: options.appReturnUrl } : {}),
    ...(options.signInUrl ? { signInUrl: options.signInUrl } : {}),
    ...(options.identityText ? { identityText: options.identityText } : {}),
    ...(options.linkedRedirects ? { linkedRedirects: options.linkedRedirects } : {}),
  };
}
