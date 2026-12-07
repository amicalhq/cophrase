// SPDX-License-Identifier: AGPL-3.0-only

import { MCP_APP_NOT_RUNNING, type McpToolOutcome } from '@cophrase/contracts';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  LocalEndpointError,
  fileClientRegistry,
  fileTokenStore,
  localSocketBackend,
  localSocketPath,
  prepareLocalEndpoint,
  resolveLocalEndpoint,
  startLocalMcpServer,
  type LocalMcpClient,
  type LocalMcpServer,
} from '../src/local.ts';

let dir: string;
let server: LocalMcpServer | undefined;
const others: Server[] = [];
const backends: { close(): void }[] = [];

beforeEach(async () => {
  // Short: unix socket paths are limited to about 104 bytes.
  dir = await mkdtemp(join(tmpdir(), 'cophrase-'));
});
afterEach(async () => {
  for (const backend of backends.splice(0)) backend.close();
  await server?.close();
  server = undefined;
  await Promise.all(
    others.splice(0).map((other) => new Promise<void>((done) => other.close(() => done()))),
  );
  await rm(dir, { recursive: true, force: true });
});

const OK: McpToolOutcome = { status: 'ok', text: 'done', untrusted: false };

async function start(answers: boolean[]) {
  const registry = fileClientRegistry(join(dir, 'clients.json'));
  const asked: string[] = [];
  const calls: { client: LocalMcpClient; name: string; input: unknown }[] = [];
  server = await startLocalMcpServer({
    dataDir: dir,
    registry,
    ask: (name) => {
      asked.push(name);
      return Promise.resolve(answers.shift() ?? false);
    },
    call: (client, name, input) => {
      calls.push({ client, name, input });
      return Promise.resolve(OK);
    },
  });
  return { registry, asked, calls, path: server.path };
}

function launcher(tokenFile: string, name = 'Mail Helper') {
  const backend = localSocketBackend({
    dataDir: dir,
    tokens: fileTokenStore(tokenFile),
    clientName: () => name,
  });
  backends.push(backend);
  return backend;
}

describe('the local MCP bridge', () => {
  it('keeps the socket, its folder and the app secret owner-only', async () => {
    const { path } = await start([]);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, 'mcp'))).mode & 0o777).toBe(0o700);
    expect((await stat(join(dir, 'mcp', 'app.key'))).mode & 0o777).toBe(0o600);
  });

  it('asks about a new client, issues it a token, and lets it in by token afterwards', async () => {
    const { asked, calls, registry } = await start([true]);
    const tokenFile = join(dir, 'client', 'token');
    const first = launcher(tokenFile);
    expect(await first.call('list_labels', {})).toEqual(OK);
    expect(asked).toEqual(['Mail Helper']);
    expect((await stat(tokenFile)).mode & 0o777).toBe(0o600);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.client.name).toBe('Mail Helper');
    first.close();

    // A new process with the stored token: not asked again.
    const second = launcher(tokenFile);
    expect(await second.call('search_mail', { query: 'x' })).toEqual(OK);
    expect(asked).toHaveLength(1);
    expect(await registry.list()).toHaveLength(1);
  });

  it('refuses a client the user didn’t approve', async () => {
    const { calls, registry } = await start([false]);
    const outcome = await launcher(join(dir, 'denied-token')).call('list_labels', {});
    expect(outcome).toMatchObject({ status: 'refused', code: 'not_approved' });
    expect(calls).toEqual([]);
    expect(await registry.list()).toEqual([]);
  });

  it('asks again for a client claiming an approved name without its token', async () => {
    const { asked, calls } = await start([true, false]);
    await launcher(join(dir, 'a'), 'Mail Helper').call('list_labels', {});
    // Same name, no token: a name alone is spoofable.
    expect(await launcher(join(dir, 'b'), 'Mail Helper').call('list_labels', {})).toMatchObject({
      status: 'refused',
      code: 'not_approved',
    });
    expect(asked).toEqual(['Mail Helper', 'Mail Helper']);
    expect(calls).toHaveLength(1);
  });

  it('rejects a wrong token like a new client', async () => {
    const { asked } = await start([false]);
    const tokenFile = join(dir, 'forged');
    await fileTokenStore(tokenFile).write('forged-token');
    expect(await launcher(tokenFile).call('list_labels', {})).toMatchObject({ status: 'refused' });
    expect(asked).toHaveLength(1);
  });

  it('says to open CoPhrase when the app isn’t running', async () => {
    expect(await launcher(join(dir, 'token')).call('list_labels', {})).toEqual({
      status: 'refused',
      code: 'app_not_running',
      message: MCP_APP_NOT_RUNNING,
    });
    // Prepared once but closed: still "not running".
    await start([]);
    await server!.close();
    server = undefined;
    expect(await launcher(join(dir, 'token')).call('list_labels', {})).toMatchObject({
      code: 'app_not_running',
    });
  });

  it('cuts a revoked client off at once', async () => {
    const { registry } = await start([true]);
    const tokenFile = join(dir, 'token');
    const backend = launcher(tokenFile);
    await backend.call('list_labels', {});
    const [client] = await registry.list();
    await registry.revoke(client!.id);
    server!.disconnect([client!.id]);
    // The old token no longer works: it is asked about again (and refused here).
    expect(await backend.call('list_labels', {})).toMatchObject({ status: 'refused' });
    expect(await registry.verify((await fileTokenStore(tokenFile).read())!)).toBeNull();
  });

  it('refuses a call from a client revoked in the registry without a disconnect', async () => {
    const { registry, calls } = await start([true]);
    const backend = launcher(join(dir, 'token'));
    await backend.call('list_labels', {});
    const [client] = await registry.list();
    // Revoked by another path (the file changed): the open connection's next call is refused.
    await registry.revoke(client!.id);
    expect(await backend.call('list_labels', {})).toMatchObject({ code: 'revoked' });
    expect(calls).toHaveLength(1);
  });

  it('refuses a revoked client that reconnects with its old token, even before the file changes', async () => {
    const { registry, asked } = await start([true, false]);
    const tokenFile = join(dir, 'token');
    await launcher(tokenFile).call('list_labels', {});
    const [client] = await registry.list();
    // Disconnected in Settings; the registry write has not happened yet.
    server!.disconnect([client!.id]);
    expect(await launcher(tokenFile).call('list_labels', {})).toMatchObject({
      code: 'not_approved',
    });
    expect(asked).toHaveLength(2);
  });

  it('refuses calls while the app can’t serve them', async () => {
    server = await startLocalMcpServer({
      dataDir: dir,
      registry: fileClientRegistry(join(dir, 'clients.json')),
      ask: () => Promise.resolve(true),
      call: () => Promise.resolve(OK),
      unavailable: () => 'CoPhrase can’t run tools right now.',
    });
    expect(await launcher(join(dir, 't')).call('list_labels', {})).toMatchObject({
      status: 'refused',
      code: 'unavailable',
    });
  });
});

describe('the endpoint’s safety checks', () => {
  it('sends no token to an endpoint that can’t prove it holds the app secret', async () => {
    // A squatter listening where the app would, in a private folder with a secret file the
    // launcher reads, but answering with its own key.
    const endpoint = await prepareLocalEndpoint(dir);
    const received: string[] = [];
    const impostor = createServer((socket) => {
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        received.push(chunk);
        socket.write(`${JSON.stringify({ v: 1, type: 'proof', proof: 'x'.repeat(43) })}\n`);
      });
    });
    others.push(impostor);
    await new Promise<void>((done) => impostor.listen(endpoint.path, () => done()));
    await chmod(endpoint.path, 0o600);
    const tokenFile = join(dir, 'token');
    await fileTokenStore(tokenFile).write('the-real-token');
    expect(await launcher(tokenFile).call('list_labels', {})).toMatchObject({
      code: 'app_not_verified',
    });
    expect(received.join('')).not.toContain('the-real-token');
    expect(received.join('')).toContain('"challenge"');
  });

  it('refuses a folder open to other users', async () => {
    await mkdir(join(dir, 'mcp'), { mode: 0o755 });
    await chmod(join(dir, 'mcp'), 0o755);
    await expect(prepareLocalEndpoint(dir)).rejects.toBeInstanceOf(LocalEndpointError);
    await expect(resolveLocalEndpoint(dir)).rejects.toMatchObject({ code: 'insecure' });
  });

  it('refuses a symlinked folder', async () => {
    const elsewhere = join(dir, 'elsewhere');
    await mkdir(elsewhere, { mode: 0o700 });
    await symlink(elsewhere, join(dir, 'mcp'));
    await expect(prepareLocalEndpoint(dir)).rejects.toMatchObject({ code: 'insecure' });
  });

  it('refuses a folder owned by someone else', async () => {
    await prepareLocalEndpoint(dir);
    const uid = (process.getuid?.() ?? 0) + 1;
    await expect(resolveLocalEndpoint(dir, { uid })).rejects.toMatchObject({ code: 'insecure' });
    await expect(prepareLocalEndpoint(dir, { uid })).rejects.toMatchObject({ code: 'insecure' });
  });

  it('refuses a readable app secret and a socket open to others', async () => {
    const endpoint = await prepareLocalEndpoint(dir);
    await chmod(join(dir, 'mcp', 'app.key'), 0o644);
    await expect(resolveLocalEndpoint(dir)).rejects.toMatchObject({ code: 'insecure' });
    await chmod(join(dir, 'mcp', 'app.key'), 0o600);
    const loose = createServer();
    others.push(loose);
    await new Promise<void>((done) => loose.listen(endpoint.path, () => done()));
    await chmod(endpoint.path, 0o666);
    await expect(resolveLocalEndpoint(dir)).rejects.toMatchObject({ code: 'insecure' });
  });

  it('won’t start over something in the socket’s place', async () => {
    const endpoint = await prepareLocalEndpoint(dir);
    await writeFile(endpoint.path, 'not a socket');
    await expect(
      startLocalMcpServer({
        dataDir: dir,
        registry: fileClientRegistry(join(dir, 'clients.json')),
        ask: () => Promise.resolve(true),
        call: () => Promise.resolve(OK),
      }),
    ).rejects.toMatchObject({ code: 'insecure' });
  });
});

describe('the launcher’s token file', () => {
  it('reads only a private file of this user, and never writes through a symlink', async () => {
    const folder = join(dir, 'tokens');
    const file = join(folder, 'client.token');
    const store = fileTokenStore(file);
    await store.write('secret-token');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(folder)).mode & 0o777).toBe(0o700);
    expect(await store.read()).toBe('secret-token');

    await chmod(file, 0o644);
    expect(await store.read()).toBeNull();
    await chmod(file, 0o600);
    expect(await fileTokenStore(file, { uid: (process.getuid?.() ?? 0) + 1 }).read()).toBeNull();

    // A symlink planted where the token goes: not read, not written through.
    const elsewhere = join(dir, 'elsewhere.txt');
    await writeFile(elsewhere, 'untouched', { mode: 0o600 });
    const planted = join(folder, 'planted.token');
    await symlink(elsewhere, planted);
    expect(await fileTokenStore(planted).read()).toBeNull();
    await expect(fileTokenStore(planted).write('secret-token')).rejects.toThrow();
    expect(await readFile(elsewhere, 'utf8')).toBe('untouched');

    // A folder open to others: refused both ways.
    await chmod(folder, 0o755);
    expect(await store.read()).toBeNull();
    await expect(store.write('other')).rejects.toThrow();
  });

  it('keeps one token per client name when given a store per name', async () => {
    const { asked } = await start([true, true]);
    const perClient = (name: string) => fileTokenStore(join(dir, 'per', `${name}.token`));
    const make = (name: string) => {
      const backend = localSocketBackend({
        dataDir: dir,
        tokens: perClient,
        clientName: () => name,
      });
      backends.push(backend);
      return backend;
    };
    await make('alpha').call('list_labels', {});
    await make('beta').call('list_labels', {});
    expect(await perClient('alpha').read()).not.toBe(await perClient('beta').read());
    expect(asked).toEqual(['alpha', 'beta']);
  });
});

describe('localSocketPath', () => {
  it('stays in the data folder, else in a private runtime folder, never a shared one', () => {
    expect(localSocketPath('/data')).toBe('/data/mcp/mcp.sock');
    const long = `/${'x'.repeat(200)}`;
    expect(
      localSocketPath(long, { platform: 'linux', env: { XDG_RUNTIME_DIR: '/run/user/1000' } }),
    ).toMatch(/^\/run\/user\/1000\/cophrase-mcp-[0-9a-f]{16}\/mcp\.sock$/);
    expect(() => localSocketPath(long, { platform: 'linux', env: {} })).toThrow(LocalEndpointError);
    expect(Buffer.byteLength(localSocketPath(long, { platform: 'darwin' }))).toBeLessThan(104);
  });

  it('names the Windows pipe after the per-user secret', async () => {
    const endpoint = await prepareLocalEndpoint(dir, { platform: 'win32' });
    expect(endpoint.path).toMatch(/^\\\\\.\\pipe\\cophrase-mcp-[0-9a-f]{32}$/);
    expect((await resolveLocalEndpoint(dir, { platform: 'win32' })).path).toBe(endpoint.path);
  });
});
