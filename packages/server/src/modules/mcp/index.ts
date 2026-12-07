// SPDX-License-Identifier: AGPL-3.0-only

// The `mcp` capability: what the server offers MCP clients. `bootServer` loads this module in
// embedded deployment when a module provides MCP tools (local clients through the desktop app,
// over stdio). An identity provider that serves MCP clients over the network brings its own
// module with this id.
import { CAPABILITY_KEYS, type McpCapability } from '@cophrase/contracts';
import { defineModule, type ServerModule } from '../../module.ts';

export const MCP_MODULE_ID = 'mcp';

export interface McpModuleOptions {
  /** What the server offers (`mcp` capability). */
  capability: { url: string | null; oauth: boolean; apiKeys: boolean; stdio: boolean };
}

export function createMcpModule(options: McpModuleOptions): ServerModule {
  return defineModule({
    id: MCP_MODULE_ID,
    capabilities: {
      [CAPABILITY_KEYS.mcp]: { version: 1, ...options.capability } satisfies McpCapability,
    },
  });
}
