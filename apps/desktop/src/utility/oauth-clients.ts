// SPDX-License-Identifier: AGPL-3.0-only

// Which built-in OAuth clients the embedded server signs in with: the ones named when the app
// starts, else the ones baked in when it was built (build/oauth-defines.ts).

export interface OAuthClientValues {
  GOOGLE_DESKTOP_CLIENT_ID?: string | undefined;
  GOOGLE_DESKTOP_CLIENT_SECRET?: string | undefined;
  MICROSOFT_DEFAULT_CLIENT_ID?: string | undefined;
}

export interface BuiltInOAuthClients {
  GOOGLE_DESKTOP_CLIENT_ID: string | undefined;
  GOOGLE_DESKTOP_CLIENT_SECRET: string | undefined;
  MICROSOFT_DEFAULT_CLIENT_ID: string | undefined;
}

/**
 * The built-in clients from the process environment `env` where it names them, else from the
 * build's `baked` values; empty values count as unset. Google's ID and secret come as a pair
 * from the same source, and a secret without an ID is dropped (no client either way).
 */
export function builtInOAuthClients(
  env: Readonly<OAuthClientValues>,
  baked: Readonly<OAuthClientValues>,
): BuiltInOAuthClients {
  const google = env.GOOGLE_DESKTOP_CLIENT_ID ? env : baked;
  const googleId = google.GOOGLE_DESKTOP_CLIENT_ID || undefined;
  return {
    GOOGLE_DESKTOP_CLIENT_ID: googleId,
    GOOGLE_DESKTOP_CLIENT_SECRET: googleId
      ? google.GOOGLE_DESKTOP_CLIENT_SECRET || undefined
      : undefined,
    MICROSOFT_DEFAULT_CLIENT_ID:
      env.MICROSOFT_DEFAULT_CLIENT_ID || baked.MICROSOFT_DEFAULT_CLIENT_ID || undefined,
  };
}
