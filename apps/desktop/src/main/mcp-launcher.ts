// SPDX-License-Identifier: AGPL-3.0-only

// `CoPhrase --mcp`: the app started by an MCP client as its stdio server. No window, no Dock
// icon, no embedded server: it serves MCP on stdin/stdout and forwards each tool call over the
// owner-only local socket to the running app (main/mcp-bridge.ts), which asks the user before a
// new client may connect. When the app isn't running, calls fail with "Open CoPhrase".
//
// Arguments (all optional besides `--mcp`):
//   --token-file <path>   where to keep the token the app issues this client on approval
//   --client-name <name>  the name to show the user when the client doesn't send one
//
// The token file defaults to `~/.config/cophrase/mcp/<slug>.token`, the slug from
// `--client-name` or else the name the client sends in its `initialize`: outside the app's data
// folder (the app keeps only digests), and one per client, never a file every client shares.
import { fileTokenStore } from '@cophrase/mcp-server';
import { runStdioLauncher } from '@cophrase/mcp-server/stdio';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

export const MCP_FLAG = '--mcp';

export interface McpLaunchArgs {
  /** `--token-file`, else null (use the default). */
  tokenFile: string | null;
  /** `--client-name`, else null. */
  clientName: string | null;
}

/** Whether this process was started as the stdio MCP server. */
export function isMcpLaunch(argv: readonly string[]): boolean {
  return argv.includes(MCP_FLAG);
}

/** Reads `--name value` or `--name=value`; the last one wins. */
function option(argv: readonly string[], name: string): string | null {
  let value: string | null = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === name) {
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith('--')) {
        value = next;
        index += 1;
      }
    } else if (arg.startsWith(`${name}=`)) {
      value = arg.slice(name.length + 1);
    }
  }
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function parseMcpArgs(argv: readonly string[]): McpLaunchArgs {
  return {
    tokenFile: option(argv, '--token-file'),
    clientName: option(argv, '--client-name')?.slice(0, 200) ?? null,
  };
}

/**
 * A file-name-safe slug of a client's name. A name with nothing usable left (or none) gets a
 * digest of what it was, so two different clients never land on one shared file.
 */
export function clientSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/, '');
  return slug || `client-${createHash('sha256').update(name).digest('hex').slice(0, 16)}`;
}

/** The token file of a client when `--token-file` isn't given. */
export function defaultTokenFile(home: string, clientName: string): string {
  return join(home, '.config', 'cophrase', 'mcp', `${clientSlug(clientName)}.token`);
}

export interface McpLauncherOptions {
  argv: readonly string[];
  /** The app's data folder (the same one the running app uses). */
  userData: string;
  home: string;
  /** Called once when the MCP client closes stdin (or the launcher fails); quit then. */
  exit: (code: number) => void;
  stdin?: NodeJS.ReadableStream;
}

/** Serves MCP on stdio until the client closes stdin. */
export function runMcpLauncher(options: McpLauncherOptions): void {
  // stdout carries JSON-RPC only: anything logged goes to stderr.
  console.log = console.error;
  console.info = console.error;
  console.debug = console.error;
  const args = parseMcpArgs(options.argv);
  const handle = runStdioLauncher({
    dataDir: options.userData,
    // One token file per client: `--token-file`, else named after `--client-name` or the name
    // the client gives in `initialize`.
    tokens: args.tokenFile
      ? fileTokenStore(args.tokenFile)
      : (name) => fileTokenStore(defaultTokenFile(options.home, args.clientName ?? name)),
    ...(args.clientName ? { fallbackClientName: args.clientName } : {}),
  });
  let exited = false;
  const done = () => {
    if (exited) return;
    exited = true;
    void handle.close().finally(() => options.exit(0));
  };
  const stdin = options.stdin ?? process.stdin;
  stdin.once('end', done);
  stdin.once('close', done);
}
