// SPDX-License-Identifier: Apache-2.0

// Feature flags: switches an operator turns per server or per workspace without a new build.
// The registry below is the only list of flags. A flag's value is its workspace override, else
// the server-wide override, else the default here (`feature_flag_overrides`; `setFeatureFlagOverride` in
// the server package sets them). Defaults keep a server's behaviour as it ships: a deployment that
// wants something off sets an override. Clients read the values from `features` in
// `GET /v1/capabilities` (the workspace's) and treat a missing key as its default. A flag goes
// once it is on everywhere that matters.
import { z } from 'zod';
import type { OAuthProvider } from './mail.ts';

export interface FeatureFlagDefinition {
  /** The value with no override. */
  default: boolean;
  /** The area that owns the flag and decides when it goes. */
  owner: string;
  /** What the flag switches. */
  description: string;
  /** When to delete the flag (and its overrides). */
  removeWhen: string;
}

export const FEATURE_FLAGS = {
  mailLinkGmail: {
    default: true,
    owner: 'mail',
    description:
      'Linking Gmail accounts with Google sign-in (OAuth). Off: the option is hidden and the server refuses a new link at start and at the callback. Linked accounts keep syncing and can still be reconnected.',
    removeWhen: 'No deployment needs to hide Gmail linking any more.',
  },
  mailLinkOutlook: {
    default: true,
    owner: 'mail',
    description:
      'Linking Outlook and Microsoft 365 accounts with Microsoft sign-in (OAuth). Off: as for mailLinkGmail.',
    removeWhen: 'No deployment needs to hide Outlook linking any more.',
  },
} as const satisfies Record<string, FeatureFlagDefinition>;

export type FeatureFlagKey = keyof typeof FEATURE_FLAGS;
export const FEATURE_FLAG_KEYS = Object.keys(FEATURE_FLAGS) as FeatureFlagKey[];
export const FeatureFlagKey = z.enum(FEATURE_FLAG_KEYS as [FeatureFlagKey, ...FeatureFlagKey[]]);

export function isFeatureFlagKey(key: string): key is FeatureFlagKey {
  return Object.hasOwn(FEATURE_FLAGS, key);
}

/** Every flag's value. */
export type FeatureFlags = Record<FeatureFlagKey, boolean>;

/** The registry's defaults. */
export function defaultFeatureFlags(): FeatureFlags {
  return Object.fromEntries(
    FEATURE_FLAG_KEYS.map((key) => [key, FEATURE_FLAGS[key].default]),
  ) as FeatureFlags;
}

/**
 * `features` on the wire: flag values by key. Clients read it with `featureEnabled`, which
 * ignores keys it does not know and takes a missing key at its default.
 */
export const FeatureFlagsPayload = z.record(z.string(), z.boolean());
export type FeatureFlagsPayload = z.infer<typeof FeatureFlagsPayload>;

/**
 * One flag from a `features` payload (a missing payload or key is the default).
 */
export function featureEnabled(
  features: Readonly<Record<string, boolean | undefined>> | undefined,
  key: FeatureFlagKey,
): boolean {
  const value = features?.[key];
  return typeof value === 'boolean' ? value : FEATURE_FLAGS[key].default;
}

/** The flag that allows linking accounts of each OAuth mail provider. */
export const MAIL_LINK_FLAGS: Record<OAuthProvider, FeatureFlagKey> = {
  gmail: 'mailLinkGmail',
  microsoft: 'mailLinkOutlook',
};
