// SPDX-License-Identifier: AGPL-3.0-only

import { WORKSPACE_HEADER, type ServerEvent, type Transport } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { createApiClient, type ApiClient } from '../api.ts';
import { isConnectionAware, type ConnectionAwareTransport } from '../connection.ts';

export interface WorkspaceApiOptions {
  /**
   * This is the person's home workspace. Events without `organizationId` are delivered to the
   * home only.
   */
  home?: boolean;
  /**
   * `ai_chat` events are routed by user: this user's are delivered, whichever workspace runs
   * them. Absent: `ai_chat` is routed by workspace like other events, so with several workspace
   * clients each run reaches exactly one of them.
   */
  userId?: string;
}

/** An API client that acts in one workspace. */
export interface WorkspaceApiClient extends ApiClient {
  /** The workspace requests name, or null for a client that sends no workspace header. */
  readonly organizationId: Id<'org'> | null;
}

/**
 * Whether a workspace's stores should see `event`.
 *
 * - Events naming a workspace go to that workspace only.
 * - Events without one go to the home workspace.
 * - `ai_chat` with `userId` set is the caller's, whichever workspace runs it: routed by user, not
 *   workspace. Without `userId` it is routed by workspace, so no run is delivered twice.
 * - `workspace_added` and `workspace_removed` concern the set of workspaces, not one workspace's
 *   stores, so no workspace client delivers them.
 */
export function eventForWorkspace(
  event: ServerEvent,
  organizationId: Id<'org'> | null,
  options: WorkspaceApiOptions = {},
): boolean {
  if (event.type === 'workspace_added' || event.type === 'workspace_removed') return false;
  if (event.type === 'ai_chat' && options.userId !== undefined)
    return event.userId === options.userId;
  if (organizationId === null) return true;
  if (event.organizationId === undefined) return options.home === true;
  return event.organizationId === organizationId;
}

/**
 * Adds `workspace=<id>` to a URL-loaded server path (`/v1/...`), keeping its own query and
 * fragment. Anything else (an absolute or protocol-relative URL, `blob:`, `data:`) and a path
 * that already names a workspace are left as they are.
 */
export function withWorkspaceParam(path: string, organizationId: string): string {
  if (!path.startsWith('/') || path.startsWith('//')) return path;
  const hash = path.indexOf('#');
  const base = hash < 0 ? path : path.slice(0, hash);
  const fragment = hash < 0 ? '' : path.slice(hash);
  const queryAt = base.indexOf('?');
  if (queryAt >= 0 && new URLSearchParams(base.slice(queryAt + 1)).has('workspace')) return path;
  const sep = queryAt >= 0 ? (base.endsWith('?') || base.endsWith('&') ? '' : '&') : '?';
  return `${base}${sep}workspace=${encodeURIComponent(organizationId)}${fragment}`;
}

/**
 * A transport that acts in one workspace over a shared one: every request carries the workspace
 * header, blob URLs carry `?workspace=`, and `subscribe` delivers only this workspace's events
 * (`eventForWorkspace`). The shared transport's event stream is reused, so every workspace
 * shares one connection. With `organizationId` null the transport passes everything through.
 */
export function workspaceTransport(
  transport: Transport,
  organizationId: Id<'org'> | null,
  options: WorkspaceApiOptions = {},
): Transport {
  if (organizationId === null && options.userId === undefined) return transport;
  const scoped: Transport = {
    request(request) {
      if (organizationId === null) return transport.request(request);
      return transport.request({
        ...request,
        headers: { ...request.headers, [WORKSPACE_HEADER]: organizationId },
      });
    },
    subscribe(onEvent) {
      return transport.subscribe((event) => {
        if (eventForWorkspace(event, organizationId, options)) onEvent(event);
      });
    },
    blobUrl(path) {
      return transport.blobUrl(
        organizationId === null ? path : withWorkspaceParam(path, organizationId),
      );
    },
  };
  if (!isConnectionAware(transport)) return scoped;
  const aware: ConnectionAwareTransport = {
    ...scoped,
    onConnection: (listener) => transport.onConnection(listener),
  };
  return aware;
}

/**
 * `api`, acting in `organizationId`: the workspace header on every request, `?workspace=` on
 * blob URLs, and only that workspace's events (see `eventForWorkspace`). Collections, module
 * clients and thread windows built on it read and write that workspace alone.
 *
 * `organizationId` null (a server in `single` mode) sends no header and delivers every event:
 * one store.
 */
export function workspaceApi(
  api: ApiClient,
  organizationId: Id<'org'> | null,
  options: WorkspaceApiOptions = {},
): WorkspaceApiClient {
  const client = createApiClient(workspaceTransport(api.transport, organizationId, options));
  return Object.assign(client, { organizationId });
}
