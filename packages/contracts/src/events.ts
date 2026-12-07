// SPDX-License-Identifier: Apache-2.0

import { idSchema } from '@cophrase/ids';
import { z } from 'zod';
import { Seq } from './changes.ts';

/**
 * Fields every event carries. `organizationId` names the workspace the event belongs to, so one
 * stream can serve all of a person's workspaces and the client routes each event to that
 * workspace's stores. Optional: the server stamps it when it sends an event, so one built in
 * memory may leave it out, and a client then routes it to the home workspace.
 */
const eventBase = { organizationId: idSchema('org').optional() };

/**
 * The built-in server-to-client events. SSE on a networked server (`GET /v1/events`), MessagePort
 * messages in the desktop app. Events are hints; clients pull data from the feed.
 */
export const BuiltInServerEvent = z.discriminatedUnion('type', [
  /** New changes exist up to `seq`. Debounced on the server. */
  z.object({ ...eventBase, type: z.literal('changes'), seq: Seq }),
  /** Capabilities changed (the host's limits, deployment, module); refetch `/v1/capabilities`. */
  z.object({ ...eventBase, type: z.literal('capabilities') }),
  /**
   * Access to these scopes was lost; drop their data and resync. Sent by the server when a module
   * takes a scope away from someone; the connected client also synthesizes it.
   */
  z.object({
    ...eventBase,
    type: z.literal('scopes_revoked'),
    scopes: z.array(z.object({ type: z.string(), id: z.string() })),
  }),
  /**
   * Access to these scopes was gained (a module granted them); re-read the session's scopes and
   * resync. Sent to the people who gained them.
   */
  z.object({
    ...eventBase,
    type: z.literal('scopes_granted'),
    scopes: z.array(z.object({ type: z.string(), id: z.string() })),
  }),
  /**
   * One chunk of an AI chat run, delivered only to `userId`'s subscribers. `chunk` is an AI SDK UI
   * message chunk (its `finish` and `error` chunks end the run); `seq` orders chunks per run from 0.
   */
  z.object({
    ...eventBase,
    type: z.literal('ai_chat'),
    userId: idSchema('usr'),
    runId: idSchema('run'),
    seq: z.number().int().nonnegative(),
    chunk: z.looseObject({ type: z.string() }),
  }),
  /**
   * `organizationId` joined the caller's workspaces: open that workspace's stores. The stream now
   * carries its events too.
   */
  z.object({ type: z.literal('workspace_added'), organizationId: idSchema('org') }),
  /**
   * `organizationId` left the caller's workspaces: drop that workspace's stores and data. The
   * stream stops carrying its events but stays open for the others.
   */
  z.object({ type: z.literal('workspace_removed'), organizationId: idSchema('org') }),
  /**
   * The workspace itself changed for everyone in it (its name, its icon, who is in it): re-read
   * the workspace list and whatever else shows the workspace.
   */
  z.object({ ...eventBase, type: z.literal('workspace_changed') }),
]);
export type BuiltInServerEvent = z.infer<typeof BuiltInServerEvent>;

/**
 * The name of an event a module adds: lowercase snake_case segments joined by dots
 * (`reports.progress`). Built-in names have no dot, so the two never collide, and narrowing on a
 * built-in name leaves the extension member out.
 */
export type ExtensionServerEventType = `${string}.${string}`;
export const EXTENSION_EVENT_TYPE_FORMAT = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
export const ExtensionServerEventType = z.custom<ExtensionServerEventType>(
  (value) => typeof value === 'string' && EXTENSION_EVENT_TYPE_FORMAT.test(value),
  { message: 'Expected a dotted event type' },
);

/**
 * An event a module adds, with fields of its own. Transports deliver it to every listener like a
 * built-in event (an HTTP client accepts its SSE name once a listener registers the name);
 * listeners that don't know it ignore it.
 */
export const ExtensionServerEvent = z.looseObject({ ...eventBase, type: ExtensionServerEventType });
export type ExtensionServerEvent = z.infer<typeof ExtensionServerEvent>;

/** Server-to-client events: the built-in ones and those modules add. */
export const ServerEvent = z.union([BuiltInServerEvent, ExtensionServerEvent]);
export type ServerEvent = z.infer<typeof ServerEvent>;
