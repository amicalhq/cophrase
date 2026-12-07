// SPDX-License-Identifier: AGPL-3.0-only

// The installed extensions: a module-level holder that `mountApp` fills once, before the first
// render, as it does for its other hosts. With no extensions (the default) it holds an empty list
// and empty text tables, and every reader answers as the app alone. Not React context, because
// two readers are not components: `userMessage()` and the router, which is built before the
// first render.
//
// The list never changes after mount. The hooks in `use.tsx` rely on that: they call each
// extension's hook in list order on every render.
import type { Id } from '@cophrase/ids';
import { ExtensionError, validateExtensions } from './define.ts';
import type { WorkspaceSummary } from '@cophrase/contracts';
import type {
  AppExtension,
  AvatarLookupTexts,
  ExtensionTexts,
  MailboxTexts,
  SettingsEntry,
} from './types.ts';

/** The merged text tables of every extension. */
export type MergedTexts = {
  readonly [K in keyof ExtensionTexts]-?: NonNullable<ExtensionTexts[K]>;
};

const NO_EXTENSIONS: readonly AppExtension[] = Object.freeze([]);
const NO_TEXTS: MergedTexts = Object.freeze({
  errors: Object.freeze({}),
  capabilityReasons: Object.freeze({}),
  aiPauseReasons: Object.freeze({}),
  notifications: Object.freeze({}),
  mailboxes: Object.freeze({}),
  avatarLookup: Object.freeze({}),
});

let installed: readonly AppExtension[] = NO_EXTENSIONS;
let texts: MergedTexts = NO_TEXTS;
let settings: readonly SettingsEntry[] = Object.freeze([]);
/** The extension each settings entry belongs to, for the log. */
let settingOwners = new WeakMap<SettingsEntry, string>();
let disposers: (() => void)[] = [];
let done = false;

/**
 * Checks and installs the list. Starts nothing: `mountApp` builds the router next (which checks
 * the pages against the app's own), then calls `startExtensions`. Called once by `mountApp`; a
 * second call throws, since screens and the router already read the first list.
 */
export function installExtensions(extensions: readonly AppExtension[]): void {
  if (done) throw new Error('Extensions are installed once, when the app mounts.');
  validateExtensions(extensions);
  done = true;
  installed = Object.freeze([...extensions]);
  texts = mergeTexts(installed);
  settings = Object.freeze(installed.flatMap((extension) => extension.settings ?? []));
  for (const extension of installed)
    for (const entry of extension.settings ?? []) settingOwners.set(entry, extension.id);
}

/**
 * Runs each installed extension's `start`, in order. A `start` that throws stops the rest: the
 * starts that already ran are undone, last first, and an `ExtensionError` naming the extension
 * is thrown with the original error as its cause.
 */
export function startExtensions(): void {
  for (const extension of installed) {
    let dispose: void | (() => void);
    try {
      dispose = extension.start?.();
    } catch (error) {
      const ran = disposers.reverse();
      disposers = [];
      for (const undo of ran) undo();
      throw new ExtensionError(`Extension "${extension.id}": start failed`, { cause: error });
    }
    if (typeof dispose === 'function') disposers.push(dispose);
  }
}

/**
 * Undoes `installExtensions`: runs what each `start` returned, last first, and empties the list.
 * For tests, which mount several times in one process.
 */
export function uninstallExtensions(): void {
  const pending = disposers.reverse();
  disposers = [];
  installed = NO_EXTENSIONS;
  texts = NO_TEXTS;
  settings = Object.freeze([]);
  settingOwners = new WeakMap();
  done = false;
  logged.clear();
  for (const dispose of pending) dispose();
}

/** The installed list, in order. Empty until `mountApp` runs, and with no extensions. */
export function installedExtensions(): readonly AppExtension[] {
  return installed;
}

/** The merged texts of every extension (no key is in two: `installExtensions` checks). */
export function extensionTexts(): MergedTexts {
  return texts;
}

/** Every extension's settings entries, flat, in list order and then each extension's order. */
export function extensionSettings(): readonly SettingsEntry[] {
  return settings;
}

/**
 * Whether settings entry `entry` lists its page on `workspace`'s page now: its
 * `perWorkspace.shown`, true when omitted. One that throws is logged and counts as not shown.
 */
export function workspacePageShown(entry: SettingsEntry, workspace: WorkspaceSummary): boolean {
  const shown = entry.perWorkspace?.shown;
  if (!shown) return true;
  try {
    return shown(workspace);
  } catch (error) {
    logExtensionFailure(
      settingOwners.get(entry) ?? entry.id,
      `settings.${entry.id}.perWorkspace.shown`,
      error,
    );
    return false;
  }
}

/**
 * The value at the end of settings entry `entry`'s row on `workspace`'s page: its
 * `perWorkspace.value`, none when omitted. One that throws is logged and shows none.
 */
export function workspacePageValue(
  entry: SettingsEntry,
  workspace: WorkspaceSummary,
): string | undefined {
  const value = entry.perWorkspace?.value;
  if (!value) return undefined;
  try {
    return value(workspace);
  } catch (error) {
    logExtensionFailure(
      settingOwners.get(entry) ?? entry.id,
      `settings.${entry.id}.perWorkspace.value`,
      error,
    );
    return undefined;
  }
}

/**
 * A refused send, offered to each extension in order. True when one of them shows the refusal
 * itself (the first that does stops the rest); the composer then shows nothing of its own. One
 * that throws is logged and counts as false.
 */
export function composerSendRefused(draftId: Id<'drf'>, error: unknown): boolean {
  return installed.some((extension) => {
    const sendRefused = extension.mail?.composer?.sendRefused;
    if (!sendRefused) return false;
    try {
      return sendRefused(draftId, error);
    } catch (failure) {
      logExtensionFailure(extension.id, 'mail.composer.sendRefused', failure);
      return false;
    }
  });
}

/** What the app does about a failure, by place; `it is left out there` for the others. */
const OUTCOMES: Partial<Record<string, string>> = {
  gate: 'the app stays closed',
  contentGate: 'the page area stays closed',
  'mail.composer.sendOptions': 'the message is not sent',
  'mail.composer.primaryAction': 'the action did not finish',
  'mail.composer.sendRefused': 'the app shows the refusal itself',
  'mail.reader.replaceBody': 'the messages stay hidden, replaced by nothing',
};

const logged = new Set<string>();

/** Logs an extension's failure in one place, once per extension and place. */
export function logExtensionFailure(id: string, place: string, error: unknown): void {
  const key = `${id}\u0000${place}`;
  if (logged.has(key)) return;
  logged.add(key);
  console.error(
    `Extension "${id}" failed in ${place}; ${OUTCOMES[place] ?? 'it is left out there'}.`,
    error,
  );
}

/** `call` of extension `id`, logging what it throws (once per text) before passing it on. */
function reporting<A extends unknown[], R>(
  id: string,
  place: string,
  call: (...args: A) => R,
): (...args: A) => R {
  return (...args) => {
    try {
      return call(...args);
    } catch (error) {
      logExtensionFailure(id, place, error);
      throw error;
    }
  };
}

function mergeMailboxTexts(extensions: readonly AppExtension[]): MailboxTexts {
  const merged: MailboxTexts = {};
  for (const extension of extensions) {
    const { workspaceOwned, ownedBy, detailsItem } = extension.texts?.mailboxes ?? {};
    if (workspaceOwned !== undefined) merged.workspaceOwned = workspaceOwned;
    if (detailsItem !== undefined) merged.detailsItem = detailsItem;
    if (ownedBy) merged.ownedBy = reporting(extension.id, 'texts.mailboxes.ownedBy', ownedBy);
  }
  return Object.freeze(merged);
}

function mergeAvatarLookupTexts(extensions: readonly AppExtension[]): AvatarLookupTexts {
  const merged: AvatarLookupTexts = {};
  for (const extension of extensions) {
    const { name, choice, description } = extension.texts?.avatarLookup ?? {};
    if (name !== undefined) merged.name = name;
    if (choice !== undefined) merged.choice = choice;
    if (description !== undefined) merged.description = description;
  }
  return Object.freeze(merged);
}

function mergeTexts(extensions: readonly AppExtension[]): MergedTexts {
  if (extensions.length === 0) return NO_TEXTS;
  const pick = <K extends 'errors' | 'capabilityReasons'>(table: K) =>
    Object.freeze(
      Object.assign({}, ...extensions.map((extension) => extension.texts?.[table] ?? {})),
    ) as NonNullable<ExtensionTexts[K]>;
  // Text functions are wrapped so a throw names its extension in the log; callers catch it.
  const pickCalls = <K extends 'aiPauseReasons' | 'notifications'>(table: K) =>
    Object.freeze(
      Object.fromEntries(
        extensions.flatMap((extension) =>
          Object.entries<(...args: never[]) => unknown>(extension.texts?.[table] ?? {}).map(
            ([key, call]) => [key, reporting(extension.id, `texts.${table}.${key}`, call)],
          ),
        ),
      ),
    ) as NonNullable<ExtensionTexts[K]>;
  return Object.freeze({
    errors: pick('errors'),
    capabilityReasons: pick('capabilityReasons'),
    aiPauseReasons: pickCalls('aiPauseReasons'),
    notifications: pickCalls('notifications'),
    mailboxes: mergeMailboxTexts(extensions),
    avatarLookup: mergeAvatarLookupTexts(extensions),
  });
}
