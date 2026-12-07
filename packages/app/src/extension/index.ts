// SPDX-License-Identifier: AGPL-3.0-only

// `@cophrase/app/extension`: what code outside the app needs to write an extension. The types
// and `defineExtension`, links to extension pages, and the parts of the app an extension's
// components use. Each name is listed on purpose; internal files are not part of the API.
export type {
  AppExtension,
  AppRegions,
  AvatarLookupTexts,
  ComposerAdditions,
  ComposerDraft,
  ComposerExtension,
  ExtensionRoute,
  ExtensionTexts,
  ListExtension,
  MailboxesExtension,
  MailboxTexts,
  MailExtension,
  NotificationText,
  ReaderAdditions,
  ReaderExtension,
  ReaderThread,
  RowsExtension,
  SettingsEntry,
  SettingsGroupId,
  SidebarExtension,
  SidebarItems,
  SidebarStatus,
  WorkspaceMark,
} from './types.ts';
export type { NavItem, NavSection } from '@cophrase/ui';
export { defineExtension, ExtensionError } from './define.ts';
export { ExtensionLink, useExtensionNavigate, useExtensionParams } from './links.tsx';

// Parts of the app an extension's components use, grouped by area.

// Server, session and errors.
export { queryClient, useCapabilities, useServer, useSession } from '../data.ts';
// Marks queries stale in the page's cache and every workspace settings page's cache.
export { invalidateEverywhere } from '../data.ts';
export { API_URL, registerServerEventName, serverConnection } from '../api.ts';
export {
  aiErrorMessage,
  capabilityReasonText,
  refusalMessage,
  userMessage,
  UserFacingError,
} from '../errors.ts';
// A refused command as an error (`CommandError`), and the code and reason of any refusal.
export { CommandError, refusalInfo } from '../command-error.ts';
export { webDeviceId } from '../notifications/web-notifier.tsx';
export { useShellSlot } from '../shell-slots.tsx';

// Workspaces.
export {
  apiFor,
  homeApi,
  isMultiWorkspace,
  useWorkspaceEntries,
  useWorkspaceSummaries,
  workspaceSet,
  type WorkspaceStores,
} from '../workspace/set.ts';
export {
  currentSettingsScope,
  settingsQueryClient,
  useSettingsScope,
  useSettingsWorkspace,
} from '../workspace/scope.tsx';
export { runWorkspaceCommand, useCanAdminister, useWorkspace } from '../workspace/data.ts';
// One organization setting of the workspace these settings show, with its default.
export { useOrganizationSetting } from '../workspace/data.ts';
export { useMultiWorkspace } from '../workspace/workspaces.ts';
// Each workspace's capabilities, read through its own client, by id.
export { useWorkspacesCapabilities } from '../workspace/capabilities.ts';
export { expectOwnRemoval } from '../workspace/membership.tsx';
export { createUnionCollection } from '../workspace/union-collection.ts';

// Mail: stores, lists, the reader and formats.
export { apiForThread, existingMailStore, mailStore } from '../mail/store.ts';
export { useMailboxes, useMyAddresses } from '../mail/hooks.ts';
export { runTriage } from '../mail/triage.tsx';
export { useListKeys } from '../mail/keyboard.ts';
export { focusRow } from '../routes/mail.tsx';
export { ThreadView } from '../mail/reader.tsx';
export {
  ReaderFrame,
  SplitEmpty,
  SplitToggle,
  useReaderLayout,
  useReaderPane,
} from '../mail/reader-layout.tsx';
export type { TimelineExtra } from '../mail/timeline-order.ts';
export {
  displayName,
  formatCount,
  listTime,
  longTime,
  messageTime,
  participantsLabel,
} from '../mail/format.ts';

// Compose.
export { composers, openDraft } from '../compose/store.ts';

// AI settings: the caller's providers (in a workspace's settings page, that workspace's), their
// row and add form, why an AI command failed, and whether new tiers need the data-sharing agreement again.
export { useProviders as useAiProviders } from '../ai/settings/data.ts';
// A provider's row (test, remove) and the form adding one through a given create command.
export { AddProviderForm, ProviderRow } from '../ai/settings/providers-card.tsx';
export { describeAiError } from '../ai/settings/api.ts';
export { needsNewAgreement } from '../ai/settings/agreement.ts';

// Settings page parts.
export {
  CheckLabel,
  EditorActions,
  EditorForm,
  EmptyLine,
  FieldSelect,
  Properties,
  PropertyRow,
  Row,
  RowConfirm,
  RowDelete,
  Rows,
  SaveButton,
  Section,
} from '../ai/parts.tsx';
