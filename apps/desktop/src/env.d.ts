// SPDX-License-Identifier: AGPL-3.0-only

// Defined by @electron-forge/plugin-vite for each renderer entry.
declare const MAIN_WINDOW_VITE_DEV_SERVER_URL: string | undefined;
declare const MAIN_WINDOW_VITE_NAME: string;

/** True only in packages built with `COPHRASE_E2E_PACKAGE=1` (build/index.ts). */
declare const COPHRASE_E2E_BUILD: boolean;

/**
 * The public avatar lookup service the embedded server asks (`AVATAR_UPSTREAM`), or empty to
 * resolve on this computer (build/index.ts, `COPHRASE_AVATAR_UPSTREAM`).
 */
declare const COPHRASE_AVATAR_UPSTREAM: string;

/** Where that service's images load from, or empty for its own image route. */
declare const COPHRASE_AVATAR_UPSTREAM_IMAGE_BASE: string;

/**
 * The built-in OAuth clients this build was made with (build/oauth-defines.ts), or empty. Only
 * the utility bundle defines them; read them through `builtInOAuthClients`.
 */
declare const COPHRASE_GOOGLE_DESKTOP_CLIENT_ID: string;
declare const COPHRASE_GOOGLE_DESKTOP_CLIENT_SECRET: string;
declare const COPHRASE_MICROSOFT_DEFAULT_CLIENT_ID: string;
