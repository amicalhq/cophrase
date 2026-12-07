// SPDX-License-Identifier: AGPL-3.0-only

// What screens call to read the installed extensions: places (`Region`), gates, and hooks that
// merge what every extension returns. With no extension each one renders or returns nothing, so
// a screen behaves as it does without the point.
//
// Rules of hooks: the installed list never changes after mount (`installExtensions` runs once,
// before the first render), and neither does which extensions have a given hook. Each helper
// below calls every extension's hook in list order on every render, so a component calls the
// same hooks in the same order each time.
import type { Mailbox, SendOptions } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { NavItem, NavSection } from '@cophrase/ui';
import { useMemo, type ComponentType, type ReactNode } from 'react';
import type { TimelineExtra } from '../mail/timeline-order.ts';
import { ExtensionBoundary, GateBoundary, GateChildren } from './boundary.tsx';
import {
  extensionSettings,
  extensionTexts,
  installedExtensions,
  logExtensionFailure,
} from './install.ts';
import type { WorkspaceSummary } from '@cophrase/contracts';
import type {
  AppRegions,
  ComposerAdditions,
  ComposerDraft,
  ReaderAdditions,
  ReaderThread,
  SettingsEntry,
  SidebarItems,
  SidebarStatus,
  WorkspaceMark,
} from './types.ts';

export {
  composerSendRefused,
  extensionSettings,
  extensionTexts,
  type MergedTexts,
} from './install.ts';

/** Renders every extension's component for a place, in order. Nothing when there is none. */
export function Region<K extends keyof AppRegions>(props: { name: K } & AppRegions[K]): ReactNode {
  const { name, ...rest } = props;
  const parts: ReactNode[] = [];
  for (const extension of installedExtensions()) {
    const Place = extension.regions?.[name] as ComponentType<typeof rest> | undefined;
    if (!Place) continue;
    parts.push(
      <ExtensionBoundary key={extension.id} id={extension.id} place={name}>
        <Place {...rest} />
      </ExtensionBoundary>,
    );
  }
  return parts.length > 0 ? parts : null;
}

/** Nests one kind of gate of every extension around `children`, the first outermost. */
function nestGates(kind: 'gate' | 'contentGate', children: ReactNode): ReactNode {
  return installedExtensions().reduceRight<ReactNode>((inner, extension) => {
    const Gate = extension[kind];
    if (!Gate) return inner;
    return (
      <GateBoundary id={extension.id} place={kind}>
        <Gate>
          <GateChildren>{inner}</GateChildren>
        </Gate>
      </GateBoundary>
    );
  }, children);
}

/** Wraps the frame in every extension's `gate`, the first outermost. */
export function ExtensionGate({ children }: { children: ReactNode }): ReactNode {
  return nestGates('gate', children);
}

/**
 * Wraps the page area of the frame in every extension's `contentGate`, the first outermost.
 * With `skip` the children render as they are. The element stays the same either way, so a page
 * whose `skip` changes is not remounted when no content gate is installed.
 */
export function ExtensionContentGate({
  skip = false,
  children,
}: {
  skip?: boolean;
  children: ReactNode;
}): ReactNode {
  return skip ? children : nestGates('contentGate', children);
}

/** Nothing to show: what React renders as nothing from a mark or a notice. */
function isEmpty(node: ReactNode): boolean {
  return node === undefined || node === null || node === false || node === '';
}

/**
 * One extension's node inside its own error boundary, so a node that throws is left out and
 * logged once. Undefined when the node shows nothing (`cond && <X />` that is false).
 */
function guard(id: string, place: string, node: ReactNode): ReactNode {
  if (isEmpty(node)) return undefined;
  return (
    <ExtensionBoundary key={id} id={id} place={place}>
      {node}
    </ExtensionBoundary>
  );
}

/**
 * Nodes of one or more extensions side by side, each in its boundary, as an array keyed by
 * extension (also for one node, so a node keeps its mount when another extension's node comes
 * or goes). Undefined when none shows.
 */
function joinNodes(place: string, parts: { id: string; node: ReactNode }[]): ReactNode {
  const shown = parts.filter((part) => !isEmpty(part.node));
  return shown.length === 0 ? undefined : shown.map((part) => guard(part.id, place, part.node));
}

/** `fields` of `value` guarded (`guard`); a field that shows nothing is left out. */
function guardFields<T extends object>(
  value: T,
  fields: readonly (keyof T & string)[],
  id: string,
  place: string,
): T {
  if (!fields.some((field) => value[field] !== undefined)) return value;
  const out = { ...value };
  for (const field of fields) {
    if (out[field] === undefined) continue;
    const node = guard(id, `${place}.${field}`, out[field] as ReactNode);
    if (node === undefined) delete (out as Record<string, unknown>)[field];
    else (out as Record<string, unknown>)[field] = node;
  }
  return out;
}

const SECTION_NODES = ['heading', 'content'] as const;
const ITEM_NODES = ['leading', 'trailing', 'badge', 'tooltip'] as const;

/** An extension's section with each of its nodes and its items' nodes guarded. */
function guardSection(id: string, section: NavSection): NavSection {
  const guarded = guardFields(section, SECTION_NODES, id, 'sidebar.section');
  if (!section.items) return guarded;
  return {
    ...guarded,
    items: section.items.map((item: NavItem) =>
      guardFields(item, ITEM_NODES, id, 'sidebar.section.item'),
    ),
  };
}

const NO_SECTIONS: readonly NavSection[] = Object.freeze([]);

/** The sidebar sections of every extension, in list order. */
export function useSidebarSections(): readonly NavSection[] {
  const ids: string[] = [];
  const parts: (readonly NavSection[])[] = [];
  for (const extension of installedExtensions()) {
    const useSections = extension.sidebar?.useSections;
    if (!useSections) continue;
    ids.push(extension.id);
    parts.push(useSections());
  }
  // The number of parts is fixed (see the top of the file), so it is a valid dependency list.
  return useMemo(
    () =>
      parts.length === 0
        ? NO_SECTIONS
        : parts.flatMap((sections, index) =>
            sections.map((section) => guardSection(ids[index]!, section)),
          ),
    parts,
  );
}

const NO_ITEMS: readonly SidebarItems[] = Object.freeze([]);

/** The rows every extension adds to the app's own sidebar sections, in list order. */
export function useSidebarItems(): readonly SidebarItems[] {
  const ids: string[] = [];
  const parts: (readonly SidebarItems[])[] = [];
  for (const extension of installedExtensions()) {
    const useItems = extension.sidebar?.useItems;
    if (!useItems) continue;
    ids.push(extension.id);
    parts.push(useItems());
  }
  // The number of parts is fixed (see the top of the file), so it is a valid dependency list.
  return useMemo(
    () =>
      parts.length === 0
        ? NO_ITEMS
        : parts.flatMap((added, index) =>
            added.map((entry) => ({
              section: entry.section,
              items: entry.items.map((item: NavItem) =>
                guardFields(item, ITEM_NODES, ids[index]!, 'sidebar.items.item'),
              ),
            })),
          ),
    parts,
  );
}

/**
 * The sidebar's status line as an extension sets it: what the first extension, in list order,
 * returns. Undefined when none does, and the app shows its own.
 */
export function useSidebarStatus(): SidebarStatus | undefined {
  let status: SidebarStatus | undefined;
  for (const extension of installedExtensions()) {
    const useStatus = extension.sidebar?.useStatus;
    if (!useStatus) continue;
    // Called also after an earlier one answered, so every render calls the same hooks.
    const answer = useStatus();
    status ??= answer;
  }
  return status;
}

type MarkLookup = (workspaceId: Id<'org'>) => WorkspaceMark | undefined;
const NO_MARKS: MarkLookup = () => undefined;

/**
 * A lookup of a workspace's mark, merged over every extension. Each field (`badge`, `note`,
 * `locked`, `lockedContent`) comes from the first extension, in list order, whose mark sets it:
 * one extension's badge and another's lock show together, and two badges do not stack. A node
 * that shows nothing (`cond && <X />` that is false) counts as not set, and a node sits in its
 * extension's error boundary. Undefined when no extension marks the workspace.
 */
export function useWorkspaceMarks(): MarkLookup {
  const lookups: { id: string; lookup: MarkLookup }[] = [];
  for (const extension of installedExtensions()) {
    const useMarks = extension.sidebar?.useWorkspaceMarks;
    if (useMarks) lookups.push({ id: extension.id, lookup: useMarks() });
  }
  return useMemo(
    () => {
      if (lookups.length === 0) return NO_MARKS;
      return (workspaceId) => {
        let merged: WorkspaceMark | undefined;
        for (const { id, lookup } of lookups) {
          const mark = lookup(workspaceId);
          if (!mark) continue;
          merged ??= {};
          if (merged.badge === undefined) {
            const badge = guard(id, 'sidebar.workspaceMark.badge', mark.badge);
            if (badge !== undefined) merged.badge = badge;
          }
          if (merged.note === undefined && mark.note !== undefined) merged.note = mark.note;
          if (merged.locked === undefined && mark.locked !== undefined) merged.locked = mark.locked;
          if (merged.lockedContent === undefined) {
            const content = guard(id, 'sidebar.workspaceMark.lockedContent', mark.lockedContent);
            if (content !== undefined) merged.lockedContent = content;
          }
        }
        return merged;
      };
    },
    lookups.map(({ lookup }) => lookup),
  );
}

/** What settings entries' per-workspace hooks answered for one workspace, by entry. */
export type WorkspacePageHooks = ReadonlyMap<SettingsEntry, { shown?: boolean; value?: string }>;

/**
 * Calls every settings entry's `perWorkspace.useShown` and `useValue` for `workspace`, in list
 * order, and returns their answers by entry (an entry with neither is left out). Read by the
 * workspace's overview page through `extensionWorkspaceLinks`.
 */
export function useWorkspacePageHooks(workspace: WorkspaceSummary): WorkspacePageHooks {
  const answers = new Map<SettingsEntry, { shown?: boolean; value?: string }>();
  for (const entry of extensionSettings()) {
    const per = entry.perWorkspace;
    if (!per?.useShown && !per?.useValue) continue;
    const answer: { shown?: boolean; value?: string } = {};
    if (per.useShown) answer.shown = per.useShown(workspace);
    if (per.useValue) {
      const value = per.useValue(workspace);
      if (value !== undefined) answer.value = value;
    }
    answers.set(entry, answer);
  }
  return answers;
}

const NO_READER_ADDITIONS: ReaderAdditions = Object.freeze({});
const READER_FIELDS = [
  'header',
  'footer',
  'timeline',
  'replaceBody',
  'replaceThread',
  'onDone',
] as const;

/** Merges the reader additions of the extensions that have any (see `useReaderAdditions`). */
function mergeReader(
  parts: readonly { id: string; additions: ReaderAdditions }[],
): ReaderAdditions {
  if (parts.length === 0) return NO_READER_ADDITIONS;
  const merged: ReaderAdditions = {};
  const node = (field: 'header' | 'footer') =>
    joinNodes(
      `mail.reader.${field}`,
      parts.map(({ id, additions }) => ({ id, node: additions[field] })),
    );
  const header = node('header');
  const footer = node('footer');
  // Keys are prefixed with the extension's id, so they never collide with another extension's
  // entries or with the reader's own.
  const timeline: TimelineExtra[] = parts.flatMap(({ id, additions }) =>
    (additions.timeline ?? []).flatMap((entry) => {
      const content = guard(id, 'mail.reader.timeline', entry.node);
      return content === undefined ? [] : [{ ...entry, key: `${id}:${entry.key}`, node: content }];
    }),
  );
  if (header !== undefined) merged.header = header;
  if (footer !== undefined) merged.footer = footer;
  if (timeline.length > 0) merged.timeline = timeline;
  const body = parts.find(({ additions }) => !isEmpty(additions.replaceBody));
  if (body)
    merged.replaceBody = guard(body.id, 'mail.reader.replaceBody', body.additions.replaceBody);
  const whole = parts.find(({ additions }) => !isEmpty(additions.replaceThread));
  if (whole)
    merged.replaceThread = guard(
      whole.id,
      'mail.reader.replaceThread',
      whole.additions.replaceThread,
    );
  const done = parts.find(({ additions }) => additions.onDone);
  if (done) merged.onDone = done.additions.onDone;
  return merged;
}

/**
 * What every extension adds to the reader for `thread`. `header`, `footer` and `timeline`
 * concatenate in list order (timeline keys prefixed with the extension's id); `replaceBody`,
 * `replaceThread` and `onDone` come from the first extension that sets them. A node that shows nothing counts as
 * not set, and each node sits in its extension's error boundary. The result is the same object
 * while no extension's additions change.
 */
export function useReaderAdditions(thread: ReaderThread): ReaderAdditions {
  const parts: { id: string; additions: ReaderAdditions }[] = [];
  for (const extension of installedExtensions()) {
    const useThread = extension.mail?.reader?.useThread;
    if (useThread) parts.push({ id: extension.id, additions: useThread(thread) });
  }
  // Fixed length: the number of parts never changes (see the top of the file).
  const deps = parts.flatMap(({ additions }) => READER_FIELDS.map((field) => additions[field]));
  return useMemo(() => mergeReader(parts), deps);
}

/**
 * The notice above the mail list as an extension sets it: the first node, in list order, that
 * shows something, in its extension's error boundary. Null when none does, and the app shows
 * its own.
 */
export function useMailListNotice(): ReactNode {
  const parts: { id: string; node: ReactNode }[] = [];
  for (const extension of installedExtensions()) {
    const useNotice = extension.mail?.list?.useNotice;
    if (useNotice) parts.push({ id: extension.id, node: useNotice() });
  }
  const first = parts.find((part) => !isEmpty(part.node));
  return first ? guard(first.id, 'mail.list.notice', first.node) : null;
}

type RowMarks = (threadId: Id<'thr'>) => ReactNode;
const NO_ROW_MARKS: RowMarks = () => null;

/**
 * A lookup of a thread's marks in a list: every extension's marks, in list order, or null when
 * no extension marks the thread.
 */
export function useRowMarks(): RowMarks {
  const lookups: { id: string; marks: RowMarks }[] = [];
  for (const extension of installedExtensions()) {
    const useMarks = extension.mail?.rows?.useMarks;
    if (useMarks) lookups.push({ id: extension.id, marks: useMarks() });
  }
  return useMemo(
    () => {
      if (lookups.length === 0) return NO_ROW_MARKS;
      return (threadId) =>
        joinNodes(
          'mail.rows.marks',
          lookups.map(({ id, marks }) => ({ id, node: marks(threadId) })),
        ) ?? null;
    },
    lookups.map(({ marks }) => marks),
  );
}

type MailboxNotes = (mailbox: Mailbox) => string | undefined;
const NO_MAILBOX_NOTES: MailboxNotes = () => undefined;

/**
 * A lookup of a mailbox's line where copies of one account are compared: the first extension, in
 * list order, that has one for the mailbox. Undefined keeps the app's own line. A note that
 * throws is logged and counts as none.
 */
export function useMailboxNotes(): MailboxNotes {
  const lookups: { id: string; note: MailboxNotes }[] = [];
  for (const extension of installedExtensions()) {
    const useNote = extension.mail?.mailboxes?.useNote;
    if (useNote) lookups.push({ id: extension.id, note: useNote() });
  }
  return useMemo(
    () => {
      if (lookups.length === 0) return NO_MAILBOX_NOTES;
      return (mailbox) => {
        for (const { id, note } of lookups) {
          try {
            const line = note(mailbox);
            if (line) return line;
          } catch (error) {
            logExtensionFailure(id, 'mail.mailboxes.useNote', error);
          }
        }
        return undefined;
      };
    },
    lookups.map(({ note }) => note),
  );
}

type OwnerNames = (userId: string) => string | undefined;
const NO_OWNER_NAMES: OwnerNames = () => undefined;

/**
 * A lookup of a mailbox owner's name by user id: the first extension, in list order, that knows
 * it. A lookup that throws is logged and counts as not knowing.
 */
export function useMailboxOwnerNames(): OwnerNames {
  const lookups: { id: string; name: OwnerNames }[] = [];
  for (const extension of installedExtensions()) {
    const useOwnerName = extension.mail?.mailboxes?.useOwnerName;
    if (useOwnerName) lookups.push({ id: extension.id, name: useOwnerName() });
  }
  return useMemo(
    () => {
      if (lookups.length === 0) return NO_OWNER_NAMES;
      return (userId) => {
        for (const { id, name } of lookups) {
          try {
            const known = name(userId);
            if (known) return known;
          } catch (error) {
            logExtensionFailure(id, 'mail.mailboxes.useOwnerName', error);
          }
        }
        return undefined;
      };
    },
    lookups.map(({ name }) => name),
  );
}

/** The label of the people icon after a workspace-owned mailbox's name in the sidebar. */
export function workspaceOwnedLabel(): string {
  return extensionTexts().mailboxes.workspaceOwned ?? 'Workspace mailbox';
}

/** The label of the account menu item on Settings → Accounts that opens its details dialog. */
export function accountDetailsLabel(): string {
  return extensionTexts().mailboxes.detailsItem ?? 'Name and color…';
}

/** The line under a mailbox someone else owns on Settings → Accounts. */
export function ownedByLine(owner: string): string {
  try {
    const line = extensionTexts().mailboxes.ownedBy?.(owner);
    if (line) return line;
  } catch {
    // Logged where the texts are merged; the app's own line stands in.
  }
  return `Owned by ${owner}`;
}

const NO_COMPOSER_ADDITIONS: ComposerAdditions = Object.freeze({});
const COMPOSER_FIELDS = [
  'readOnly',
  'notice',
  'banner',
  'primaryAction',
  'sendOptions',
  'otherMailbox',
] as const;

/** Merges the composer additions of the extensions that have any (see `useComposerAdditions`). */
function mergeComposer(
  parts: readonly { id: string; additions: ComposerAdditions }[],
): ComposerAdditions {
  if (parts.length === 0) return NO_COMPOSER_ADDITIONS;
  const merged: ComposerAdditions = {};
  const node = (field: 'notice' | 'banner') =>
    joinNodes(
      `mail.composer.${field}`,
      parts.map(({ id, additions }) => ({ id, node: additions[field] })),
    );
  const notice = node('notice');
  const banner = node('banner');
  if (notice !== undefined) merged.notice = notice;
  if (banner !== undefined) merged.banner = banner;
  if (parts.some(({ additions }) => additions.readOnly)) merged.readOnly = true;
  if (parts.some(({ additions }) => additions.otherMailbox)) merged.otherMailbox = true;
  const action = parts.find(({ additions }) => additions.primaryAction);
  const primary = action?.additions.primaryAction;
  if (action && primary) {
    // A failing `run` is logged with its extension's id, then rejects for the composer to show.
    const logged =
      (place: string, run: () => Promise<void>): (() => Promise<void>) =>
      async () => {
        try {
          await run();
        } catch (error) {
          logExtensionFailure(action.id, place, error);
          throw error;
        }
      };
    const { run, secondary } = primary;
    merged.primaryAction = {
      ...primary,
      ...(run ? { run: logged('mail.composer.primaryAction', run) } : {}),
      ...(secondary
        ? {
            secondary: {
              ...secondary,
              run: logged('mail.composer.primaryAction.secondary', secondary.run),
            },
          }
        : {}),
    };
  }
  const options = parts.flatMap(({ id, additions }) =>
    additions.sendOptions ? [{ id, sendOptions: additions.sendOptions }] : [],
  );
  if (options.length > 0)
    merged.sendOptions = (confirmed) => {
      const records = options
        .map(({ id, sendOptions }) => {
          try {
            return sendOptions(confirmed);
          } catch (error) {
            // Logged with its extension's id; the composer does not send without them.
            logExtensionFailure(id, 'mail.composer.sendOptions', error);
            throw error;
          }
        })
        .filter((record) => record);
      // Reversed, so on the same key the earlier extension's value is the one kept.
      return records.length > 0
        ? (Object.assign({}, ...records.reverse()) as SendOptions)
        : undefined;
    };
  return merged;
}

/**
 * What every extension adds to a composer for one draft. `notice` and `banner` concatenate in
 * list order; `readOnly` and `otherMailbox` are true when any extension sets them true;
 * `primaryAction` comes from the first extension that sets one; `sendOptions` merges every
 * extension's options, and on the same key the earlier extension in the list wins. A node that
 * shows nothing counts as not set, and each node sits in its extension's error boundary. A
 * `primaryAction.run` that rejects and a `sendOptions` that throws are logged, then passed on
 * to the composer. The result is the same object while no extension's additions change.
 */
export function useComposerAdditions(input: ComposerDraft): ComposerAdditions {
  const parts: { id: string; additions: ComposerAdditions }[] = [];
  for (const extension of installedExtensions()) {
    const useDraft = extension.mail?.composer?.useDraft;
    if (useDraft) parts.push({ id: extension.id, additions: useDraft(input) });
  }
  // Fixed length: the number of parts never changes (see the top of the file).
  const deps = parts.flatMap(({ additions }) => COMPOSER_FIELDS.map((field) => additions[field]));
  return useMemo(() => mergeComposer(parts), deps);
}
