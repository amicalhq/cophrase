// SPDX-License-Identifier: AGPL-3.0-only

// The built-in server's modules (utility/start.ts): the platform module, the example modules
// (notes, tags), mail with calendar and AI on its sync engine, any extra modules an app that
// embeds the shell supplies (`UtilityOptions.modules`; none by default) and the desktop module,
// in the order the server is given them.
import { createAiModule, type AiAdapters } from '@cophrase/ai';
import {
  createCalendarInvitesModule,
  createCalendarModule,
  descriptionSanitizerFrom,
} from '@cophrase/calendar';
import type { ServerConfig } from '@cophrase/config';
import {
  FilesystemBlobCache,
  createMailModule,
  createMailSync,
  linkingFromConfig,
  noCredentials,
  publicAvatarsFromConfig,
  type AwaitsPassword,
  type PublicAvatarService,
  type SecretCipher as MailSecretCipher,
  sanitizerFrom,
} from '@cophrase/mail';
import {
  createCalendarSanitizer,
  createOutgoingSanitizer,
  createSanitizer,
} from '@cophrase/sanitize';
import {
  createPlatformModule,
  type BlobService,
  type FilesystemBlobStore,
  type ServerModule,
} from '@cophrase/server';
import notesExampleModule from '@cophrase/server/modules/notes-demo';
import tagsExampleModule from '@cophrase/server/modules/tags-demo';
import { dirname, join } from 'node:path';
import { desktopModule } from './desktop-module.ts';
import type { UtilityOptions } from './options.ts';

/** The example modules: notes, and tags on notes. */
const EXAMPLE_MODULES = [notesExampleModule, tagsExampleModule];

/**
 * The mail module with the sync engine (its provider hooks) and the HTML sanitizer, the calendar
 * module on the same engine, and the ai module fed by mail's domain events. Blob URLs are
 * `cophrase://mail/blobs/...`, which the main process proxies to the blob routes.
 */
function mailModules(
  dataDir: string,
  config: ServerConfig,
  cipher: MailSecretCipher,
  blobs: BlobService,
  aiAdapters: AiAdapters,
  publicAvatars: ServerModule,
  publicAvatarService: PublicAvatarService,
  awaitsPassword: AwaitsPassword | undefined,
) {
  const blobCache = new FilesystemBlobCache({ dir: join(dirname(dataDir), 'blobs') });
  // Credentials are sealed with safeStorage through the main process (no host policy: a local
  // mail bridge on 127.0.0.1 is legitimate on the desktop).
  const linking = linkingFromConfig(config, { cipher });
  const sync = createMailSync({ credentials: linking?.broker ?? noCredentials, blobCache });
  // Calendar sync and reads on mail's engine; linking's services hook reaches it. A failed hook
  // leaves the calendar side to the scheduler's self-heal (the mail change still applies).
  const calendar = createCalendarModule({
    sync,
    onServicesError: (error) =>
      console.warn(
        JSON.stringify({ level: 'warn', msg: 'calendar services hook failed' }),
        error instanceof Error ? error.name : 'error',
      ),
    // Descriptions render inline: the strict `calendar` profile, else text only.
    sanitizeDescription: descriptionSanitizerFrom(createCalendarSanitizer()),
  });
  // Invitations in mail: read, verified and linked; answered or added only on the user's click.
  const invites = createCalendarInvitesModule({
    sync,
    onIngestError: (error) =>
      console.warn(
        JSON.stringify({ level: 'warn', msg: 'calendar invite ingest hook failed' }),
        error instanceof Error ? error.name : 'error',
      ),
  });
  // AI (bring your own provider; no model is called until the user adds one). Its sink receives
  // new mail's domain events for this server.
  // Provider keys are sealed with the same safeStorage cipher as mail credentials.
  const ai = createAiModule({
    adapters: aiAdapters,
    cipher,
    deployment: 'embedded',
    // Today's calendar and availability for skills.
    calendar: calendar.reader,
    // Bodies that conditions on new mail need and prefetch has not reached.
    fetchBody: sync.fetchBody,
  });
  const mail = createMailModule({
    sync,
    blobs,
    domainEvents: ai.domainEvents,
    ...(linking
      ? {
          linking: {
            ...linking,
            onServicesChanged: calendar.servicesHook,
            caldav: calendar.caldav,
            ...(awaitsPassword ? { awaitsPassword } : {}),
          },
        }
      : {}),
    blobCache,
    sanitize: sanitizerFrom(createSanitizer({ policyVersion: '2' })),
    sanitizePolicyVersion: 2,
    outgoing: createOutgoingSanitizer(),
    blobUrl: (path) => `cophrase://${path.replace(/^\/v1\//, '')}`,
    avatars: { public: publicAvatarService, userUpstream: true },
  });
  return [mail, publicAvatars, calendar.module, invites.module, ai.module];
}

export interface UtilityModulesInput {
  /** The PGlite data directory. */
  dataDir: string;
  config: ServerConfig;
  /** Seals mail credentials and AI provider keys. */
  cipher: MailSecretCipher;
  /** The owned-blob store beside the database. */
  blobStore: FilesystemBlobStore;
  blobs: BlobService;
  aiAdapters: AiAdapters;
  /** Whether secrets can be sealed on this computer (the desktop module reports it). */
  secretsAvailable: boolean;
  options?: Pick<UtilityOptions, 'modules' | 'awaitsPassword'>;
}

export interface UtilityModules {
  /** Every module of the built-in server, in the order it is given them. */
  modules: ServerModule[];
  /** The app's own modules (the example modules, mail, calendar, AI): what diagnostics list. */
  product: ServerModule[];
}

/** The built-in server's modules (see the file comment). Building them starts nothing. */
export function utilityModules(input: UtilityModulesInput): UtilityModules {
  const { dataDir, config, blobStore, blobs, options = {} } = input;
  // Public avatars (logos, Gravatar) in the same store's `public_avatars/`: the relative image
  // route, which the renderer loads through `cophrase://public/avatars/i/<sha256>`, so rendering
  // never goes to the network.
  const publicAvatars = publicAvatarsFromConfig(config, {
    blobStore,
    onError: (error) =>
      console.warn(
        JSON.stringify({ level: 'warn', msg: 'public avatar resolution failed' }),
        error instanceof Error ? error.name : 'error',
      ),
  });
  const appModules = [
    ...EXAMPLE_MODULES,
    ...mailModules(
      dataDir,
      config,
      input.cipher,
      blobs,
      input.aiAdapters,
      publicAvatars.module,
      publicAvatars.service,
      options.awaitsPassword,
    ),
  ];
  const modules = [
    createPlatformModule({ blobs }),
    ...appModules,
    // Extra modules from `UtilityOptions.modules` (their files live in the owned-blob store
    // beside the database).
    ...(options.modules?.({ blobStore, blobs, config, dataDir }) ?? []),
    desktopModule({ secretsAvailable: input.secretsAvailable }),
  ];
  return { modules, product: appModules };
}
