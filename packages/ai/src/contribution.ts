// SPDX-License-Identifier: AGPL-3.0-only

// How each area of the `ai` module adds to it without editing `module.ts`: every folder's
// `index.ts` exports one `AiPart`, a function from the module's shared dependencies to the
// commands, entities, jobs and routes that folder provides. `module.ts` merges them in a fixed
// order. Pipeline order (filter labels, then one classify call, then automations) is decided
// inside the module, not by the order of parts.
import type { Deployment } from '@cophrase/contracts';
import type { Database } from '@cophrase/db';
import type { FetchBodyFn, SecretCipher } from '@cophrase/mail';
import type {
  CommandDefinition,
  EntityDefinition,
  JobDefinition,
  ModuleApi,
  ModuleLabelPreset,
  ModuleTool,
} from '@cophrase/server';
import type { AiAdapters } from './adapters.ts';
import type { ProviderSource } from './provider-sources.ts';
import type { SkillCalendar } from './skills/services.ts';

export interface AiModuleOptions {
  /** Model and classify adapters; tests pass a `FakeAiProvider`. Without them no model is called. */
  adapters?: AiAdapters;
  /** Clock for runs, schedules, ceilings and expiry (tests pass a fake). */
  now?: () => number;
  /**
   * Outside the desktop app (`deployment: 'remote'`): allow provider base URLs that resolve to
   * private, loopback or link-local addresses (a self-hosted model server on the same network).
   * The desktop app always allows localhost.
   */
  allowPrivateBaseUrls?: boolean;
  /**
   * Outside the desktop app (`deployment: 'remote'`): allow webhook endpoints that resolve to
   * private, loopback or link-local addresses (default off). Separate from `allowPrivateBaseUrls`;
   * webhooks still need `https:` there either way. The desktop app allows the user's own machine
   * and network. Only where every user of the server is trusted: otherwise any user's webhooks can
   * reach the server's own network.
   */
  allowPrivateWebhookTargets?: boolean;
  /**
   * Encrypts provider keys into `public.secrets` (the same cipher the mail module's broker uses).
   * Without one, a provider with a key cannot be saved.
   */
  cipher?: SecretCipher;
  /**
   * The deployment, for work outside a request (jobs). Requests carry their own. Default
   * `remote`, the stricter base URL policy.
   */
  deployment?: Deployment;
  /** Resolves provider hostnames for the base URL check (tests inject one). */
  resolveHost?: (hostname: string) => Promise<{ address: string; family: number }[]>;
  /**
   * Calendar reads for skills (`calendarToday`, `availability`): the calendar module's `reader`.
   * Absent when the calendar module is not composed; calendar context then adds nothing.
   */
  calendar?: SkillCalendar;
  /**
   * Reads a body that is not cached from the provider (the mail sync's `fetchBody`), when a
   * condition on new mail needs it. Absent, such a condition waits for the body to be stored.
   */
  fetchBody?: FetchBodyFn;
  /**
   * Providers modules add beside people's and workspaces' own (provider-sources.ts), in the
   * order calls prefer them. Absent: only people's and workspaces' own providers.
   */
  providerSources?: readonly ProviderSource[];
}

/** Shared by every part. */
export interface AiDeps {
  options: AiModuleOptions;
  now: () => number;
  adapters: AiAdapters | null;
  /** The server's database; available once routes are registered (throws before). */
  database: () => Database;
  /**
   * The module's server API (runCommand, deriveCommandId, publish); available once routes are
   * registered (throws before). Jobs get the same through their `JobContext`.
   */
  api: () => ModuleApi;
}

export interface AiContribution {
  commands?: readonly CommandDefinition[];
  entities?: readonly EntityDefinition[];
  /** Job kinds, each prefixed `ai.`. */
  jobs?: Record<string, JobDefinition>;
  /** Label presets for the label editor (the module's `labelPresets` registry). */
  labelPresets?: readonly ModuleLabelPreset[];
  /** Registers routes (under `/v1/ai/`) on the module's Fastify instance. */
  routes?: (api: ModuleApi) => void | Promise<void>;
  /** Tools the module declares (`defineModule({ tools })`; keys unique across modules). */
  tools?: readonly ModuleTool[];
}

export type AiPart = (deps: AiDeps) => AiContribution;

/** A part that adds nothing. */
export const emptyPart: AiPart = () => ({});
