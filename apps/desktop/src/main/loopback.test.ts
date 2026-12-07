// SPDX-License-Identifier: AGPL-3.0-only

import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { describe, expect, it } from 'vitest';
import { LoopbackClosed, LoopbackTimeout, openLoopbackListener } from './loopback.ts';

/** Whether a TCP connection to host:port is accepted. */
function reachable(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

/** Status of a callback request with the given Host header (DNS rebinding check). */
function hostStatus(port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path: '/callback?code=abc&state=xyz', headers: { host } },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.once('error', reject);
    req.end();
  });
}

describe('OAuth loopback listener', () => {
  it('listens on 127.0.0.1 only, on a random port', async () => {
    const first = await openLoopbackListener();
    const second = await openLoopbackListener();
    try {
      expect(first.redirectUri).toBe(`http://127.0.0.1:${first.port}/callback`);
      expect(first.port).not.toBe(second.port);
      expect(await reachable('127.0.0.1', first.port)).toBe(true);
      expect(await reachable('::1', first.port)).toBe(false);
    } finally {
      first.close();
      second.close();
      await Promise.all([first.closed, second.closed]);
    }
  });

  it('accepts exactly one callback with the flow state, then stops listening', async () => {
    const listener = await openLoopbackListener();
    const base = `http://127.0.0.1:${listener.port}`;
    // Before the flow's state is known nothing is accepted.
    expect((await fetch(`${base}/callback?code=abc&state=xyz`)).status).toBe(404);
    listener.expectState('xyz');
    const favicon = await fetch(`${base}/favicon.ico`);
    expect(favicon.status).toBe(404);
    const post = await fetch(`${base}/callback?state=xyz`, { method: 'POST' });
    expect(post.status).toBe(404);
    const forged = await fetch(`${base}/callback?code=stolen&state=forged`);
    expect(forged.status).toBe(404);
    expect(await hostStatus(listener.port, 'localhost')).toBe(404);
    expect(await hostStatus(listener.port, `evil.test:${listener.port}`)).toBe(404);
    const response = await fetch(`${base}/callback?code=abc&state=xyz`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await response.text()).toContain('return to CoPhrase');
    const query = await listener.callback;
    expect(query.get('code')).toBe('abc');
    expect(query.get('state')).toBe('xyz');
    await listener.closed;
    expect(await reachable('127.0.0.1', listener.port)).toBe(false);
  });

  it('closes after the timeout', async () => {
    const listener = await openLoopbackListener({ timeoutMs: 50 });
    await expect(listener.callback).rejects.toBeInstanceOf(LoopbackTimeout);
    await listener.closed;
    expect(await reachable('127.0.0.1', listener.port)).toBe(false);
  });

  it('rejects the callback when closed early', async () => {
    const listener = await openLoopbackListener();
    listener.close();
    listener.close();
    await expect(listener.callback).rejects.toBeInstanceOf(LoopbackClosed);
    await listener.closed;
    expect(await reachable('127.0.0.1', listener.port)).toBe(false);
  });
});
