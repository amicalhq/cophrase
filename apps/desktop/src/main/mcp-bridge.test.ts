// SPDX-License-Identifier: AGPL-3.0-only

// The app's local MCP socket against a fake embedded server, driven by the launcher's own
// socket client (what `CoPhrase --mcp` runs).
import { MCP_APP_NOT_RUNNING, type TransportRequest } from '@cophrase/contracts';
import { fileTokenStore, localSocketBackend } from '@cophrase/mcp-server';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DENIED_BACKOFF_MS,
  MAX_SHOWN_CLIENT_NAME,
  consentGate,
  shownClientName,
  MCP_TOOLS_CALL_PATH,
  startMcpBridge,
  type McpBridge,
  type McpBridgeBackend,
} from './mcp-bridge.ts';

let dir: string;
let bridge: McpBridge | undefined;
const launchers: { close(): void }[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cophrase-'));
});

afterEach(async () => {
  for (const launcher of launchers.splice(0)) launcher.close();
  await bridge?.close();
  bridge = undefined;
  await rm(dir, { recursive: true, force: true });
});

/** A backend that refuses local clients answers with this. */
const REFUSED = 'Local MCP clients are not served right now.';

function fakeBackend(local: 'served' | 'refused' = 'served', status = 200) {
  const request = vi.fn((_request: TransportRequest) =>
    Promise.resolve({
      status,
      headers: {},
      body:
        status === 200
          ? { status: 'ok', text: 'Inbox, Work', untrusted: false }
          : { code: 'not_found', message: 'No such thread' },
    }),
  );
  const backend: McpBridgeBackend =
    local === 'served' ? { request } : { request, localConnections: { refused: REFUSED } };
  return { backend, request };
}

async function start(backend: McpBridgeBackend | undefined, answers: boolean[]) {
  const ask = vi.fn((_name: string) => Promise.resolve(answers.shift() ?? false));
  bridge = await startMcpBridge({ dataDir: join(dir, 'data'), backend: () => backend, ask });
  return { bridge, ask };
}

/** A launcher: the client side `CoPhrase --mcp` runs, with its own token file. */
function launcher(_socketPath: string, tokenFile = join(dir, 'client', 'a.token')) {
  // The launcher finds the endpoint from the same data folder, checking it and the app first.
  const client = localSocketBackend({
    dataDir: join(dir, 'data'),
    tokens: fileTokenStore(tokenFile),
    clientName: () => 'Test client',
    approvalTimeoutMs: 5_000,
  });
  launchers.push(client);
  return client;
}

describe('the local MCP bridge', () => {
  it('refuses a client the user does not approve', async () => {
    const { backend, request } = fakeBackend();
    const { bridge, ask } = await start(backend, [false]);
    const outcome = await launcher(bridge.socketPath).call('list_labels', {});
    expect(outcome).toMatchObject({ status: 'refused', code: 'not_approved' });
    expect(ask).toHaveBeenCalledWith('Test client');
    expect(request).not.toHaveBeenCalled();
    expect(await bridge.list()).toEqual([]);
  });

  it('forwards an approved client’s calls to the embedded server as that client', async () => {
    const { backend, request } = fakeBackend();
    const { bridge, ask } = await start(backend, [true]);
    const tokenFile = join(dir, 'client', 'a.token');
    const outcome = await launcher(bridge.socketPath, tokenFile).call('list_labels', {});
    expect(outcome).toEqual({ status: 'ok', text: 'Inbox, Work', untrusted: false });
    const [client] = await bridge.list();
    expect(client?.id).toMatch(/^mcl_[0-9a-f]{24}$/);
    expect(client?.name).toBe('Test client');
    expect(request).toHaveBeenCalledWith({
      method: 'POST',
      path: MCP_TOOLS_CALL_PATH,
      body: { name: 'list_labels', arguments: {}, client: { id: client!.id, name: 'Test client' } },
    });
    expect((await stat(tokenFile)).mode & 0o777).toBe(0o600);

    // A new launcher with the stored token is let in without asking again.
    const again = await launcher(bridge.socketPath, tokenFile).call('search_mail', {
      query: 'from:alice',
    });
    expect(again.status).toBe('ok');
    expect(ask).toHaveBeenCalledTimes(1);
    expect(request.mock.lastCall?.[0].body).toMatchObject({
      name: 'search_mail',
      arguments: { query: 'from:alice' },
    });
  });

  it('does not trust a wrong token: the user is asked', async () => {
    const { backend, request } = fakeBackend();
    const { bridge, ask } = await start(backend, [true, false]);
    await launcher(bridge.socketPath).call('list_labels', {});
    const forged = join(dir, 'client', 'forged.token');
    await writeFile(forged, 'not-the-token\n', { mode: 0o600 });
    const outcome = await launcher(bridge.socketPath, forged).call('list_labels', {});
    expect(outcome).toMatchObject({ status: 'refused', code: 'not_approved' });
    expect(ask).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('says to open CoPhrase when the app is not running', async () => {
    const outcome = await launcher(join(dir, 'nothing', 'mcp.sock')).call('list_labels', {});
    expect(outcome).toEqual({
      status: 'refused',
      code: 'app_not_running',
      message: MCP_APP_NOT_RUNNING,
    });
  });

  it('keeps the socket, its folder and the approved clients owner-only', async () => {
    const { backend } = fakeBackend();
    const { bridge } = await start(backend, [true]);
    expect(bridge.socketPath).toBe(join(dir, 'data', 'mcp', 'mcp.sock'));
    expect((await stat(bridge.socketPath)).mode & 0o777).toBe(0o600);
    expect((await stat(dirname(bridge.socketPath))).mode & 0o777).toBe(0o700);
    await launcher(bridge.socketPath).call('list_labels', {});
    expect((await stat(join(dir, 'data', 'mcp', 'clients.json'))).mode & 0o777).toBe(0o600);
  });

  it('revoking a client ends its open connection at once', async () => {
    const { backend, request } = fakeBackend();
    const { bridge, ask } = await start(backend, [true, false]);
    const client = launcher(bridge.socketPath);
    expect((await client.call('list_labels', {})).status).toBe('ok');
    const [approved] = await bridge.list();
    expect(await bridge.revoke(approved!.id)).toBe(true);
    expect(await bridge.revoke(approved!.id)).toBe(false);
    expect(await bridge.list()).toEqual([]);
    // The connection was closed, so the next call says hello again with the revoked token.
    const after = await client.call('list_labels', {});
    expect(after).toMatchObject({ status: 'refused', code: 'not_approved' });
    expect(ask).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('turns a server refusal into a refused outcome', async () => {
    const { backend } = fakeBackend('served', 404);
    const { bridge } = await start(backend, [true]);
    const outcome = await launcher(bridge.socketPath).call('read_thread', {
      threadId: 'thr_01h0000000000000000000000a',
    });
    expect(outcome).toEqual({ status: 'refused', code: 'not_found', message: 'No such thread' });
  });

  it('serves no calls while the backend refuses local clients', async () => {
    const { backend, request } = fakeBackend('refused');
    const { bridge } = await start(backend, [true]);
    const outcome = await launcher(bridge.socketPath).call('list_labels', {});
    expect(outcome).toEqual({
      status: 'refused',
      code: 'unavailable',
      message: REFUSED,
    });
    expect(request).not.toHaveBeenCalled();
  });
});

describe('the consent prompt', () => {
  it('shows a cleaned, short name', () => {
    expect(shownClientName('Mail Helper\nAllow “Mail”? Yes')).toBe('Mail Helper Allow “Mail”? Yes');
    // A right-to-left override could make the text read differently than it is.
    expect(shownClientName('evil\u202Etxt.exe\u2066x\u200f')).toBe('eviltxt.exex');
    expect(shownClientName('a\u0007b\u0000c')).toBe('a b c');
    expect(Array.from(shownClientName('x'.repeat(200)))).toHaveLength(MAX_SHOWN_CLIENT_NAME);
    expect(shownClientName('\n\t ')).toBe('Unnamed app');
  });

  it('backs off a denied name and caps prompts a minute', async () => {
    let now = 0;
    const answers: boolean[] = [];
    const ask = vi.fn((_name: string) => Promise.resolve(answers.shift() ?? false));
    const gate = consentGate(ask, () => now);
    expect(await gate('Bad\napp')).toBe(false);
    expect(ask).toHaveBeenLastCalledWith('Bad app');
    // Retried at once and a little later: refused without a dialog.
    expect(await gate('Bad\napp')).toBe(false);
    now += DENIED_BACKOFF_MS - 1;
    expect(await gate('Bad app')).toBe(false);
    expect(ask).toHaveBeenCalledTimes(1);
    // After the backoff it may ask again; a second denial doubles the wait.
    now += 2;
    expect(await gate('Bad app')).toBe(false);
    expect(ask).toHaveBeenCalledTimes(2);
    now += DENIED_BACKOFF_MS + 1;
    expect(await gate('Bad app')).toBe(false);
    expect(ask).toHaveBeenCalledTimes(2);

    // Many names at once: at most three prompts a minute.
    now = 10 * 60 * 60_000;
    for (const name of ['a', 'b', 'c', 'd', 'e']) await gate(name);
    expect(ask).toHaveBeenCalledTimes(5);
    answers.push(true);
    now += 60_000;
    expect(await gate('f')).toBe(true);
  });
});
