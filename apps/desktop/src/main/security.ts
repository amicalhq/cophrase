// SPDX-License-Identifier: AGPL-3.0-only

// Window security: no new windows or navigation away from the app (external links open in
// the default browser), no webviews, and no permission grants. OAuth consent pages open only in
// the system browser, never in an app window, and only on a known provider host.
import { app, session, shell, type WebContents } from 'electron';
import { isAuthorizeUrl } from './oauth-bridge.ts';

function isExternalWebUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'https:' || protocol === 'http:' || protocol === 'mailto:';
  } catch {
    return false;
  }
}

export function installSecurityPolicy(isAppUrl: (url: string) => boolean): void {
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  );
  session.defaultSession.setPermissionCheckHandler(() => false);

  app.on('web-contents-created', (_event, contents: WebContents) => {
    contents.setWindowOpenHandler(({ url }) => {
      if (isExternalWebUrl(url)) void shell.openExternal(url);
      return { action: 'deny' };
    });
    contents.on('will-navigate', (event, url) => {
      if (isAppUrl(url)) return;
      event.preventDefault();
      if (isExternalWebUrl(url)) void shell.openExternal(url);
    });
    contents.on('will-redirect', (event, url) => {
      if (!isAppUrl(url)) event.preventDefault();
    });
    contents.on('will-attach-webview', (event) => event.preventDefault());
  });
}

/** Opens a provider consent page in the system browser; anything else is refused. */
export async function openAuthorizeUrl(url: string): Promise<void> {
  if (!isAuthorizeUrl(url)) throw new Error('Refusing to open a non-provider sign-in page');
  await shell.openExternal(url, { activate: true });
}

/**
 * Whether an IPC message comes from the app's own top frame (not a subframe, not a page that
 * navigated elsewhere).
 */
export function isAppSender(
  event: { sender: WebContents; senderFrame: Electron.WebFrameMain | null },
  isAppUrl: (url: string) => boolean,
): boolean {
  const frame = event.senderFrame;
  return frame !== null && frame === event.sender.mainFrame && isAppUrl(frame.url);
}
