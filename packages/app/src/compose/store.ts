// SPDX-License-Identifier: AGPL-3.0-only

// The page's composers, each backed by a client draft session: drafts in the bottom tray (new
// mail, an opened draft, a reply to a thread that is not open), of which at most one shows at a
// time (as a panel above the tray or full screen) while the others wait minimized with their
// session kept, and at most one inline reply in the reader. Tray drafts are also tray items
// (`../tray/store.ts`), so they come back as items after a reload. Also the send flow (toast within a frame, undo with `z` while the undo window
// lasts), undoable discard, the unload guard, and the synced draft, alias, signature and template
// collections.
import {
  createDraftCollection,
  createIdentityCollections,
  DraftSession,
  FAILURE_TEXT,
  fetchDraft,
  isLostResponse,
  newMailFrom,
  parseLastFrom,
  unsendDraft,
  uploadBlob,
  type DraftSessionOptions,
  type LastFrom,
} from '@cophrase/client';
import {
  defaultUserSetting,
  type DraftAttachment,
  type DraftKind,
  type ComposeAddress,
  type Message,
  type SendDraftPayload,
  type ThreadDetail,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import { serializeComposerDoc, setLocalImagePrefixes, toast } from '@cophrase/ui';
import { useSyncExternalStore } from 'react';
import { serverConnection } from '../api.ts';
import { queryClient } from '../data.ts';
import { currentTriageTarget, engine } from '../keyboard/engine.ts';
import { draftTrayKey } from '../tray/keys.ts';
import { panelOpened, registerPanelOwner } from '../tray/panels.ts';
import { addTrayItem, getTrayItems, removeTrayItem, setTrayItems } from '../tray/store.ts';
import { existingMailStore, mailStore } from '../mail/store.ts';
import { createUnionCollection } from '../workspace/union-collection.ts';
import { apiFor, isMultiWorkspace, workspaceSet, type WorkspaceStores } from '../workspace/set.ts';
// Types only: the module itself loads on demand.
import type * as ComposerModule from './composer.tsx';
import { UserFacingError } from '../errors.ts';
import { composerSendRefused } from '../extension/install.ts';

/**
 * `panel` sits above the tray, `fullscreen` covers the window, `minimized` is only a tray item
 * (its session stays open), `inline` is a reply in the reader.
 */
export type ComposerMode = 'panel' | 'fullscreen' | 'minimized' | 'inline';

export interface ComposerEntry {
  /** Stable while open (survives the session moving to a forked copy). */
  key: string;
  session: DraftSession;
  mode: ComposerMode;
  /** Inline replies: the thread they sit under. */
  threadId: Id<'thr'> | undefined;
  /**
   * `inline`: a reply minimized from the reader. It goes back under its thread when that thread
   * is open in the reader, else it opens as a panel.
   */
  home?: 'inline';
  /** Focus the body (replies) rather than the recipients (new mail). */
  focus: 'to' | 'body';
  /** Where focus was when the composer opened; it returns there when it closes. */
  opener: HTMLElement | null;
}

/** Loads the composer's code (the editor chunk) ahead of opening it. */
export function preloadComposer(): Promise<typeof ComposerModule> {
  return import('./composer.tsx');
}

// ---- Collections -------------------------------------------------------------------------------

type ComposeCollections = ReturnType<typeof createIdentityCollections> & {
  drafts: ReturnType<typeof createDraftCollection>;
};

let collections: ComposeCollections | undefined;

/** One workspace's drafts, aliases, signatures and templates (several workspaces). */
export function workspaceCompose(stores: WorkspaceStores): ComposeCollections {
  return stores.get(
    'compose',
    () => {
      const prefix = `compose:${stores.organizationId}`;
      const own: ComposeCollections = {
        ...createIdentityCollections(stores.api, prefix),
        drafts: createDraftCollection(stores.api, `draft:${stores.organizationId}`),
      };
      for (const collection of [own.drafts, own.aliases, own.signatures, own.templates])
        void collection.preload();
      return own;
    },
    (own) => {
      for (const collection of [own.drafts, own.aliases, own.signatures, own.templates])
        void collection.cleanup();
    },
  );
}

/** Every workspace's compose rows as one read-only set of collections, tagged by workspace. */
function mergedComposeCollections(): ComposeCollections {
  const set = workspaceSet();
  const union = <K extends keyof ComposeCollections>(key: K) =>
    createUnionCollection({
      id: `compose-${key}:all`,
      getKey: (row: { id: string }) => row.id,
      sources: () =>
        set.entries().map((entry) => ({
          organizationId: entry.organizationId,
          collection: workspaceCompose(entry.stores)[key] as never,
        })),
      subscribe: (listener) => set.subscribe(listener),
    }) as unknown as ComposeCollections[K];
  return {
    aliases: union('aliases'),
    signatures: union('signatures'),
    templates: union('templates'),
    drafts: union('drafts'),
  };
}

/** The workspace a draft lives in (several workspaces), from its synced row. */
export function draftWorkspace(draftId: string): string | undefined {
  if (!isMultiWorkspace()) return undefined;
  // Drafts made or opened before the merged collections exist are known by id already.
  const row = collections?.drafts.state.get(draftId as Id<'drf'>) as
    { organizationId?: string } | undefined;
  return row?.organizationId ?? draftOrgs.get(draftId);
}

/** Drafts made or opened on this page, by workspace (before their row syncs). */
const draftOrgs = new Map<string, string>();

/** The workspace of a mailbox (several workspaces), else undefined. */
function mailboxWorkspace(mailboxId: string | null | undefined): string | undefined {
  return existingMailStore()?.workspaces?.ofMailbox(mailboxId);
}

/** The client that acts in a draft's workspace (the shared one with one workspace). */
export function draftApi(draftId: string) {
  return apiFor(draftWorkspace(draftId));
}

/** Tells the editor which absolute image URLs are this server's blobs (others are remote). */
export function trustBlobOrigin() {
  const { transport } = serverConnection();
  setLocalImagePrefixes([transport.blobUrl('/v1/blobs/'), transport.blobUrl('/v1/mail/blobs/')]);
}

export function composeCollections() {
  if (!collections) {
    trustBlobOrigin();
    if (isMultiWorkspace()) {
      collections = mergedComposeCollections();
    } else {
      const { api } = serverConnection();
      collections = {
        ...createIdentityCollections(api, 'compose'),
        drafts: createDraftCollection(api),
      };
      void collections.drafts.preload();
      void collections.aliases.preload();
      void collections.signatures.preload();
      void collections.templates.preload();
    }
    // Feed rows keep open sessions current: bookkeeping bumps, edits and discards elsewhere.
    collections.drafts.subscribeChanges((changes) => {
      for (const change of changes) {
        for (const entry of entries) {
          if (change.type === 'delete') entry.session.applyDeleted(change.key);
          else entry.session.applyFeed(change.value);
        }
      }
    });
    watchUnload();
    watchSendFailures();
    // Access to a mailbox went (a grant removed): its drafts' composers
    // close at once (the drafts collection drops the rows and restored tray items with them).
    serverConnection().transport.subscribe((event) => {
      if (event.type !== 'scopes_revoked') return;
      const lost = new Set(
        event.scopes.filter((scope) => scope.type === 'mailbox').map((scope) => scope.id),
      );
      if (lost.size > 0) closeComposersOfMailboxes(lost);
    });
  }
  return collections;
}

/**
 * A `send_failed` notification that arrives while the page is open shows once as a toast with
 * the reason and opens the draft (the send pipeline keeps it editable).
 */
function watchSendFailures() {
  const notifications = mailStore().notifications;
  const seen = new Set<string>();
  let primed = false;
  const check = () => {
    if (!notifications.utils.status.get().ready) return;
    for (const row of notifications.state.values()) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      if (!primed || row.dismissedAt !== null || row.data.kind !== 'send_failed') continue;
      const { draftId, subject, code } = row.data;
      toast.error(`Not sent: ${subject || '(no subject)'}`, {
        id: `send-${draftId}`,
        description: FAILURE_TEXT[code].label,
        duration: 10_000,
        action: { label: 'Open', onClick: () => void openDraft(draftId) },
      });
    }
    primed = true;
  };
  notifications.subscribeChanges(check);
  notifications.utils.status.subscribe(check);
  check();
}

// ---- Open composers ------------------------------------------------------------------------------

let entries: ComposerEntry[] = [];
const listeners = new Set<() => void>();
let snapshot: readonly ComposerEntry[] = entries;

function emit() {
  snapshot = [...entries];
  syncTray();
  for (const listener of listeners) listener();
}

/** Below this window width a tray draft opens full screen rather than as a panel. */
export const SMALL_WINDOW = 900;

/** How a tray draft shows when it opens: a panel, or full screen in a small window. */
function shownMode(): 'panel' | 'fullscreen' {
  return typeof window !== 'undefined' && window.innerWidth < SMALL_WINDOW ? 'fullscreen' : 'panel';
}

const inTray = (entry: ComposerEntry) => entry.mode !== 'inline';
const shown = (entry: ComposerEntry) => entry.mode === 'panel' || entry.mode === 'fullscreen';

/** The tray item id each tray composer was last listed under (a fork moves it to a copy). */
const trayIds = new Map<string, Id<'drf'>>();

/**
 * Keeps the tray items in step with the tray composers: each one is listed (in place of the id
 * it had before a fork), and one that left the screen is no longer listed.
 */
function syncTray() {
  for (const entry of entries) {
    if (!inTray(entry)) continue;
    const listed = trayIds.get(entry.key);
    const id = entry.session.id;
    if (listed && listed !== id) {
      setTrayItems(
        getTrayItems().map((item) =>
          item.kind === 'draft' && item.id === listed ? { kind: 'draft', id } : item,
        ),
      );
    }
    trayIds.set(entry.key, id);
    addTrayItem({ kind: 'draft', id });
  }
  for (const [key, id] of trayIds) {
    if (entries.some((e) => e.key === key && inTray(e))) continue;
    trayIds.delete(key);
    removeTrayItem({ kind: 'draft', id });
  }
}

/** Sessions watched for a fork (the draft id changes while the composer stays). */
const watched = new Map<string, () => void>();

function watchId(entry: ComposerEntry) {
  if (watched.has(entry.key)) return;
  let id = entry.session.id;
  watched.set(
    entry.key,
    entry.session.subscribe(() => {
      if (entry.session.id === id) return;
      id = entry.session.id;
      syncTray();
    }),
  );
}

function unwatchId(key: string) {
  watched.get(key)?.();
  watched.delete(key);
}

export function useComposers(): readonly ComposerEntry[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => snapshot,
  );
}

export function composers(): readonly ComposerEntry[] {
  return entries;
}

/** Sessions closed while a save was still under way (they keep saving in the background). */
const closing = new Set<DraftSession>();

/** Leaving with unsaved text warns; hiding the page saves what is pending. */
function watchUnload() {
  if (typeof window === 'undefined') return;
  const unsaved = () =>
    entries.some((e) => e.session.unsaved) ||
    [...closing].some((s) => s.unsaved) ||
    pendingDiscards.size > 0;
  window.addEventListener('beforeunload', (event) => {
    if (!unsaved()) return;
    event.preventDefault();
    event.returnValue = '';
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'hidden') return;
    for (const entry of entries) void entry.session.flush().catch(() => {});
  });
}

/** The blob route for an owned blob, as a loadable URL. */
export function ownedBlobUrl(blobId: string, organizationId?: string): string {
  return apiFor(organizationId).transport.blobUrl(`/v1/blobs/${blobId}`);
}

/**
 * Editor document → email HTML; owned inline images become `cid:` references of the draft's own
 * attachments (any other `cid:` is dropped).
 */
export function serializeBody(
  doc: Record<string, unknown> | null,
  attachments: readonly DraftAttachment[],
) {
  const cids = new Map(
    attachments
      .filter((a) => a.inline && a.contentId)
      .map((a) => [a.blobId as string, a.contentId!]),
  );
  return serializeComposerDoc(doc, {
    contentIds: new Set(cids.values()),
    imageSrc: ({ src, blobId }) => {
      const cid = blobId ? cids.get(blobId) : undefined;
      return cid ? `cid:${cid}` : src;
    },
  });
}

/**
 * A draft session's options in a workspace (several workspaces: the From mailbox's, the
 * replied thread's or the draft's own; drafts and sending act there).
 */
function sessionOptions(parentMessageId?: Id<'msg'>, organizationId?: string): DraftSessionOptions {
  return {
    api: apiFor(organizationId),
    serialize: serializeBody,
    // A fork to a copy is said once, by the composer's notice ("Edited elsewhere: your version
    // kept as a copy"), not also by a toast.
    ...(parentMessageId ? { parentMessageId } : {}),
  };
}

function currentFocus(): HTMLElement | null {
  const focused = document.activeElement;
  return focused instanceof HTMLElement && focused !== document.body ? focused : null;
}

/** Returns focus to where it was before a composer opened (if that element is still there). */
function restoreFocus(entry: ComposerEntry) {
  const target = entry.opener;
  requestAnimationFrame(() => {
    if (target?.isConnected) target.focus({ preventScroll: true });
  });
}

/** Most tray drafts kept open at once; past it the oldest minimized one saves and closes. */
const MAX_TRAY_COMPOSERS = 8;

/** Minimizes the shown tray draft, if any (its edits save now; the session stays open). */
function minimizeShown(except?: string) {
  let changed = false;
  entries = entries.map((e) => {
    if (e.key === except || !shown(e)) return e;
    changed = true;
    void e.session.flush().catch(() => {});
    return { ...e, mode: 'minimized' };
  });
  return changed;
}

function add(entry: ComposerEntry) {
  composeCollections();
  // One inline reply: a new one replaces the previous one (saved, or discarded when empty).
  // Tray drafts stay: the one on screen minimizes.
  const replaced = entries.filter((e) => entry.mode === 'inline' && e.mode === 'inline');
  if (entry.mode !== 'inline') minimizeShown();
  const kept = entries.filter((e) => !replaced.includes(e));
  const extra = entry.mode === 'inline' ? [] : overflow(kept, 1);
  entries = [...kept.filter((e) => !extra.includes(e)), entry];
  // Its workspace, remembered: once the workspace goes its rows and mailboxes do too.
  const workspace =
    draftWorkspace(entry.session.id) ??
    mailboxWorkspace(entry.session.state.fields.mailboxId) ??
    (entry.threadId ? existingMailStore()?.workspaces?.ofThread(entry.threadId) : undefined);
  if (workspace) draftOrgs.set(entry.session.id, workspace);
  if (inTray(entry)) watchId(entry);
  emit();
  if (shown(entry)) panelOpened('compose');
  for (const old of replaced) finishClose(old);
  closeOverflow(extra);
}

/** The oldest minimized tray drafts past the tray's limit, with `adding` more to come. */
function overflow(list: readonly ComposerEntry[], adding: number): ComposerEntry[] {
  const tray = list.filter(inTray);
  return tray
    .filter((e) => e.mode === 'minimized')
    .slice(0, Math.max(0, tray.length + adding - MAX_TRAY_COMPOSERS));
}

/** Closes tray drafts pushed out by a new one: empty ones are discarded, the others saved. */
function closeOverflow(extra: readonly ComposerEntry[]) {
  if (extra.length === 0) return;
  for (const old of extra) unwatchId(old.key);
  const moved = extra.filter((e) => !isEmptyDraft(e.session));
  for (const old of extra) finishClose(old);
  if (moved.length > 0) {
    const subject = (e: ComposerEntry) => e.session.state.fields.subject.trim() || 'New message';
    toast(moved.length === 1 ? `“${subject(moved[0]!)}” moved to Drafts` : 'Moved to Drafts', {
      id: 'tray-evicted',
      description: `The tray keeps ${MAX_TRAY_COMPOSERS} open drafts.`,
    });
  }
}

/**
 * A refused save (invalid content): says so and returns true. Minimizing or closing it would
 * hide text the server does not hold.
 */
function refusedSave(entry: ComposerEntry): boolean {
  if (entry.session.state.saveState !== 'failed') return false;
  toast.error('This draft isn’t saved', {
    id: `draft-save-${entry.session.id}`,
    description: `${entry.session.state.error ?? ''} Fix it or discard the draft.`,
  });
  return true;
}

/**
 * Minimizes a draft to its tray item (not one whose save was refused). An inline reply leaves
 * the reader for the tray too, and remembers where it was written.
 */
export function minimizeComposer(key: string) {
  const entry = entries.find((e) => e.key === key);
  if (!entry || refusedSave(entry)) return;
  if (entry.mode === 'inline') {
    void entry.session.flush().catch(() => {});
    const extra = overflow(
      entries.filter((e) => e.key !== key),
      1,
    );
    entries = entries
      .filter((e) => !extra.includes(e))
      .map((e) => (e.key === key ? { ...e, mode: 'minimized', home: 'inline' } : e));
    watchId(entry);
    emit();
    closeOverflow(extra);
    // Its Reply button went with it: focus lands on its pill once the tray shows it (or on
    // "+N" when the pill folded into it).
    focusWhenShown([
      `[data-tray-item="${CSS.escape(draftTrayKey(entry.session.id))}"]`,
      '[data-tray-item="tray-more"]',
    ]);
    return;
  }
  if (!shown(entry)) return;
  minimizeShown();
  emit();
  restoreFocus(entry);
}

/**
 * Focuses the first element `selectors` name once it renders (within about half a second); the
 * fallbacks only once the first has had its chance.
 */
function focusWhenShown(selectors: readonly string[], frames = 30) {
  const pick = frames > 0 ? selectors.slice(0, 1) : selectors;
  const target = pick
    .map((selector) => document.querySelector<HTMLElement>(selector))
    .find((element) => element !== null);
  if (target) target.focus({ preventScroll: true });
  else if (frames > 0) requestAnimationFrame(() => focusWhenShown(selectors, frames - 1));
}

/** The thread open in the reader, if any. */
function readerThread(): Id<'thr'> | undefined {
  const target = currentTriageTarget();
  return target?.scope === 'reader' ? target.openThreadId : undefined;
}

/**
 * Shows a minimized tray draft (minimizing the one on screen). A reply minimized from the reader
 * goes back under its thread when that thread is open there (in place of another inline reply,
 * which minimizes), else it opens as a panel.
 */
export function showComposer(key: string) {
  const entry = entries.find((e) => e.key === key);
  if (!entry || entry.mode === 'inline') return;
  if (shown(entry)) {
    emit();
    return;
  }
  if (entry.home === 'inline' && entry.threadId && entry.threadId === readerThread()) {
    const parked = entries.filter((e) => e.mode === 'inline');
    const extra = overflow(
      entries.filter((e) => e.key !== key),
      parked.length - 1,
    );
    entries = entries
      .filter((e) => !extra.includes(e))
      .map((e) => {
        if (e.key === key) return { ...e, mode: 'inline', opener: currentFocus() ?? e.opener };
        if (e.mode !== 'inline') return e;
        void e.session.flush().catch(() => {});
        watchId(e);
        return { ...e, mode: 'minimized', home: 'inline' };
      });
    unwatchId(key);
    emit();
    closeOverflow(extra);
    return;
  }
  minimizeShown();
  entries = entries.map((e) =>
    e.key === key ? { ...e, mode: shownMode(), opener: currentFocus() ?? e.opener } : e,
  );
  emit();
  panelOpened('compose');
}

/** Minimizes every tray draft on screen (another panel opened). */
function minimizeAll() {
  if (minimizeShown()) emit();
}

registerPanelOwner('compose', minimizeAll);

/** The tray draft on screen, if any. */
export function shownComposer(): ComposerEntry | undefined {
  return entries.find(shown);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'Try again.';
}

/**
 * Runs `open` with shortcuts paused, so keys typed before the composer appears neither run
 * triage actions nor get lost in the list; the composer's code loads meanwhile.
 */
async function opening<T>(open: () => Promise<T>): Promise<T> {
  const resume = engine.suspend();
  try {
    const [result] = await Promise.all([open(), preloadComposer().catch(() => undefined)]);
    return result;
  } finally {
    resume();
  }
}

/** The From the user last picked in a composer, kept per device for new mail. */
const LAST_FROM_KEY = 'cophrase.compose.last-from';

export function rememberFrom(from: LastFrom) {
  try {
    globalThis.localStorage?.setItem(LAST_FROM_KEY, JSON.stringify(from));
  } catch {
    // Storage full or blocked: new mail falls back to the default mailbox.
  }
}

/** New mail's From: the last pick while it still exists, else the server's default. */
function lastFrom(): LastFrom | null {
  let stored: string | null = null;
  try {
    stored = globalThis.localStorage?.getItem(LAST_FROM_KEY) ?? null;
  } catch {
    return null;
  }
  const store = existingMailStore();
  if (!store) return null;
  return newMailFrom(
    parseLastFrom(stored),
    [...store.mailboxes.state.values()],
    [...composeCollections().aliases.state.values()],
  );
}

/**
 * New mail in the peek panel; `to` prefills recipients ("Write to <contact>"). It goes from
 * `mailboxId` when given, else from the address last picked on this device.
 */
export async function openNewMessage(
  options: { to?: ComposeAddress[]; mailboxId?: Id<'mbx'> } = {},
) {
  const opener = currentFocus();
  const from = options.mailboxId ? null : lastFrom();
  const workspace = mailboxWorkspace(options.mailboxId ?? from?.mailboxId);
  try {
    const session = await opening(() =>
      DraftSession.create(
        {
          id: newId('drf'),
          kind: 'new',
          ...(options.mailboxId ? { mailboxId: options.mailboxId } : {}),
          ...(from ? { mailboxId: from.mailboxId, aliasId: from.aliasId } : {}),
          ...(options.to?.length ? { to: options.to } : {}),
        },
        sessionOptions(undefined, workspace),
      ),
    );
    if (workspace) draftOrgs.set(session.id, workspace);
    add({
      key: session.id,
      session,
      mode: shownMode(),
      threadId: undefined,
      focus: options.to?.length ? 'body' : 'to',
      opener,
    });
  } catch (error) {
    toast.error('Couldn’t start a new message', { description: errorText(error) });
  }
}

/** The message a reply or forward answers: the newest message that is not a draft. */
export function replyTarget(detail: ThreadDetail): Message | undefined {
  const messages = detail.messages.filter((m) => !m.draft);
  return messages.at(-1) ?? detail.messages.at(-1);
}

export async function threadDetail(threadId: Id<'thr'>): Promise<ThreadDetail> {
  return queryClient.fetchQuery({
    queryKey: ['mail', 'thread', threadId],
    queryFn: () => mailStore().mail.threads.get(threadId),
    staleTime: 30_000,
  });
}

/**
 * Reply, reply all or forward on a thread: inline in the reader when that thread is open there,
 * else in the peek panel.
 */
export async function openReply(
  kind: Exclude<DraftKind, 'new'>,
  threadId: Id<'thr'>,
  options: { inline: boolean },
) {
  // A reply of this kind already parked from this thread comes back instead of a second one.
  const parked = entries.find(
    (e) =>
      e.home === 'inline' &&
      e.threadId === threadId &&
      e.mode === 'minimized' &&
      e.session.state.draft.kind === kind,
  );
  if (parked) {
    showComposer(parked.key);
    return;
  }
  const opener = currentFocus();
  try {
    const session = await opening(async () => {
      const detail = await threadDetail(threadId);
      const parent = replyTarget(detail);
      if (!parent) throw new UserFacingError('This thread has no message to reply to.');
      // A reply is written in the thread's workspace.
      const workspace = existingMailStore()?.workspaces?.ofThread(threadId);
      const created = await DraftSession.create(
        { id: newId('drf'), kind, parentMessageId: parent.id },
        sessionOptions(parent.id, workspace),
      );
      if (workspace) draftOrgs.set(created.id, workspace);
      return created;
    });
    add({
      key: session.id,
      session,
      mode: options.inline ? 'inline' : shownMode(),
      threadId,
      focus: kind === 'forward' ? 'to' : 'body',
      opener,
    });
  } catch (error) {
    const label = kind === 'forward' ? 'forward' : 'reply';
    toast.error(`Couldn’t start the ${label}`, { description: errorText(error) });
  }
}

/**
 * Opens an existing draft (Drafts, Outbox, Scheduled, undo send, the tray) above the tray.
 * `organizationId` names its workspace when the page may not know the draft yet (several
 * workspaces), such as a draft from a workspace other than the one in view.
 */
export async function openDraft(id: Id<'drf'>, organizationId?: string) {
  const open = entries.find((e) => e.session.id === id);
  if (open) {
    if (open.mode === 'inline') emit();
    else showComposer(open.key);
    return;
  }
  if (organizationId && isMultiWorkspace() && !draftWorkspace(id))
    draftOrgs.set(id, organizationId);
  const opener = currentFocus();
  try {
    const session = await opening(() =>
      DraftSession.open(id, sessionOptions(undefined, draftWorkspace(id))),
    );
    add({
      key: session.id,
      session,
      mode: shownMode(),
      threadId: undefined,
      focus: 'body',
      opener,
    });
  } catch (error) {
    toast.error('Couldn’t open the draft', { description: errorText(error) });
  }
}

/** Removes a composer from the screen (its session decides whether to save). */
export function removeComposer(key: string) {
  const entry = entries.find((e) => e.key === key);
  entries = entries.filter((e) => e.key !== key);
  unwatchId(key);
  emit();
  if (entry && shown(entry)) restoreFocus(entry);
}

export function setComposerMode(key: string, mode: ComposerMode) {
  entries = entries.map((e) => (e.key === key ? { ...e, mode } : e));
  emit();
}

/** Nothing worth keeping: no recipients, subject, text or attachments. */
export function isEmptyDraft(session: DraftSession): boolean {
  const { fields, draft } = session.state;
  if (draft.kind !== 'new') return false;
  const text = serializeBody(fields.doc, fields.attachments).text.trim();
  return (
    fields.to.length + fields.cc.length + fields.bcc.length === 0 &&
    fields.subject.trim() === '' &&
    text === '' &&
    fields.attachments.length === 0
  );
}

/** Puts a composer back (a close or send that could not finish). */
function reinstate(entry: ComposerEntry) {
  entry.session.reopen();
  if (entries.some((e) => e.key === entry.key)) return;
  // One that was minimized (closed to make room in the tray) comes back as a tray item, not
  // over the draft on screen; its tray item says it isn't saved.
  if (entry.mode === 'minimized') {
    entries = [...entries, entry];
    watchId(entry);
    emit();
    return;
  }
  const mode = entry.mode === 'inline' ? shownMode() : entry.mode;
  minimizeShown();
  entries = [...entries, { ...entry, mode }];
  watchId(entry);
  emit();
  panelOpened('compose');
}

/**
 * Saves (or, when empty, discards) a composer that left the screen. A refused save brings it
 * back with the reason; a passing failure keeps retrying in the background.
 */
function finishClose(entry: ComposerEntry) {
  const { session } = entry;
  if (isEmptyDraft(session)) {
    void session.discard().catch(() => {});
    return;
  }
  closing.add(session);
  session
    .close()
    .then(() => closing.delete(session))
    .catch((error: unknown) => {
      if (session.state.saveState === 'retrying') {
        toast('Draft not saved yet', {
          id: `draft-save-${session.id}`,
          description: `${errorText(error)} It keeps trying.`,
        });
        const settle = session.subscribe(() => {
          if (session.state.saveState !== 'saved') return;
          settle();
          closing.delete(session);
          toast('Draft saved', { id: `draft-save-${session.id}` });
        });
        return;
      }
      closing.delete(session);
      toast.error('Draft not saved', {
        id: `draft-save-${session.id}`,
        description: errorText(error),
      });
      reinstate(entry);
    });
}

/** Closes a composer and saves (an empty new message is discarded instead). */
export function closeComposer(key: string) {
  const entry = entries.find((e) => e.key === key);
  if (!entry) return;
  // A refused save keeps the composer open: closing would hide text the server does not hold.
  if (refusedSave(entry)) {
    showComposer(key);
    return;
  }
  removeComposer(key);
  finishClose(entry);
}

/**
 * Access to these mailboxes went (a grant removed): their
 * drafts' composers close without saving (the server refuses them now), in any mode (panel,
 * full screen, minimized, inline reply), and leave the tray. A notice says why.
 */
export function closeComposersOfMailboxes(mailboxIds: ReadonlySet<string>) {
  const lost = entries.filter(
    (entry) =>
      mailboxIds.has(entry.session.state.fields.mailboxId) ||
      mailboxIds.has(entry.session.state.draft.mailboxId),
  );
  if (lost.length === 0) return;
  for (const entry of lost) {
    removeComposer(entry.key);
    entry.session.dispose();
    closing.delete(entry.session);
  }
  toast(lost.length === 1 ? 'A draft was closed' : `${lost.length} drafts were closed`, {
    id: 'drafts-access-removed',
    description: 'You no longer have access to the mailbox it was in.',
  });
}

/**
 * A workspace went (removed, left or deleted): its composers (drafts and inline replies) close
 * without saving, as for a lost mailbox.
 */
export function closeComposersOfWorkspace(organizationId: string) {
  const lost = entries.filter(
    (entry) =>
      draftOrgs.get(entry.session.id) === organizationId ||
      (entry.threadId !== undefined &&
        existingMailStore()?.workspaces?.ofThread(entry.threadId) === organizationId),
  );
  if (lost.length === 0) return;
  for (const entry of lost) {
    removeComposer(entry.key);
    entry.session.dispose();
    closing.delete(entry.session);
  }
  toast(lost.length === 1 ? 'A draft was closed' : `${lost.length} drafts were closed`, {
    id: 'drafts-access-removed',
    description: 'You’re no longer in the workspace it was in.',
  });
}

// ---- Discard ---------------------------------------------------------------------------------------

/** Discards waiting out their Undo, by draft id. */
const pendingDiscards = new Map<Id<'drf'>, ReturnType<typeof setTimeout>>();
const DISCARD_UNDO_MS = 6000;

/** Discards a composer's draft after a short Undo window. */
export function discardComposer(key: string) {
  const entry = entries.find((e) => e.key === key);
  if (!entry) return;
  const { session } = entry;
  removeComposer(key);
  if (isEmptyDraft(session)) {
    void session.discard().catch(() => {});
    return;
  }
  const id = session.id;
  const timer = setTimeout(() => {
    pendingDiscards.delete(id);
    session
      .discard()
      .catch((error: unknown) =>
        toast.error('Couldn’t discard the draft', { description: errorText(error) }),
      );
  }, DISCARD_UNDO_MS);
  pendingDiscards.set(id, timer);
  toast('Draft discarded', {
    id: `discard-${id}`,
    duration: DISCARD_UNDO_MS,
    action: {
      label: 'Undo',
      onClick: () => {
        clearTimeout(timer);
        pendingDiscards.delete(id);
        reinstate(entry);
      },
    },
  });
}

// ---- Undo send ------------------------------------------------------------------------------------

let undoRegistration: {
  draftId: Id<'drf'>;
  off: () => void;
  timer: ReturnType<typeof setTimeout>;
  unwatch: () => void;
} | null = null;

function clearUndo() {
  if (!undoRegistration) return;
  clearTimeout(undoRegistration.timer);
  undoRegistration.off();
  undoRegistration.unwatch();
  undoRegistration = null;
}

/** Unsends a queued draft and reopens it in the composer. */
export async function undoSend(draftId: Id<'drf'>) {
  if (undoRegistration?.draftId === draftId) clearUndo();
  toast('Undoing…', { id: `send-${draftId}`, duration: 4000 });
  try {
    const result = await unsendDraft(draftApi(draftId), draftId);
    if (result.outcome === 'unsent') {
      toast('Sending undone', { id: `send-${draftId}`, duration: 4000 });
      await openDraft(draftId);
    } else {
      if (result.state === 'failed') {
        // The send already failed: the draft is in the Outbox with the reason.
        toast('It couldn’t be sent', {
          id: `send-${draftId}`,
          duration: 8000,
          action: { label: 'Open', onClick: () => void openDraft(draftId) },
        });
        return;
      }
      toast(
        result.state === 'sent'
          ? 'Already sent'
          : result.state === 'sending'
            ? 'Too late to undo: it is being sent'
            : 'Too late to undo',
        { id: `send-${draftId}`, duration: 4000 },
      );
    }
  } catch (error) {
    toast.error('Couldn’t undo', { id: `send-${draftId}`, description: errorText(error) });
  }
}

/**
 * While a send's undo window lasts, `z` (the undo action, latest registration wins) unsends it,
 * until a newer action lands on the triage undo stack; then undo goes back to triage.
 */
function offerUndo(draftId: Id<'drf'>, until: number) {
  clearUndo();
  const off = engine.register('undo', () => void undoSend(draftId));
  const timer = setTimeout(clearUndo, Math.max(0, until - Date.now()));
  const triage = existingMailStore()?.triage;
  const depth = triage?.stack().length ?? 0;
  const unwatch =
    triage?.subscribe(() => {
      if (triage.stack().length > depth) clearUndo();
    }) ?? (() => {});
  undoRegistration = { draftId, off, timer, unwatch };
}

export interface SendOptions {
  sendAt?: Date;
  remindAt?: Date;
  /** Shown for a scheduled send ("Tue 8:00 AM"). */
  sendAtLabel?: string;
  /** Extra options of the send, by key (`mail.draft.send`'s `options`). */
  options?: SendDraftPayload['options'];
}

function sentToast(draftId: Id<'drf'>, sendAt: string, scheduled: boolean, label?: string) {
  const until = Date.parse(sendAt);
  if (scheduled) {
    toast(`Scheduled for ${label ?? new Date(until).toLocaleString()}`, {
      id: `send-${draftId}`,
      duration: 8000,
      action: { label: 'Undo', onClick: () => void undoSend(draftId) },
    });
    offerUndo(draftId, Date.now() + 8000);
    return;
  }
  const window = Math.max(0, until - Date.now());
  toast(window > 0 ? 'Sending… Undo with Z' : 'Sending…', {
    id: `send-${draftId}`,
    duration: Math.max(2000, window),
    ...(window > 0 ? { action: { label: 'Undo', onClick: () => void undoSend(draftId) } } : {}),
  });
  if (window > 0) offerUndo(draftId, until);
}

/** The "Not sent" toast of a send that did not go out, in place of its "Sending…" toast. */
export function notSentToast(draftId: Id<'drf'>, description: string) {
  toast.error('Not sent', { id: `send-${draftId}`, description, duration: 8000 });
}

/**
 * Sends a composer's draft: the composer closes and the toast shows at once; the draft saves
 * and queues. A refusal reopens it with the reason; a lost response is checked against the draft.
 */
export async function sendComposer(key: string, options: SendOptions = {}) {
  const entry = entries.find((e) => e.key === key);
  if (!entry) return;
  const { session } = entry;
  const draftId = session.id;
  removeComposer(key);
  const scheduled = options.sendAt !== undefined;
  toast(scheduled ? 'Scheduling…' : 'Sending…', { id: `send-${draftId}`, duration: 10_000 });
  try {
    const result = await session.send({
      ...(options.sendAt ? { sendAt: options.sendAt.toISOString() } : {}),
      ...(options.remindAt ? { remind: { at: options.remindAt.toISOString() } } : {}),
      ...(options.options ? { options: options.options } : {}),
    });
    reminders.delete(result.draftId);
    sentToast(result.draftId, result.sendAt, result.scheduled, options.sendAtLabel);
  } catch (error) {
    // The send may have been queued though its answer was lost: ask the draft.
    if (isLostResponse(error)) {
      const queued = await fetchDraft(draftApi(session.id), session.id).then(
        (detail) =>
          detail.draft.state === 'queued' || detail.draft.state === 'sending' ? detail.draft : null,
        () => null,
      );
      if (queued) {
        session.dispose();
        sentToast(queued.id, queued.sendAt ?? new Date().toISOString(), queued.scheduled);
        return;
      }
    }
    // Edited elsewhere: the composer comes back saying so at its top, so no toast repeats it. An
    // extension that shows the refusal itself also takes the place of the toast.
    if (session.state.editedElsewhere || composerSendRefused(draftId, error))
      toast.dismiss(`send-${draftId}`);
    else notSentToast(draftId, errorText(error));
    // Back in the composer with everything kept.
    reinstate(entry);
  }
}

// ---- Reminders --------------------------------------------------------------------------------------

/**
 * "Remind me if no reply" chosen in a composer, by draft, until the send carries it (drafts have
 * no reminder field before sending, so it lasts while this page is open).
 */
const reminders = new Map<Id<'drf'>, Date>();

export function draftReminder(id: Id<'drf'>, fallback: string | null): Date | null {
  return reminders.get(id) ?? (fallback ? new Date(fallback) : null);
}

export function setDraftReminder(id: Id<'drf'>, at: Date | null) {
  if (at) reminders.set(id, at);
  else reminders.delete(id);
}

export const COMPOSE_DEFAULTS = defaultUserSetting('compose');

// ---- Moving a draft to another workspace -----------------------------------------------------------

/**
 * From switched to an address in another workspace: a draft lives in one workspace, so it moves
 * there. A new draft is made in the target workspace with the same recipients, subject, body and
 * attachments (re-uploaded there), and the old draft is discarded. A reply becomes new mail (its
 * thread belongs to the other workspace).
 */
export async function moveComposerToWorkspace(
  key: string,
  target: { mailboxId: Id<'mbx'>; aliasId: Id<'sas'> | null; signatureId: Id<'sig'> | null },
): Promise<void> {
  const entry = entries.find((e) => e.key === key);
  // One move at a time per composer: a second From change waits for the first to land.
  if (!entry || moving.has(key)) return;
  moving.add(key);
  const old = entry.session;
  const fromOrg = draftWorkspace(old.id);
  const toOrg = mailboxWorkspace(target.mailboxId);
  const api = apiFor(toOrg);
  let session: DraftSession | undefined;
  try {
    await old.flush();
    const copies = new Map<string, DraftAttachment>();
    const copy = async (attachment: DraftAttachment) => {
      const response = await fetch(ownedBlobUrl(attachment.blobId, fromOrg), {
        credentials: 'include',
      });
      if (!response.ok) throw new UserFacingError(`Couldn’t copy ${attachment.filename}.`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      const blob = await uploadBlob(api, {
        bytes,
        filename: attachment.filename,
        mimeType: attachment.mimeType,
      });
      copies.set(attachment.blobId, { ...attachment, blobId: blob.blobId });
    };
    await Promise.all(old.state.fields.attachments.map(copy));
    // A body without an editor document (an adopted provider draft) keeps its stored HTML.
    const storedHtml = old.state.storedHtml;
    const serialize: DraftSessionOptions['serialize'] = (doc, attachments) =>
      doc || !storedHtml
        ? serializeBody(doc, attachments)
        : { html: storedHtml, text: htmlText(storedHtml) };
    session = await DraftSession.create(
      {
        id: newId('drf'),
        kind: 'new',
        mailboxId: target.mailboxId,
        ...(target.aliasId ? { aliasId: target.aliasId } : {}),
      },
      { ...sessionOptions(undefined, toOrg), serialize },
    );
    if (toOrg) draftOrgs.set(session.id, toOrg);
    // Edits made while copying count: read the fields now, copying any attachment added since.
    await Promise.all(old.state.fields.attachments.filter((a) => !copies.has(a.blobId)).map(copy));
    const fields = old.state.fields;
    let doc = fields.doc;
    if (doc && copies.size > 0) {
      // Inline images name their blob in the body: point them at the copies.
      let text = JSON.stringify(doc);
      for (const [before, after] of copies) {
        text = text
          .replaceAll(ownedBlobUrl(before, fromOrg), ownedBlobUrl(after.blobId, toOrg))
          .replaceAll(before, after.blobId);
      }
      doc = JSON.parse(text) as Record<string, unknown>;
    }
    session.edit({
      to: fields.to,
      cc: fields.cc,
      bcc: fields.bcc,
      subject: fields.subject,
      doc,
      attachments: fields.attachments.map((a) => copies.get(a.blobId) ?? a),
      signatureId: target.signatureId,
      quoteMode: fields.quoteMode,
    });
    await session.flush();
    // The follow-up reminder chosen in the composer goes along.
    const reminder = draftReminder(old.id, old.state.draft.remindAt);
    if (reminder) setDraftReminder(session.id, reminder);
    removeComposer(key);
    add({ ...entry, key: session.id, session, threadId: undefined });
    session = undefined;
    try {
      await old.discard();
    } catch (error) {
      toast.error('The draft moved, but its old copy is still there', {
        description: `Delete it from Drafts in the other workspace. ${errorText(error)}`,
      });
    }
  } catch (error) {
    // Nothing half-made stays behind: the new copy goes, the original stays open.
    if (session) await session.discard().catch(() => {});
    toast.error('Couldn’t move the draft', { description: errorText(error) });
  } finally {
    moving.delete(key);
  }
}

/** Composers whose draft is moving to another workspace. */
const moving = new Set<string>();

/** Plain text of stored HTML (for a body without an editor document). */
function htmlText(html: string): string {
  if (typeof DOMParser === 'undefined') return html.replace(/<[^>]*>/g, ' ');
  return new DOMParser().parseFromString(html, 'text/html').body.textContent ?? '';
}
