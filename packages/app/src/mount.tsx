// SPDX-License-Identifier: AGPL-3.0-only

// `@cophrase/app/mount`: how a shell puts the app on a page. The desktop renderer mounts it with
// its own transport and OAuth host; an app that embeds the screens elsewhere does the same and may
// pass extensions (`MountOptions.extensions`, extension/types.ts). With no options the app talks
// HTTP to `VITE_API_URL`, completes sign-ins in the page and runs no extensions.
import type { Transport } from '@cophrase/contracts';
import { applyCachedTheme } from '@cophrase/ui';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { connectServer, setOAuthHost, type OAuthHost } from './api.ts';
import { App, createAppRouter, type AppRouter } from './app.tsx';
import { installExtensions, startExtensions, uninstallExtensions } from './extension/install.ts';
import type { AppExtension } from './extension/types.ts';
import { setOnboardingEnabled } from './onboarding/logic.ts';

export type { OAuthHost } from './api.ts';

export interface MountOptions {
  /** Server transport; HTTP to `VITE_API_URL` when omitted. */
  transport?: Transport;
  /** How connection notices name the server. */
  serverLabel?: string;
  /** Completes OAuth sign-ins outside the page (desktop). */
  oauth?: OAuthHost;
  /** First-run setup on an empty install; on by default (automated test runs turn it off). */
  onboarding?: boolean;
  /** Extensions of the app, in order. The order is the order they render in. Default none. */
  extensions?: readonly AppExtension[];
}

/**
 * Paints the theme cached on this device (validated, the default when absent) before anything
 * renders, so the first frame has the user's theme. Shells that wait before mounting (desktop
 * connects to its server first) call it as early as they can; `mountApp` calls it too.
 */
export function paintCachedTheme(): void {
  applyCachedTheme();
}

/** Renders the app into `root`. Called once by the shell that hosts it (the desktop renderer). */
export function mountApp(root: HTMLElement, options: MountOptions = {}): void {
  if (options.transport) connectServer(options.transport, options.serverLabel ?? 'the server');
  setOAuthHost(options.oauth);
  setOnboardingEnabled(options.onboarding ?? true);
  // Theme variables before anything else renders or fails, so there is no unthemed flash.
  paintCachedTheme();
  // Extensions: checked and installed before anything reads them (the router, the screens, the
  // error texts); the router is built next, so a page that collides with one of the app's fails
  // before any extension starts; then each `start` runs, all before the first render.
  const extensions = options.extensions ?? [];
  installExtensions(extensions);
  let router: AppRouter;
  try {
    router = createAppRouter(extensions);
    startExtensions();
  } catch (error) {
    uninstallExtensions();
    throw error;
  }
  createRoot(root).render(
    <StrictMode>
      <App router={router} />
    </StrictMode>,
  );
}
