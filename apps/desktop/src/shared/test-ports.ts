// SPDX-License-Identifier: AGPL-3.0-only

import { MessageChannel, type MessagePort } from 'node:worker_threads';
import type { InternalPort } from './ports.ts';

function fromNodePort(port: MessagePort): InternalPort {
  return {
    post: (message) => port.postMessage(message),
    onMessage(listener) {
      port.on('message', listener);
      return () => port.off('message', listener);
    },
  };
}

/** Two connected internal ports over Node's MessageChannel (structured clone, like Electron). */
export function portPair(): { a: InternalPort; b: InternalPort; close: () => void } {
  const channel = new MessageChannel();
  return {
    a: fromNodePort(channel.port1),
    b: fromNodePort(channel.port2),
    close: () => {
      channel.port1.close();
      channel.port2.close();
    },
  };
}
