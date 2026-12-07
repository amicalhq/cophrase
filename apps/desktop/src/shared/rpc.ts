// SPDX-License-Identifier: AGPL-3.0-only

// Request/response calls over an internal port: `{ kind: 'rpc-call', id, method, params }`
// answered by `{ kind: 'rpc-result', id, ok, value | message }`. Used for the secrets bridge
// (utility → main) and for test-only diagnostics (main → utility).
import { isObject, type InternalPort } from './ports.ts';

interface RpcCall {
  kind: 'rpc-call';
  id: number;
  method: string;
  params: unknown;
}

type RpcResult =
  | { kind: 'rpc-result'; id: number; ok: true; value: unknown }
  | { kind: 'rpc-result'; id: number; ok: false; message: string };

export type RpcHandlers = Record<string, (params: never) => unknown>;

export class RpcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RpcError';
  }
}

/**
 * Answers calls with `handlers`. Error messages cross the port; handlers must never put
 * secret material in them.
 */
export function serveRpc(port: InternalPort, handlers: RpcHandlers): () => void {
  return port.onMessage((data) => {
    if (!isObject(data) || data.kind !== 'rpc-call') return;
    const call = data as unknown as RpcCall;
    const handler = Object.hasOwn(handlers, call.method) ? handlers[call.method] : undefined;
    const reply = (result: RpcResult) => port.post(result);
    if (!handler) {
      reply({
        kind: 'rpc-result',
        id: call.id,
        ok: false,
        message: `Unknown method ${call.method}`,
      });
      return;
    }
    Promise.resolve()
      .then(() => handler(call.params as never))
      .then(
        (value) => reply({ kind: 'rpc-result', id: call.id, ok: true, value }),
        (error: unknown) =>
          reply({
            kind: 'rpc-result',
            id: call.id,
            ok: false,
            message: error instanceof Error ? error.message : 'Call failed',
          }),
      );
  });
}

export interface RpcClient {
  call<T>(method: string, params?: unknown): Promise<T>;
  /** Rejects pending calls and stops listening. */
  close(): void;
}

export function createRpcClient(
  port: InternalPort,
  options: { timeoutMs?: number } = {},
): RpcClient {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  let nextId = 1;
  const stop = port.onMessage((data) => {
    if (!isObject(data) || data.kind !== 'rpc-result') return;
    const result = data as unknown as RpcResult;
    const entry = pending.get(result.id);
    if (!entry) return;
    pending.delete(result.id);
    clearTimeout(entry.timer);
    if (result.ok) entry.resolve(result.value);
    else entry.reject(new RpcError(result.message));
  });
  return {
    call<T>(method: string, params?: unknown): Promise<T> {
      const id = nextId++;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new RpcError(`${method} timed out`));
        }, timeoutMs);
        pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
        const call: RpcCall = { kind: 'rpc-call', id, method, params };
        port.post(call);
      });
    },
    close() {
      stop();
      for (const [id, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(new RpcError('Port closed'));
        pending.delete(id);
      }
    },
  };
}
