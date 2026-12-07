// SPDX-License-Identifier: AGPL-3.0-only

// The desktop's MCP call route: `POST /v1/mcp/tools/call`, how the desktop app forwards an
// approved local client's call as the local user (embedded deployment only; the embedded server
// has no port, so it is reachable only through the app). A network endpoint for remote MCP
// clients is the identity provider's to serve (`ServerIdentity.routes`), since it decides which
// credentials such clients present.
import {
  MCP_TOOL_SCOPES,
  McpToolCallRequest,
  isMcpToolName,
  type McpToolOutcome,
} from '@cophrase/contracts';
import type { FastifyInstance } from 'fastify';
import { ServerError, badRequestFromZod } from './errors.ts';
import type { McpToolProvider } from './module.ts';

/** Registers the desktop's call route for the tools of `provider` (embedded deployment). */
export function registerLocalMcpRoute(app: FastifyInstance, provider: McpToolProvider): void {
  app.post(
    '/v1/mcp/tools/call',
    { config: { apiScope: 'person', summary: 'Run an MCP tool call (desktop only)' } },
    async (request): Promise<McpToolOutcome> => {
      const ctx = request.cophraseContext;
      if (!ctx || ctx.authMethod !== 'local') {
        throw new ServerError('forbidden', 'Only the desktop app forwards local MCP calls');
      }
      const body = McpToolCallRequest.safeParse(request.body);
      if (!body.success) throw badRequestFromZod(body.error, 'Invalid MCP tool call');
      const { name, client } = body.data;
      if (!isMcpToolName(name)) {
        return { status: 'refused', code: 'unknown_tool', message: 'No such tool' };
      }
      return provider.call(
        ctx,
        { kind: 'local', id: client.id, name: client.name },
        MCP_TOOL_SCOPES,
        name,
        body.data.arguments ?? {},
      );
    },
  );
}
