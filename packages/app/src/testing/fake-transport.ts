// SPDX-License-Identifier: AGPL-3.0-only

import { FakeServer } from '@cophrase/client/testing';
import type { Transport } from '@cophrase/contracts';
import { REQUESTED_SCOPES } from '@cophrase/mail-providers/scopes';

export interface FakeTransportOptions {
  /** Generated conversations in the mailbox. */
  threads: number;
  /** Whether the server has its own Google client, so Gmail connects without an app of your own. */
  builtInGoogle?: boolean;
  /** Whether the server has its own Microsoft client; without one, Microsoft sign-in is left out. */
  builtInMicrosoft?: boolean;
}

/**
 * A transport to a fake server running in the page, for UI development without a backend. The
 * server answers as the app's built-in server does: one person, their mailboxes and calendars.
 * Blob routes become `data:` URLs so message bodies and downloads work. The server is also
 * reachable as `window.__fakeServer`.
 */
export function fakeTransport(options: FakeTransportOptions): Transport {
  const server = new FakeServer({
    deployment: 'embedded',
    mail: {
      threads: options.threads,
      oauth: {
        builtInGoogle: options.builtInGoogle ?? true,
        builtInMicrosoft: options.builtInMicrosoft ?? true,
        scopes: REQUESTED_SCOPES,
      },
    },
    calendar: true,
  });
  const base = server.transport();
  (window as unknown as { __fakeServer?: FakeServer }).__fakeServer = server;
  return {
    ...base,
    blobUrl: (path) => server.mail?.blobDataUrl(path) ?? base.blobUrl(path),
  };
}
