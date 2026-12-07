// SPDX-License-Identifier: AGPL-3.0-only

// @cophrase/mcp-server: CoPhrase's tool set (search, read, labels, triage, drafts; never send) as
// an MCP server. The host supplies a backend that runs each call as the calling user.
// - On a network: `createMcpHttpHandler` (Streamable HTTP at `/mcp`).
// - In the desktop app: `startLocalMcpServer` in the app, `runStdioLauncher` (from `./stdio`) in the
//   process an MCP client starts.
export * from './http.ts';
export * from './local.ts';
export * from './server.ts';
