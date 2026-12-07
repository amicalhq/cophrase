// SPDX-License-Identifier: AGPL-3.0-only

/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_URL?: string;
}

interface Window {
  /** Development page: mount with a stand-in for the desktop sign-in (see dev/main.tsx). */
  __cophraseFakeSignIn?: boolean;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
