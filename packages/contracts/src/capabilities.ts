// SPDX-License-Identifier: Apache-2.0

import { z } from 'zod';
import { AiConsentState } from './ai.ts';
import { FeatureFlagsPayload } from './flags.ts';

export const API_VERSION = 1;

export const Deployment = z.enum(['embedded', 'remote']);
export type Deployment = z.infer<typeof Deployment>;

/**
 * Why a capability is disabled: an open string of lowercase snake_case (`^[a-z][a-z0-9_]*$`).
 * Besides the reasons named here, a server module may report its own. A well-formed reason a
 * client does not know parses, and the client shows a generic line for it (or an extension's text
 * for it); a malformed one fails the parse.
 */
export const CapabilityReason = z.string().regex(/^[a-z][a-z0-9_]*$/);
export type CapabilityReason = z.infer<typeof CapabilityReason>;

export const Capability = z
  .object({
    version: z.number().int().positive(),
    /** Missing means enabled. */
    enabled: z.boolean().optional(),
    /**
     * Why a capability is disabled, so the UI can say why (`CapabilityReason`). `no_provider`:
     * no AI provider the caller may use here.
     */
    reason: CapabilityReason.optional(),
  })
  .catchall(z.unknown());
export type Capability = z.infer<typeof Capability>;

/**
 * `scheduledSend`: sends queued for a later time. `whileAppClosed` is false in the desktop app
 * (sends go out only while the app runs) and true on a server that keeps running without it.
 */
export const ScheduledSendCapability = Capability.and(
  z.object({ version: z.literal(1), whileAppClosed: z.boolean() }),
);
export type ScheduledSendCapability = z.infer<typeof ScheduledSendCapability>;

/**
 * `calendar`: the calendar module is loaded. Per account, `MailboxCapabilities.calendar` says
 * what each linked account allows.
 */
export const CalendarCapability = Capability.and(z.object({ version: z.literal(1) }));
export type CalendarCapability = z.infer<typeof CalendarCapability>;

/**
 * `ai`: the AI module is loaded. `runsWhileClosed` is false in the desktop app (schedules
 * catch up once when the app starts); `localModels`: a provider on this machine (Ollama) is
 * reachable from the server; `semanticSearch`: the server can embed mail and search by meaning
 * (each user still opts in); `webhookSubscriptions`: endpoints can subscribe to pipeline events
 * (`webhook_subscription`). `consent`: whether the caller agreed to send content to the AI
 * provider here, and who receives it (`AiConsentState`); missing when no model can be called
 * here at all, so there is nothing to agree to.
 */
export const AiCapability = Capability.and(
  z.object({
    version: z.literal(1),
    runsWhileClosed: z.boolean(),
    localModels: z.boolean(),
    semanticSearch: z.boolean(),
    webhookSubscriptions: z.boolean(),
    consent: AiConsentState.optional(),
  }),
);
export type AiCapability = z.infer<typeof AiCapability>;

/**
 * `aiMailWork`: whether AI work on this workspace's mail (labelling, automations, summaries,
 * reply drafts) can run for the caller. It runs in the mail's own workspace, on a provider source
 * available there or a provider the caller may use there; with neither it is `enabled: false`
 * with reason `no_provider`. An ask across all the caller's mail is `aiAcrossWorkspaces`.
 */
export const AiMailWorkCapability = Capability.and(z.object({ version: z.literal(1) }));
export type AiMailWorkCapability = z.infer<typeof AiMailWorkCapability>;

/**
 * `aiAcrossWorkspaces`: whether the caller can ask AI over every workspace they can reach. Reported
 * only when the caller can reach more than one workspace (the local identity has one, so it is
 * absent there): `enabled: false` with reason `no_provider` when no provider could answer such an
 * ask now (a provider source that one of their workspaces may use and that admits the call, or
 * their own key in their home workspace). The chat still answers `no_provider` when that changed
 * since.
 */
export const AiAcrossWorkspacesCapability = Capability.and(z.object({ version: z.literal(1) }));
export type AiAcrossWorkspacesCapability = z.infer<typeof AiAcrossWorkspacesCapability>;

/**
 * `imageProxy`: allowed remote images load through `GET /v1/image-proxy` instead of directly
 * (a server on a network). Missing: the client loads allowed images itself (the desktop app).
 */
export const ImageProxyCapability = Capability.and(z.object({ version: z.literal(1) }));
export type ImageProxyCapability = z.infer<typeof ImageProxyCapability>;

/**
 * `mcp`: the server's MCP endpoint. `url` is where MCP clients connect (the server's public
 * URL with `/mcp`, or an address of its own); `oauth`: interactive clients sign in with OAuth (grants are listed and
 * revocable); `apiKeys`: tokens with the `mcp` scope work as bearer tokens; `stdio`: the desktop
 * app serves MCP clients over stdio.
 */
export const McpCapability = Capability.and(
  z.object({
    version: z.literal(1),
    url: z.string().nullable(),
    oauth: z.boolean(),
    apiKeys: z.boolean(),
    stdio: z.boolean(),
  }),
);
export type McpCapability = z.infer<typeof McpCapability>;

/**
 * `push`: true when the host delivers provider push notifications. `mail` and `calendar` say
 * which providers it subscribes for; `active` counts the caller's accounts with a live
 * subscription. A notification only makes the account sync sooner: polling still runs, so a
 * client never needs this to stay correct. Missing: polling only.
 */
export const PushCapability = Capability.and(
  z.object({
    version: z.literal(1),
    mail: z.object({ gmail: z.boolean(), microsoft: z.boolean() }),
    calendar: z.object({ google: z.boolean(), microsoft: z.boolean() }),
    active: z.object({
      mail: z.number().int().nonnegative(),
      calendar: z.number().int().nonnegative(),
    }),
  }),
);
export type PushCapability = z.infer<typeof PushCapability>;

/**
 * `workspaces`: true when the host serves more than one workspace: a home workspace per person,
 * every workspace they belong to listed and shown at once, and the `X-CoPhrase-Workspace` header
 * naming the one a request acts in (`workspaces.ts`). Missing: one workspace per server.
 */
export const WorkspacesCapability = Capability.and(z.object({ version: z.literal(1) }));
export type WorkspacesCapability = z.infer<typeof WorkspacesCapability>;

/**
 * `mailLinking`: how Gmail and Outlook accounts are linked here. `builtIn`: whether the server
 * holds its own OAuth client for the caller's kind of sign-in (the desktop app or a client
 * running in a browser); without one, a sign-in needs a client of the caller's
 * own. `ownClients`: the caller may save their own OAuth clients and link with them
 * (`mail.oauth_client.create`, `GET /v1/mail/oauth/clients`): embedded servers only. Missing:
 * linking is not configured.
 */
export const MailLinkingCapability = Capability.and(
  z.object({
    version: z.literal(1),
    builtIn: z.object({ gmail: z.boolean(), microsoft: z.boolean() }),
    ownClients: z.boolean(),
  }),
);
export type MailLinkingCapability = z.infer<typeof MailLinkingCapability>;

/**
 * `templateSharing`: templates may be saved with `visibility: organization`, shared with everyone
 * in the organization (every member reads them; only the author changes them). Missing: such a
 * template is refused.
 */
export const TemplateSharingCapability = Capability.and(z.object({ version: z.literal(1) }));
export type TemplateSharingCapability = z.infer<typeof TemplateSharingCapability>;

/** Capability keys defined by public contracts. */
export const CAPABILITY_KEYS = {
  scheduledSend: 'scheduledSend',
  calendar: 'calendar',
  ai: 'ai',
  aiMailWork: 'aiMailWork',
  aiAcrossWorkspaces: 'aiAcrossWorkspaces',
  imageProxy: 'imageProxy',
  mcp: 'mcp',
  push: 'push',
  workspaces: 'workspaces',
  mailLinking: 'mailLinking',
  templateSharing: 'templateSharing',
} as const;

/** `GET /v1/capabilities`. Clients ignore unknown capabilities and hide missing ones. */
export const CapabilitiesResponse = z.object({
  apiVersion: z.number().int(),
  /** Oldest client API version this server still serves. */
  minClientVersion: z.number().int(),
  deployment: Deployment,
  capabilities: z.record(z.string(), Capability),
  /** Feature flags for this workspace (`flags.ts`). */
  features: FeatureFlagsPayload,
});
export type CapabilitiesResponse = z.infer<typeof CapabilitiesResponse>;
