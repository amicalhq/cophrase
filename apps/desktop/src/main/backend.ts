// SPDX-License-Identifier: AGPL-3.0-only

// What answers the app's windows: a backend. The app ships one, its built-in server in a utility
// process (`embeddedBackend`), and uses it by default. An app that embeds the shell can supply
// another through `DesktopOptions.backend` (host.ts), for example one that talks to a server in
// another process; the optional members below default to the built-in server's behaviour.
// Renderers get their port pair from the current backend; main's own work (notifications, the
// quit guard, mailbox linking) uses its `request` and `subscribe`; the `cophrase://` scheme reads
// its `blobs`. Switching backends stops one and starts the other; the renderers reload onto the
// new one.
import type { ServerEvent, TransportRequest, TransportResponse } from '@cophrase/contracts';
import { MessageChannelMain } from 'electron';
import { fromMessagePortMain } from '../shared/ports.ts';
import type { EmbeddedServer } from './embedded-server.ts';
import { createPortRequester } from './oauth-bridge.ts';
import type { BlobSource } from './protocol.ts';

/**
 * The answer to a mailbox link: linked, refused, or `opened`: a backend that finishes the flow in
 * the browser has opened it there (`Backend.linkMailbox`), and the mailbox arrives in its feed.
 */
export type LinkResult =
  | { ok: true; status: 'linked'; mailboxId: string }
  | { ok: true; status: 'opened' }
  | { ok: false; code: string; message: string };

/** What a page asks to link: a Gmail or Outlook mailbox, or a linked one's calendar. */
export interface LinkRequest {
  provider: 'gmail' | 'microsoft';
  /** The address to suggest on the provider's sign-in page. */
  loginHint?: string;
  /** Connect this linked mailbox's calendar instead of linking a new mailbox. */
  calendarFor?: string;
  /** One of the person's saved OAuth clients to sign in with. */
  oauthClientId?: string;
}

/** One place native notifications are read from (main's own connection to it). */
export interface NotifierSource {
  /** Stable while the source lives; a source whose id leaves the list is stopped. */
  id: string;
  request: (request: TransportRequest) => Promise<TransportResponse>;
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
  /** The workspace its notifications come from, passed on when one is clicked. */
  organizationId?: string;
}

export interface Backend {
  /** Hands a renderer's request and event ports to the backend. */
  connect(
    clientId: number,
    requests: Electron.MessagePortMain,
    events: Electron.MessagePortMain,
  ): void;
  disconnect(clientId: number): void;
  /** Main's own requests. */
  request: (request: TransportRequest) => Promise<TransportResponse>;
  /** Main's own server events (notifications); returns an unsubscribe function. */
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
  blobs: BlobSource;
  stop(): Promise<void>;
  /**
   * Links a mailbox in its own way. A backend that finishes the flow in the browser answers
   * `{ status: 'opened' }` once it has opened it there. Absent: the app runs the desktop sign-in
   * itself over `request` and answers `linked`.
   */
  linkMailbox?(request: LinkRequest): Promise<LinkResult>;
  /**
   * Where native notifications come from, when there are several (one per workspace, say).
   * Absent: one source, this backend's `request` and `subscribe`.
   */
  notifierSources?: {
    list(): readonly NotifierSource[];
    /** Calls `listener` whenever the list may have changed; returns what stops it. */
    onChange(listener: () => void): () => void;
  };
  /**
   * Local MCP clients (`CoPhrase --mcp`) call this backend's tools unless this is set: then
   * every call is refused with `refused` as its message. Set it on a backend whose data is not
   * this computer's local data, which is what local MCP clients expect to reach.
   */
  localConnections?: { refused: string };
}

/** The built-in server and a connection of main's own to it. */
export type EmbeddedBackend = Backend & { server: EmbeddedServer };

/** The built-in server, with a connection of main's own. */
export function embeddedBackend(
  server: EmbeddedServer,
  ids: { next: () => number },
): EmbeddedBackend {
  const clientId = ids.next();
  const requests = new MessageChannelMain();
  const events = new MessageChannelMain();
  server.connect(clientId, requests.port1, events.port1, true);
  const requester = createPortRequester(fromMessagePortMain(requests.port2));
  const eventPort = fromMessagePortMain(events.port2);
  return {
    server,
    connect: (id, requestPort, eventPortMain) => server.connect(id, requestPort, eventPortMain),
    disconnect: (id) => server.disconnect(id),
    request: requester.request,
    subscribe: (listener) =>
      eventPort.onMessage((data) => {
        const message = data as { kind?: unknown; event?: ServerEvent } | null;
        if (message?.kind === 'event' && message.event) listener(message.event);
      }),
    blobs: server.blobs,
    async stop() {
      requester.close();
      requests.port2.close();
      events.port2.close();
      await server.stop();
    },
  };
}
