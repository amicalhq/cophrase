// SPDX-License-Identifier: AGPL-3.0-only

// The platform module: core entities and commands that every deployment has and that other
// modules build on. Tables live in the core migrations (`@cophrase/db`), so it has none of its
// own. It is always loaded (see `orderServerModules`): hosts with a blob store pass
// `createPlatformModule({ blobs })`, which adds uploads, the owned-blob route and blob
// collection; without one, the default `platformModule` has neither.
import { defineModule, type ModuleApi, type ServerModule } from '../../module.ts';
import {
  REWRAP_ORGANIZATION_KEYS_JOB,
  rewrapOrganizationKeysJob,
  type OrganizationKeys,
} from '../../organization-keys.ts';
import {
  COLLECT_BLOBS_JOB,
  SWEEP_BLOB_FILES_JOB,
  collectBlobsJob,
  sweepBlobFilesJob,
} from './blob-collection.ts';
import type { Id } from '@cophrase/ids';
import type { DataLifecycle } from '../../lifecycle.ts';
import { organizationBlobPrefix, type BlobService } from './blobs.ts';
import {
  PRUNE_NOTIFICATIONS_JOB,
  claimNotifications,
  dismissNotifications,
  notificationEntity,
  pruneNotificationsJob,
} from './notifications.ts';
import { NOTIFICATION_HOOKS_JOB, notificationHooksJob } from '../../notification-hooks.ts';
import { platformArchiveLifecycle } from './lifecycle/index.ts';
import { platformLifecycle } from './lifecycle.ts';
import { organizationSettingEntity } from './organization-settings.ts';
import { createUpdateUserSetting, userSettingEntity } from './settings.ts';
import { registerUploadRoutes } from './uploads.ts';

export const PLATFORM_MODULE_ID = 'platform';

export interface PlatformModuleOptions {
  /** Owned blobs: enables uploads, `GET /v1/blobs/:id` and blob collection. */
  blobs?: BlobService;
  /**
   * Envelope encryption's data keys (`createOrganizationKeys` over a key provider): attached to
   * the server's database at startup, with the master key rotation job. Default none.
   */
  organizationKeys?: OrganizationKeys;
}

export function createPlatformModule(options: PlatformModuleOptions = {}): ServerModule {
  const { blobs, organizationKeys } = options;
  let api: ModuleApi | undefined;
  // A home key written from another workspace's request: the home's clients hear of it.
  const updateUserSetting = createUpdateUserSetting(
    () => (organizationId, seq) => api?.publish(organizationId, { type: 'changes', seq }),
  );
  return defineModule({
    id: PLATFORM_MODULE_ID,
    commands: [updateUserSetting, claimNotifications, dismissNotifications],
    entities: [userSettingEntity, organizationSettingEntity, notificationEntity],
    // Removal (purge) and export share the hook.
    dataLifecycle: {
      ...platformLifecycle,
      ...platformArchiveLifecycle,
      ...(blobs || organizationKeys
        ? { purgeWorkspace: workspaceFilesPurge({ blobs, organizationKeys }) }
        : {}),
    },
    jobs: {
      [PRUNE_NOTIFICATIONS_JOB]: pruneNotificationsJob(),
      [NOTIFICATION_HOOKS_JOB]: notificationHooksJob(),
      ...(blobs
        ? {
            [COLLECT_BLOBS_JOB]: collectBlobsJob(blobs),
            [SWEEP_BLOB_FILES_JOB]: sweepBlobFilesJob(blobs),
          }
        : {}),
      ...(organizationKeys
        ? { [REWRAP_ORGANIZATION_KEYS_JOB]: rewrapOrganizationKeysJob(organizationKeys) }
        : {}),
    },
    routes: (attached) => {
      api = attached;
      organizationKeys?.attach(attached.db);
      organizationKeys?.announceThrough(attached.control);
      if (blobs) registerUploadRoutes(attached, blobs);
    },
  });
}

/**
 * A deleted workspace's files and key: every object under its blob, staging and upload
 * prefixes (rows are gone by now, so nothing refers to them), and its data key dropped from
 * this process's cache too, so nothing sealed under it opens again.
 */
function workspaceFilesPurge(input: {
  blobs: BlobService | undefined;
  organizationKeys: OrganizationKeys | undefined;
}): NonNullable<DataLifecycle['purgeWorkspace']> {
  return async ({ db, organizationId, signal }) => {
    if (input.organizationKeys) await input.organizationKeys.destroy(organizationId, db);
    if (!input.blobs) return;
    for (const prefix of workspaceFilePrefixes(organizationId)) {
      signal.throwIfAborted();
      await input.blobs.store.deletePrefix(prefix);
    }
  };
}

/** Where a workspace's files live in the blob store. */
export function workspaceFilePrefixes(organizationId: Id<'org'>): string[] {
  return [
    organizationBlobPrefix(organizationId),
    `staging/${organizationId}`,
    `uploads/${organizationId}`,
  ];
}

export const platformModule = createPlatformModule();

export {
  NOTIFICATION_MAX_PER_USER,
  NOTIFICATION_RETENTION_DAYS,
  PRUNE_NOTIFICATIONS_JOB,
  createNotification,
  createNotificationIn,
  pruneNotifications,
  toNotification,
  type CreateNotificationInput,
  type CreatedNotification,
  type PruneNotificationsOptions,
  type PruneNotificationsResult,
} from './notifications.ts';
export {
  createUpdateUserSetting,
  homeOf,
  homeSettings,
  homeSettingsReader,
  toUserSetting,
  type SettingsNotify,
} from './settings.ts';
export { loadOrganizationSetting, toOrganizationSetting } from './organization-settings.ts';
export {
  ACCOUNT_REMOVAL_JOB_KIND,
  PURGE_BATCH,
  REMOVED_USER_ACTOR,
  deleteBatch,
} from './lifecycle.ts';
export * from './blob-collection.ts';
export * from './blob-store.ts';
export * from './s3-blob-store.ts';
export * from './blobs.ts';
export * from './sniff.ts';
export { partCount, heldUploadBytes, registerUploadRoutes, uploadStorageKey } from './uploads.ts';
