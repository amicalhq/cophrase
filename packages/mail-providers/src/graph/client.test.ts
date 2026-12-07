// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from 'vitest';
import { GraphClient } from './client.ts';

describe('Graph gateway failures', () => {
  it.each(['GET', 'POST'])('reports a transient failure without replaying %s', async (method) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify({ error: { code: 'UnknownError' } }), {
        status: 502,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const sleep = vi.fn(async () => {});
    const client = new GraphClient({
      getAccessToken: () => Promise.resolve('test-token'),
      fetch,
      baseUrl: 'https://graph.example.test/v1.0',
      maxRetries: 3,
      maxRetryWaitMs: 30_000,
      sleep,
    });
    await expect(client.request('/me', { method })).rejects.toMatchObject({
      code: 'network',
      status: 502,
      graphCode: 'UnknownError',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});
