// SPDX-License-Identifier: AGPL-3.0-only

// The stdio MCP server MCP clients start in the desktop app (`CoPhrase --mcp`): it lists the tools
// itself, so a client can connect while the app is closed, and forwards every call over the
// local socket to the running app (`local.ts`). Calls fail with "Open CoPhrase" when the app
// isn't running.
import { MCP_TOOL_SCOPES } from '@cophrase/contracts';
import type { McpServer } from '@modelcontextprotocol/server';
import { serveStdio, type StdioServerHandle } from '@modelcontextprotocol/server/stdio';
import { localSocketBackend, type LocalTokenStore } from './local.ts';
import { createMcpServer } from './server.ts';

export interface StdioLauncherOptions {
  /** The app's data folder: its endpoint and app secret live under `<dataDir>/mcp`. */
  dataDir: string;
  /** The token store, or one per client name (never one shared by every client). */
  tokens: LocalTokenStore | ((clientName: string) => LocalTokenStore);
  /** A name for the client when it doesn't send one in `initialize`. */
  fallbackClientName?: string;
  approvalTimeoutMs?: number;
}

/** Serves MCP on this process's stdin and stdout until the client closes them. */
export function runStdioLauncher(options: StdioLauncherOptions): StdioServerHandle {
  let current: McpServer | undefined;
  const backend = localSocketBackend({
    dataDir: options.dataDir,
    tokens: options.tokens,
    clientName: () =>
      current?.server.getClientVersion()?.name ?? options.fallbackClientName ?? 'MCP client',
    ...(options.approvalTimeoutMs !== undefined
      ? { approvalTimeoutMs: options.approvalTimeoutMs }
      : {}),
  });
  const handle = serveStdio(() => {
    // Every tool is listed: what the app allows is decided there, per approved client.
    current = createMcpServer({ backend, scopes: MCP_TOOL_SCOPES });
    return current;
  });
  return {
    async close() {
      backend.close();
      await handle.close();
    },
  };
}
