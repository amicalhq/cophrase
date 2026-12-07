// SPDX-License-Identifier: AGPL-3.0-only

/** IPC channel names between preload and main. */
export const IPC_CONNECT = 'cophrase:connect';
export const IPC_PORTS = 'cophrase:ports';
/** Renderer → main (invoke): link a Gmail or Outlook mailbox with the desktop OAuth flow. */
export const IPC_LINK_OAUTH = 'cophrase:link-oauth';

/**
 * Renderer → main (invoke): a named call the options added (`DesktopOptions.calls`), with its
 * payload. Unknown names are refused.
 */
export const IPC_CALL = 'cophrase:call';
/** Main → renderer: a named event sent through `DesktopHost.notify`, with its payload. */
export const IPC_EVENT = 'cophrase:event';

/** Main → renderer: a notification was clicked; open this thread. */
export const IPC_OPEN_THREAD = 'cophrase:open-thread';
/** `window.postMessage` type the preload uses to pass `IPC_OPEN_THREAD` to the page. */
export const OPEN_THREAD_MESSAGE_TYPE = 'cophrase:open-thread';

/** Main → renderer: a reminder was clicked; open this instance (`{ instanceKey, date }`). */
export const IPC_OPEN_EVENT = 'cophrase:open-event';
/** `window.postMessage` type the preload uses to pass `IPC_OPEN_EVENT` to the page. */
export const OPEN_EVENT_MESSAGE_TYPE = 'cophrase:open-event';

/** Main → renderer: a brief notification was clicked; open this brief (`{ briefId }`). */
export const IPC_OPEN_BRIEF = 'cophrase:open-brief';
/** `window.postMessage` type the preload uses to pass `IPC_OPEN_BRIEF` to the page. */
export const OPEN_BRIEF_MESSAGE_TYPE = 'cophrase:open-brief';

/** Main → renderer: the app menu's Settings… (⌘,) was chosen; open settings. */
export const IPC_OPEN_SETTINGS = 'cophrase:open-settings';
/** `window.postMessage` type the preload uses to pass `IPC_OPEN_SETTINGS` to the page. */
export const OPEN_SETTINGS_MESSAGE_TYPE = 'cophrase:open-settings';

/** Main → renderer: an AI notification was clicked; open the dock on this tab. */
export const IPC_OPEN_AI_DOCK = 'cophrase:open-ai-dock';
/** `window.postMessage` type the preload uses to pass `IPC_OPEN_AI_DOCK` to the page (`{ tab }`). */
export const OPEN_AI_DOCK_MESSAGE_TYPE = 'cophrase:open-ai-dock';

/**
 * The workspace a notification click came from (the second argument of the open-thread, event,
 * brief and AI dock messages; a backend may serve several workspaces), or null.
 */
export function parseWorkspaceId(value: unknown): string | null {
  return typeof value === 'string' && /^org_[0-9a-z]{26}$/.test(value) ? value : null;
}

/** A brief id by format (`brf_` + 26 id characters). */
export const BRIEF_ID = /^brf_[0-9a-z]{26}$/;

/**
 * An instance key by format: `cev_` + 26 id characters, optionally `:` and the occurrence's
 * original start (a date or a UTC instant). The id is the series' for an occurrence, so a
 * moved or edited occurrence's key does not start with its own row's id.
 */
const INSTANCE_KEY =
  /^cev_[0-9a-z]{26}(:(\d{4}-\d{2}-\d{2}|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z))?$/;

/** The open-event payload when it is well formed (instance key by format, a plain date), else null. */
export function parseOpenEventTarget(value: unknown): { instanceKey: string; date: string } | null {
  const { instanceKey, date } = (value ?? {}) as { instanceKey?: unknown; date?: unknown };
  if (typeof instanceKey !== 'string' || !INSTANCE_KEY.test(instanceKey)) return null;
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  return { instanceKey, date };
}

/** `window.postMessage` type the preload uses to hand the ports to the page. */
export const PORTS_MESSAGE_TYPE = 'cophrase:ports';

/** The privileged scheme: renderer files on `APP_HOST`, server blobs on every other host. */
export const SCHEME = 'cophrase';
export const APP_HOST = 'app';
export const APP_ORIGIN = `${SCHEME}://${APP_HOST}`;

/**
 * `cophrase://demo/blobs/x` → `/v1/demo/blobs/x`: the inverse of `MessagePortTransport.blobUrl`.
 * Standard schemes lowercase the host, so the first path segment of a blob route must be
 * lowercase.
 */
export function blobServerPath(url: URL): string {
  // A bare host parses with pathname '/'; map `cophrase://x` to `/v1/x`, not `/v1/x/`.
  const pathname = url.pathname === '/' ? '' : url.pathname;
  return `/v1/${url.host}${pathname}${url.search}`;
}

/** Renderer → main (invoke): the approved local MCP clients and how to launch the MCP server. */
export const IPC_MCP_LIST = 'cophrase:mcp-list';
/** Renderer → main (invoke): revoke an approved local MCP client (its connection ends at once). */
export const IPC_MCP_REVOKE = 'cophrase:mcp-revoke';
/**
 * Renderer argument that turns first-run setup off: automated runs start on an empty install
 * and drive the app directly. `COPHRASE_E2E_ONBOARDING=1` keeps setup on for its own tests.
 */
export const NO_ONBOARDING_ARG = '--cophrase-no-onboarding';
