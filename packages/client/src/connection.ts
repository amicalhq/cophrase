// SPDX-License-Identifier: AGPL-3.0-only

import type { Transport } from '@cophrase/contracts';

export type ConnectionState = 'open' | 'closed';

/**
 * Optional extension of `Transport` for transports whose event channel can drop and
 * reconnect (SSE). Events sent while disconnected are lost, so the sync adapter pulls
 * the feed whenever the channel (re)opens.
 */
export interface ConnectionAwareTransport extends Transport {
  onConnection(listener: (state: ConnectionState) => void): () => void;
}

export function isConnectionAware(transport: Transport): transport is ConnectionAwareTransport {
  return typeof (transport as Partial<ConnectionAwareTransport>).onConnection === 'function';
}
