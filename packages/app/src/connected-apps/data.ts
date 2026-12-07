// SPDX-License-Identifier: AGPL-3.0-only

// Connected apps (MCP clients) as Settings sees them: what the server offers MCP clients, and in
// the desktop app the local clients the user approved, kept by the app itself
// (`cophraseDesktop.mcp`).
import { CAPABILITY_KEYS, type McpCapability } from '@cophrase/contracts';
import { useQuery } from '@tanstack/react-query';
import { queryClient, useCapabilities } from '../data.ts';

/** A local MCP client the user approved in the desktop app. */
export interface LocalMcpClient {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

interface DesktopMcp {
  list(): Promise<{ clients: LocalMcpClient[]; launcher: { command: string; args: string[] } }>;
  revoke(id: string): Promise<boolean>;
}

/** The desktop app's MCP bridge, when this page runs in it. */
export function desktopMcp(): DesktopMcp | null {
  const desktop = (window as { cophraseDesktop?: { mcp?: DesktopMcp } }).cophraseDesktop;
  return desktop?.mcp ?? null;
}

/** What the server offers MCP clients (`mcp`), or null when it doesn't. */
export function useMcpCapability(): {
  url: string | null;
  oauth: boolean;
  stdio: boolean;
} | null {
  const capability = useCapabilities().data?.capabilities[CAPABILITY_KEYS.mcp] as
    McpCapability | undefined;
  if (!capability || capability.enabled === false) return null;
  return { url: capability.url, oauth: capability.oauth, stdio: capability.stdio };
}

export function useLocalMcpClients(enabled: boolean) {
  return useQuery({
    queryKey: ['local-mcp-clients'],
    enabled,
    queryFn: () => desktopMcp()!.list(),
  });
}

export async function revokeLocalMcpClient(id: string): Promise<void> {
  await desktopMcp()?.revoke(id);
  await queryClient.invalidateQueries({ queryKey: ['local-mcp-clients'] });
}
