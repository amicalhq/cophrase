// SPDX-License-Identifier: AGPL-3.0-only

// A minimal port shape shared by the main process and the utility process, so the internal
// protocols (RPC, blob streaming) are written once and tested with Node's MessageChannel.

export interface InternalPort {
  post(message: unknown): void;
  /** Adds a listener; returns a function that removes it. */
  onMessage(listener: (data: unknown) => void): () => void;
}

/** The subset of Electron's `MessagePortMain` that `fromMessagePortMain` uses. */
export interface MessagePortMainLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (event: { data: unknown }) => void): unknown;
  off(event: 'message', listener: (event: { data: unknown }) => void): unknown;
  start(): void;
}

export function fromMessagePortMain(port: MessagePortMainLike): InternalPort {
  port.start();
  return {
    post: (message) => port.postMessage(message),
    onMessage(listener) {
      const handler = (event: { data: unknown }) => listener(event.data);
      port.on('message', handler);
      return () => port.off('message', handler);
    },
  };
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
