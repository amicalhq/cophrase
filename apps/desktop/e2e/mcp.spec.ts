// SPDX-License-Identifier: AGPL-3.0-only

// Local MCP: an MCP client starts `CoPhrase --mcp` (a second process of the same app),
// which reaches the running app over its owner-only local socket. The first connection asks the
// user (answered here through the test hook), approving issues a token, Settings lists and
// revokes the client, and with the app closed calls say to open CoPhrase.
import { MCP_APP_NOT_RUNNING } from '@cophrase/contracts';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { expect, test, type ElectronApplication } from '@playwright/test';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { launchApp, mcpLauncher, newUserDataDir, removeUserDataDirs, serverCall } from './app.ts';

// The app's executable is a GUI program on Windows: `CoPhrase --mcp` gets no usable stdin or
// stdout there, so MCP clients cannot use it yet (a console launcher is still to do).
test.skip(process.platform === 'win32', 'local MCP does not work on Windows yet');

interface Hooks {
  answerMcp(allow: boolean): void;
  mcpAsks(): string[];
}

interface DesktopMcp {
  list(): Promise<{
    clients: { id: string; name: string; createdAt: string; lastUsedAt: string | null }[];
    launcher: { command: string; args: string[] };
  }>;
  revoke(id: string): Promise<boolean>;
}

const clients: Client[] = [];

test.afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  removeUserDataDirs();
});

const answerMcp = (app: ElectronApplication, allow: boolean) =>
  app.evaluate(
    (_electron, value) =>
      (globalThis as unknown as { __cophraseTest: Hooks }).__cophraseTest.answerMcp(value),
    allow,
  );

const mcpAsks = (app: ElectronApplication) =>
  app.evaluate(() => (globalThis as unknown as { __cophraseTest: Hooks }).__cophraseTest.mcpAsks());

/** Starts `CoPhrase --mcp` as an MCP client would and connects to it over stdio. */
async function connectClient(userDataDir: string, name: string, tokenFile: string) {
  const launcher = mcpLauncher(userDataDir, ['--token-file', tokenFile]);
  const client = new Client({ name, version: '1.0.0' });
  clients.push(client);
  await client.connect(new StdioClientTransport({ ...launcher, stderr: 'inherit' }));
  return client;
}

const errorCode = (result: { _meta?: Record<string, unknown> }) => result._meta?.['cophrase/error'];

test('an MCP client uses the running app once approved; Settings revokes it', async () => {
  const userDataDir = newUserDataDir();
  const app = await launchApp(userDataDir);
  const page = await app.firstWindow();
  await serverCall(app, 'status');

  // The first client is approved in the app and gets a token beside its configuration.
  await answerMcp(app, true);
  const firstToken = join(userDataDir, 'clients', 'first.token');
  const first = await connectClient(userDataDir, 'Approved client', firstToken);
  const { tools } = await first.listTools();
  expect(tools.map((tool) => tool.name)).toEqual(
    expect.arrayContaining(['list_labels', 'search_mail', 'create_draft']),
  );
  const labels = await first.callTool({ name: 'list_labels', arguments: {} });
  expect(labels.isError).toBeFalsy();
  const search = await first.callTool({ name: 'search_mail', arguments: { query: 'hello' } });
  expect(search.isError).toBeFalsy();
  expect(await mcpAsks(app)).toEqual(['Approved client']);
  expect(statSync(firstToken).mode & 0o777).toBe(0o600);
  expect(statSync(join(userDataDir, 'mcp', 'clients.json')).mode & 0o777).toBe(0o600);

  // A second client without a token is refused when the user says no.
  await answerMcp(app, false);
  const secondToken = join(userDataDir, 'clients', 'second.token');
  const second = await connectClient(userDataDir, 'Unknown client', secondToken);
  const refused = await second.callTool({ name: 'list_labels', arguments: {} });
  expect(refused.isError).toBe(true);
  expect(errorCode(refused)).toBe('not_approved');
  expect(existsSync(secondToken)).toBe(false);
  expect(await mcpAsks(app)).toEqual(['Approved client', 'Unknown client']);

  // Settings lists the approved client and the launch command; revoking ends its connection.
  const desktopMcp = () =>
    page.evaluate(() =>
      (window as unknown as { cophraseDesktop: { mcp: DesktopMcp } }).cophraseDesktop.mcp.list(),
    );
  const listed = await desktopMcp();
  expect(listed.clients).toEqual([expect.objectContaining({ name: 'Approved client' })]);
  expect(listed.launcher.args).toContain('--mcp');
  const revoked = await page.evaluate(
    (id) =>
      (window as unknown as { cophraseDesktop: { mcp: DesktopMcp } }).cophraseDesktop.mcp.revoke(
        id,
      ),
    listed.clients[0]!.id,
  );
  expect(revoked).toBe(true);
  expect((await desktopMcp()).clients).toEqual([]);
  const afterRevoke = await first.callTool({ name: 'list_labels', arguments: {} });
  expect(afterRevoke.isError).toBe(true);
  expect(errorCode(afterRevoke)).toBe('not_approved');

  await app.close();

  // With the app closed the launcher still lists its tools; calls say to open CoPhrase.
  const third = await connectClient(
    userDataDir,
    'Late client',
    join(userDataDir, 'clients', 'third.token'),
  );
  expect((await third.listTools()).tools.length).toBeGreaterThan(0);
  const closed = await third.callTool({ name: 'list_labels', arguments: {} });
  expect(closed.isError).toBe(true);
  expect(errorCode(closed)).toBe('app_not_running');
  expect(closed.content).toEqual([{ type: 'text', text: MCP_APP_NOT_RUNNING }]);
});
