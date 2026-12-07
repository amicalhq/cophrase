// SPDX-License-Identifier: AGPL-3.0-only

// Streamable HTTP (`/mcp`, for a host that serves MCP over HTTP): a web-standard handler serving
// each request with a fresh server for the authenticated caller. Authentication happens before this
// handler (the host verifies the bearer token and its audience); this layer never reads
// credentials. Both protocol eras are served per request without sessions: 2026-07-28, and 2025-era
// clients statelessly.
import { createMcpHandler, type AuthInfo } from '@modelcontextprotocol/server';
import { createMcpServer, type McpToolBackend } from './server.ts';

/** Who is calling, as the host authenticated them. */
export interface McpHttpCaller {
  backend: McpToolBackend;
  /** The caller's tool scopes (`read`, `triage`, `compose`). */
  scopes: readonly string[];
  /** The OAuth client, API key or local client behind the call (for the SDK's `AuthInfo`). */
  clientId: string;
}

export interface McpHttpHandler {
  /** Serves one request for an authenticated caller. */
  fetch(request: Request, caller: McpHttpCaller): Promise<Response>;
  close(): Promise<void>;
}

/**
 * Methods this server doesn't serve over HTTP: `subscriptions/listen` would hold a stream open
 * past a revocation, and nothing here changes while a caller is connected.
 */
export const REFUSED_HTTP_METHODS: ReadonlySet<string> = new Set(['subscriptions/listen']);

function refusedMessage(body: unknown): { id: unknown } | null {
  const messages = Array.isArray(body) ? body : [body];
  for (const message of messages) {
    const value = message as { method?: unknown; id?: unknown } | null;
    if (value && typeof value.method === 'string' && REFUSED_HTTP_METHODS.has(value.method)) {
      return { id: value.id ?? null };
    }
  }
  return null;
}

/** Where the caller rides in `AuthInfo.extra` (in process only, never serialized). */
const CALLER = 'cophraseCaller';

export function createMcpHttpHandler(
  options: { onError?: (error: Error) => void } = {},
): McpHttpHandler {
  const handler = createMcpHandler(
    ({ authInfo }) => {
      const caller = authInfo?.extra?.[CALLER] as McpHttpCaller | undefined;
      // Never reached without a caller: `fetch` below always passes one.
      if (!caller) throw new Error('MCP request without an authenticated caller');
      return createMcpServer({ backend: caller.backend, scopes: caller.scopes });
    },
    {
      responseMode: 'json',
      maxRequestBodySize: 1024 * 1024,
      ...(options.onError ? { onerror: options.onError } : {}),
    },
  );
  return {
    async fetch(request, caller) {
      const authInfo: AuthInfo = {
        token: '',
        clientId: caller.clientId,
        scopes: [...caller.scopes],
        extra: { [CALLER]: caller },
      };
      if (request.method !== 'POST') return handler.fetch(request, { authInfo });
      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(await request.text());
      } catch {
        return Response.json(
          { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null },
          { status: 400 },
        );
      }
      const refused = refusedMessage(parsedBody);
      if (refused) {
        return Response.json({
          jsonrpc: '2.0',
          error: { code: -32601, message: 'Method not found' },
          id: refused.id,
        });
      }
      return handler.fetch(request, { authInfo, parsedBody });
    },
    close: () => handler.close(),
  };
}
