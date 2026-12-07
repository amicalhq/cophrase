// SPDX-License-Identifier: AGPL-3.0-only

// The app's side of local MCP: an owner-only local socket in the app's data folder that
// `CoPhrase --mcp` launchers connect to (no TCP port). A new client is let in only when the user
// approves it in a native dialog; the approval issues it a token, and later connections must
// present that token (a name alone is spoofable). Approved clients' tool calls go to the
// current backend as the local user (`POST /v1/mcp/tools/call`), so approvals, Activity and undo
// work as for in-app AI. Settings lists the approved clients and revokes them.
import {
  MAX_SHOWN_CLIENT_NAME,
  McpToolOutcome,
  shownClientName,
  type TransportRequest,
  type TransportResponse,
} from '@cophrase/contracts';
import { fileClientRegistry, startLocalMcpServer, type LocalMcpClient } from '@cophrase/mcp-server';
import { join } from 'node:path';

export type { LocalMcpClient };

/** The tool-call route of the built-in server. */
export const MCP_TOOLS_CALL_PATH = '/v1/mcp/tools/call';

/** Shown while the app switches from one backend to another. */
export const MCP_SWITCHING_MESSAGE = 'CoPhrase is restarting its server. Try again in a moment.';

/** A client id as the registry issues them. */
export const LOCAL_MCP_CLIENT_ID = /^mcl_[0-9a-f]{24}$/;

/** What the bridge needs of the current backend (main/backend.ts). */
export interface McpBridgeBackend {
  /** Set when local clients can't use this backend: every call is refused with `refused`. */
  readonly localConnections?: { refused: string };
  request(request: TransportRequest): Promise<TransportResponse>;
}

export interface McpBridgeOptions {
  /** The app's data folder: the socket and the approved clients live in `<dataDir>/mcp/`. */
  dataDir: string;
  /** The current backend, or undefined while switching. */
  backend: () => McpBridgeBackend | undefined;
  /**
   * Asks the user whether an app may use CoPhrase; true approves. Gets the name the app gave
   * itself, already cleaned (`shownClientName`); denials back off (`consentGate`).
   */
  ask: (shownName: string) => Promise<boolean>;
  /** The clock (tests). */
  now?: () => number;
  onError?: (error: unknown) => void;
}

export interface McpBridge {
  readonly socketPath: string;
  list(): Promise<LocalMcpClient[]>;
  /** Removes an approved client and ends its open connection at once. */
  revoke(id: string): Promise<boolean>;
  close(): Promise<void>;
}

/** The longest client name a consent prompt shows. */
// The name cleaner is shared with the server's consent screen.
export { MAX_SHOWN_CLIENT_NAME, shownClientName };

/** After a denial, the same name is refused without asking for this long, doubling each time. */
export const DENIED_BACKOFF_MS = 60_000;
export const MAX_DENIED_BACKOFF_MS = 60 * 60_000;
/** At most this many prompts a minute, whatever the names. */
export const MAX_PROMPTS_PER_MINUTE = 3;

/**
 * Wraps the consent prompt: names are cleaned before they are shown, a denied name is refused
 * silently for a while (backing off), and prompts are capped per minute, so a program retrying
 * can't flood the user with dialogs.
 */
export function consentGate(
  ask: (shownName: string) => Promise<boolean>,
  now: () => number = Date.now,
): (name: string) => Promise<boolean> {
  const denied = new Map<string, { until: number; backoff: number }>();
  const prompts: number[] = [];
  return async (name) => {
    const shown = shownClientName(name);
    const at = now();
    const last = denied.get(shown);
    if (last && at < last.until) return false;
    while (prompts.length > 0 && at - prompts[0]! >= 60_000) prompts.shift();
    if (prompts.length >= MAX_PROMPTS_PER_MINUTE) return false;
    prompts.push(at);
    const allowed = await ask(shown);
    if (allowed) {
      denied.delete(shown);
    } else {
      const backoff = last ? Math.min(last.backoff * 2, MAX_DENIED_BACKOFF_MS) : DENIED_BACKOFF_MS;
      denied.set(shown, { until: now() + backoff, backoff });
    }
    return allowed;
  };
}

const FAILED = {
  status: 'refused' as const,
  code: 'failed',
  message: 'CoPhrase could not run this.',
};

/** A non-200 answer as a refusal, keeping the server's code and message when it gave them. */
function refusedFrom(response: TransportResponse): McpToolOutcome {
  const body = (
    typeof response.body === 'object' && response.body !== null ? response.body : {}
  ) as Record<string, unknown>;
  return {
    status: 'refused',
    code: typeof body.code === 'string' ? body.code : FAILED.code,
    message: typeof body.message === 'string' ? body.message : FAILED.message,
  };
}

export async function startMcpBridge(options: McpBridgeOptions): Promise<McpBridge> {
  const registry = fileClientRegistry(join(options.dataDir, 'mcp', 'clients.json'));
  // The hardened endpoint (owner checks, app secret, challenge before any token): local.ts.
  const server = await startLocalMcpServer({
    dataDir: options.dataDir,
    registry,
    ask: consentGate(options.ask, options.now),
    unavailable: () => {
      const current = options.backend();
      if (!current) return MCP_SWITCHING_MESSAGE;
      return current.localConnections?.refused ?? null;
    },
    async call(client, name, input) {
      const current = options.backend();
      const refused = current ? current.localConnections?.refused : MCP_SWITCHING_MESSAGE;
      if (!current || refused !== undefined) {
        return {
          status: 'refused',
          code: 'unavailable',
          message: refused ?? MCP_SWITCHING_MESSAGE,
        };
      }
      let response: TransportResponse;
      try {
        response = await current.request({
          method: 'POST',
          path: MCP_TOOLS_CALL_PATH,
          body: { name, arguments: input, client: { id: client.id, name: client.name } },
        });
      } catch (error) {
        options.onError?.(error);
        return FAILED;
      }
      if (response.status !== 200) return refusedFrom(response);
      const outcome = McpToolOutcome.safeParse(response.body);
      return outcome.success ? outcome.data : FAILED;
    },
    ...(options.onError ? { onError: options.onError } : {}),
  });
  return {
    socketPath: server.path,
    list: () => registry.list(),
    async revoke(id) {
      const removed = await registry.revoke(id);
      server.disconnect([id]);
      return removed;
    },
    close: () => server.close(),
  };
}
