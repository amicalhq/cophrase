// SPDX-License-Identifier: AGPL-3.0-only

import { afterEach, describe, expect, it } from 'vitest';
import { createRpcClient, RpcError, serveRpc } from './rpc.ts';
import { portPair } from './test-ports.ts';

let close: (() => void) | undefined;
afterEach(() => close?.());

describe('rpc over a port', () => {
  it('calls handlers and returns their values, including bytes', async () => {
    const pair = portPair();
    close = pair.close;
    serveRpc(pair.b, {
      double: (params: { n: number }) => params.n * 2,
      bytes: async () => Promise.resolve(Uint8Array.from([1, 2, 3])),
    });
    const client = createRpcClient(pair.a);
    expect(await client.call<number>('double', { n: 21 })).toBe(42);
    expect(await client.call<Uint8Array>('bytes')).toEqual(Uint8Array.from([1, 2, 3]));
  });

  it('rejects with the handler error message and for unknown methods', async () => {
    const pair = portPair();
    close = pair.close;
    serveRpc(pair.b, {
      fail: () => {
        throw new Error('nope');
      },
    });
    const client = createRpcClient(pair.a);
    await expect(client.call('fail')).rejects.toThrow(new RpcError('nope'));
    await expect(client.call('missing')).rejects.toThrow('Unknown method missing');
    await expect(client.call('toString')).rejects.toThrow('Unknown method toString');
  });

  it('times out unanswered calls', async () => {
    const pair = portPair();
    close = pair.close;
    const client = createRpcClient(pair.a, { timeoutMs: 20 });
    await expect(client.call('silent')).rejects.toThrow('silent timed out');
  });

  it('rejects pending calls on close', async () => {
    const pair = portPair();
    close = pair.close;
    const client = createRpcClient(pair.a);
    const pending = client.call('silent');
    client.close();
    await expect(pending).rejects.toThrow('Port closed');
  });
});
