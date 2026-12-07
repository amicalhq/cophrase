// SPDX-License-Identifier: AGPL-3.0-only

// The built-in OAuth clients a build bakes into the embedded server's utility bundle.

/** Build environment variables that name the built-in OAuth clients. */
export const OAUTH_CLIENT_VARIABLES = [
  'GOOGLE_DESKTOP_CLIENT_ID',
  'GOOGLE_DESKTOP_CLIENT_SECRET',
  'MICROSOFT_DEFAULT_CLIENT_ID',
] as const;

export type OAuthClientVariable = (typeof OAUTH_CLIENT_VARIABLES)[number];

/**
 * Vite `define` entries (`COPHRASE_GOOGLE_DESKTOP_CLIENT_ID` and so on, JSON-encoded) holding
 * the build environment's OAuth clients, or empty strings where a variable is unset. A build for
 * end-to-end tests bakes empty strings, so its results do not depend on the shell it ran in.
 */
export function oauthClientDefines(
  env: Readonly<Record<string, string | undefined>>,
  { e2e }: { e2e: boolean },
): Record<`COPHRASE_${OAuthClientVariable}`, string> {
  const baked = (name: OAuthClientVariable) => JSON.stringify(e2e ? '' : (env[name] ?? ''));
  return {
    COPHRASE_GOOGLE_DESKTOP_CLIENT_ID: baked('GOOGLE_DESKTOP_CLIENT_ID'),
    COPHRASE_GOOGLE_DESKTOP_CLIENT_SECRET: baked('GOOGLE_DESKTOP_CLIENT_SECRET'),
    COPHRASE_MICROSOFT_DEFAULT_CLIENT_ID: baked('MICROSOFT_DEFAULT_CLIENT_ID'),
  };
}
