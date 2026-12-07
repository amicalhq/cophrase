// SPDX-License-Identifier: AGPL-3.0-only

import { createApiClient, createHttpTransport, type ApiClient } from '@cophrase/client';
import type { Transport } from '@cophrase/contracts';

/** Server base URL. Configure with `VITE_API_URL`; defaults to the local server. */
export const API_URL: string = import.meta.env.VITE_API_URL ?? 'http://localhost:4400';

export interface ServerConnection {
  transport: Transport;
  api: ApiClient;
  /** Shown in connection notices ("Is it running at …?"). */
  label: string;
}

let connection: ServerConnection | undefined;

/**
 * How a shell runs a mailbox sign-in outside the page (the desktop app, through the system
 * browser). Without one, the page navigates to the provider and the server's callback route
 * returns here.
 */
export interface OAuthHost {
  /**
   * Links an account (`provider`), or connects a linked one's calendar (`calendarFor`). Resolves
   * `linked` when done (the feed then shows the mailbox), or `opened` from a backend that finishes
   * the flow in the browser: the sign-in goes on there and the mailbox appears once it is done.
   * Rejects with a message to show. `organizationId` is the workspace to link it in (several
   * workspaces; the host sends that workspace's header), absent for the home. `loginHint` is the
   * address of the account being reconnected. `oauthClientId` is one of the person's saved OAuth
   * clients to sign in with; the server's own when absent.
   */
  link(
    provider: 'gmail' | 'microsoft',
    options?: {
      calendarFor?: string;
      organizationId?: string;
      loginHint?: string;
      oauthClientId?: string;
    },
  ): Promise<{ status: 'linked'; mailboxId: string } | { status: 'opened' }>;
}

let oauthHost: OAuthHost | undefined;

export function setOAuthHost(host: OAuthHost | undefined): void {
  oauthHost = host;
}

export function getOAuthHost(): OAuthHost | undefined {
  return oauthHost;
}

/**
 * Selects the transport the app talks to its server through. Call before the app renders;
 * by default the app uses HTTP to `API_URL`. The desktop app passes a MessagePort transport.
 */
export function connectServer(transport: Transport, label: string): ServerConnection {
  connection = { transport, api: createApiClient(transport), label };
  return connection;
}

export function serverConnection(): ServerConnection {
  return connection ?? connectServer(createHttpTransport(API_URL), API_URL);
}

/**
 * Accepts server events named `name` on the app's connection, for a transport that delivers only
 * the event names it knows (HTTP's event stream). A transport that delivers every event needs
 * nothing. Returns what stops accepting them.
 */
export function registerServerEventName(name: string): () => void {
  const transport = serverConnection().transport as Transport & {
    registerEventName?: (name: string) => () => void;
  };
  return transport.registerEventName?.(name) ?? (() => {});
}
