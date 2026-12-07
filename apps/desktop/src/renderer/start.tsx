// SPDX-License-Identifier: AGPL-3.0-only

// Desktop renderer: the shared web UI over MessagePorts to the main process, which answers from
// whatever backend it runs (the built-in server unless the options of `startDesktop` chose
// another).
import type { AppExtension } from '@cophrase/app/extension';
import { MessagePortTransport } from '@cophrase/client';
import { mountApp, paintCachedTheme } from '@cophrase/app/mount';
import type { OAuthHost } from '@cophrase/app/mount';
import { PORTS_MESSAGE_TYPE } from '../shared/channels.ts';
import { applyDesktopRootFlags } from '../shared/root-flags.ts';

type LinkResult =
  | { ok: true; status: 'linked'; mailboxId: string }
  | { ok: true; status: 'opened' }
  | { ok: false; code: string; message: string };

declare global {
  interface Window {
    cophraseDesktop: {
      connect(): void;
      platform: string;
      onboarding: boolean;
      linkOAuth(
        provider: 'gmail' | 'microsoft',
        options?: { calendarFor?: string; loginHint?: string; oauthClientId?: string },
      ): Promise<LinkResult>;
      /** A named call `DesktopOptions.calls` added in the main process; unknown names fail. */
      call(name: string, payload?: unknown): Promise<unknown>;
      /** Listens to a named event of the main process; returns what stops it. */
      on(name: string, listener: (payload: unknown) => void): () => void;
    };
  }
}

function connect(): Promise<{ requests: MessagePort; events: MessagePort }> {
  return new Promise((resolve) => {
    const onMessage = (event: MessageEvent) => {
      const data: unknown = event.data;
      if (
        event.source !== window ||
        typeof data !== 'object' ||
        data === null ||
        (data as { type?: unknown }).type !== PORTS_MESSAGE_TYPE
      ) {
        return;
      }
      const [requests, events] = event.ports;
      if (!requests || !events) return;
      window.removeEventListener('message', onMessage);
      resolve({ requests, events });
    };
    window.addEventListener('message', onMessage);
    window.cophraseDesktop.connect();
  });
}

/** Mailbox sign-ins run in main (system browser); the page gets a mailbox id at most. */
const oauth: OAuthHost = {
  async link(provider, options) {
    const result = await window.cophraseDesktop.linkOAuth(provider, options);
    if (!result.ok) throw new Error(result.message);
    return result.status === 'linked'
      ? { status: 'linked', mailboxId: result.mailboxId }
      : { status: 'opened' };
  },
};

/** What `RendererOptions.prepare` may set for the mount. */
export interface RendererPrepared {
  /** How notices about reaching the server name it. "the embedded server" when absent. */
  serverLabel?: string;
  /** The extensions to mount with, in place of `RendererOptions.extensions`. */
  extensions?: readonly AppExtension[];
}

export interface RendererOptions {
  /** Extensions of the app's screens. */
  extensions?: readonly AppExtension[];
  /**
   * Runs once the main process has sent the ports and before the app mounts; what it returns
   * names the server and may set the extensions. The app mounts when it settles.
   */
  prepare?: () => Promise<RendererPrepared | void> | RendererPrepared | void;
}

/** Connects the page to the main process and mounts the app. */
export function startRenderer(options?: RendererOptions): void {
  // Before anything paints: the integrated title bar's drag regions and traffic-light space.
  applyDesktopRootFlags(document.documentElement, window.cophraseDesktop.platform);
  // The user's theme from the last run, while the embedded server connects.
  paintCachedTheme();

  void connect().then(async ({ requests, events }) => {
    const prepared = (await options?.prepare?.()) ?? {};
    mountApp(document.getElementById('root')!, {
      transport: new MessagePortTransport({ requests, events }),
      serverLabel: prepared.serverLabel ?? 'the built-in server',
      oauth,
      onboarding: window.cophraseDesktop.onboarding,
      extensions: prepared.extensions ?? options?.extensions,
    });
  });
}
