// SPDX-License-Identifier: AGPL-3.0-only

// Compose: where the mail module and the sync engine pick up
// each compose part. Every part lives in its own directory and fills in its file there: drafts
// (`drafts/`), sending and follow-ups (`send/`, `followup/`), identities, signatures, templates
// and contacts (`identities/`, `signatures/`, `templates/`, `contacts/`), the quote and avatars
// (`quote/`, `avatars/`). Sync and ingest hand them mail through src/hooks.ts.
import type { Deployment } from '@cophrase/contracts';
import type { Database } from '@cophrase/db';
import type { Capabilities, CommandDefinition, ModuleApi } from '@cophrase/server';
import { accountCommands } from './account/commands.ts';
import { registerAccountRoutes } from './account/routes.ts';
import { createAvatarsJob } from './avatars/job.ts';
import { publicImageBase, registerAvatarRoutes } from './avatars/routes.ts';
import { contactCommands } from './contacts/commands.ts';
import { registerContactRoutes } from './contacts/routes.ts';
import { draftCommands } from './drafts/commands.ts';
import { createDraftsJob } from './drafts/job.ts';
import { registerDraftRoutes } from './drafts/routes.ts';
import { createFollowUpJob } from './followup/job.ts';
import { identityCommands } from './identities/commands.ts';
import { createIdentitiesJob } from './identities/job.ts';
import type { MailModuleOptions } from './options.ts';
import type { ImageProxy } from './image-proxy/proxy.ts';
import { registerQuoteRoute } from './quote/routes.ts';
import { sendCapabilities } from './send/capabilities.ts';
import { sendCommands } from './send/commands.ts';
import { createSendJob } from './send/job.ts';
import { signatureCommands } from './signatures/commands.ts';
import type { SyncEngine } from './sync/engine.ts';
import type { SelfHealingJob } from './sync/schedule.ts';
import { templateCommands } from './templates/commands.ts';
import type { WritebackNotifier } from './writeback/notify.ts';

/** What compose commands and routes get from the mail module. */
export interface ComposeDeps {
  options: MailModuleOptions;
  /** When the host enables it: allowed remote images in served HTML go through it. */
  imageProxy?: ImageProxy | null;
  now: () => number;
  /**
   * The server's database, once the module's routes are registered (command `prepare` steps,
   * which run outside the transaction, get none of their own). Throws before.
   */
  db: () => Database;
}

/** What compose jobs get from the sync engine. */
export interface ComposeJobDeps {
  engine: SyncEngine;
  /** Writes platform notifications (`send_failed`, `follow_up`). */
  notifier: WritebackNotifier;
  now: () => number;
  /**
   * The mail module's options (outgoing sanitizer, blob service, provider fetches), once the
   * module attached the engine; null before (an engine without a mail module): compose jobs then
   * leave their work alone.
   */
  moduleOptions: () => MailModuleOptions | null;
}

export function composeCommands(deps: ComposeDeps): CommandDefinition[] {
  return [
    ...draftCommands(deps),
    ...sendCommands(deps),
    ...identityCommands(deps),
    ...signatureCommands(deps),
    ...templateCommands(deps),
    ...contactCommands(deps),
    ...accountCommands(deps),
  ];
}

export function registerComposeRoutes(api: ModuleApi, deps: ComposeDeps): void {
  registerDraftRoutes(api, deps);
  registerQuoteRoute(api, deps);
  registerContactRoutes(api, deps);
  registerAvatarRoutes(api, deps);
  registerAccountRoutes(api, deps);
}

export function composeCapabilities(deps: ComposeDeps, deployment: Deployment): Capabilities {
  // The upstream lookup endpoint is offered as a choice only where each user's choice is followed.
  const avatars = deps.options.avatars;
  const upstream = avatars?.userUpstream ? avatars.public?.upstream : undefined;
  return {
    ...sendCapabilities(deps, deployment),
    // The avatar map (src/avatars/); public images load from `<publicImageBase><sha256>`.
    avatars: {
      version: 1,
      publicImageBase: publicImageBase(deps),
      ...(upstream?.mode === 'remote' ? { lookupUpstream: upstream.url } : {}),
    },
  };
}

/** The compose job kinds; the sync engine registers them and self-heals each. */
export function composeJobs(deps: ComposeJobDeps): SelfHealingJob[] {
  return [
    createSendJob(deps),
    createDraftsJob(deps),
    createFollowUpJob(deps),
    createIdentitiesJob(deps),
    createAvatarsJob(deps),
  ];
}
