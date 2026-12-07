// SPDX-License-Identifier: AGPL-3.0-only

import {
  createNotificationsCollection,
  createTriage,
  createTriageOutbox,
  ownUserScopes,
  SystemLabels,
  createLabelCollection,
  createMailApi,
  createMailboxCollection,
  createMailboxPreferenceCollection,
  createThreadStateCollection,
  createThreadWindows,
  createViewCollection,
  mailboxScopes,
  userScopes,
  type LabelCollection,
  type MailApi,
  type NotificationsCollection,
  type Triage,
  type TriageOutbox,
  type MailboxCollection,
  type MailboxPreferenceCollection,
  type ThreadStateCollection,
  type ThreadWindows,
  type UserSettingsStore,
  type ViewCollection,
  type ViewContext,
} from '@cophrase/client';
import { checkpoint } from '@cophrase/contracts';
import { serverConnection } from '../api.ts';
import { triageFeedback } from './triage-feedback.ts';
import { settingsStore } from '../settings.ts';
import { apiFor, isMultiWorkspace, workspaceSet } from '../workspace/set.ts';
import { createMergedMailStore, type MergedMailWorkspaces } from './merged-store.ts';
import { mailboxDuplicates, onDuplicateInputsChange, setMailViewer } from './duplicates.ts';

export interface MailStore {
  mail: MailApi;
  mailboxes: MailboxCollection;
  preferences: MailboxPreferenceCollection;
  labels: LabelCollection;
  /** Saved views, built-in presets included. */
  views: ViewCollection;
  /** Per-thread state (snooze, done, screening, check-in hold). */
  threadStates: ThreadStateCollection;
  threads: ThreadWindows;
  /** Pending triage commands, shown over the thread lists. */
  outbox: TriageOutbox;
  triage: Triage;
  /** System labels per mailbox (cached until labels or mailboxes change). */
  systemLabels: () => SystemLabels;
  /** The user's notifications (write-back failures reach triage through these). */
  notifications: NotificationsCollection;
  /** The current check-in checkpoint (null when check-ins are off). */
  checkpoint(): Date | null;
  /** Re-snapshot mailboxes, labels and preferences (after linking or removing one). */
  resync(): Promise<void>;
  /** Blob server path → loadable URL. */
  blobUrl: (path: string) => string;
  /** CSP sources for images inside message bodies (the blob URL origin or scheme). */
  imageSources: readonly string[];
  /**
   * Several workspaces (multi mode): which workspace owns a mailbox, thread or message, and each
   * workspace's own collections. Absent with one workspace.
   */
  workspaces?: MergedMailWorkspaces;
}

let store: MailStore | undefined;

/**
 * Shows each `write_failed` notification that arrives while the page is open, once, and drops
 * its command's overlay (the server has reverted the change; the feed brings the rows back).
 */
export function watchWriteFailures(notifications: NotificationsCollection, outbox: TriageOutbox) {
  const seen = new Set<string>();
  let primed = false;
  const check = () => {
    if (!notifications.utils.status.get().ready) return;
    for (const row of notifications.state.values()) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      if (!primed || row.dismissedAt !== null || row.data.kind !== 'write_failed') continue;
      outbox.fail(row.data.commandId);
      triageFeedback.writeFailed(row.data);
    }
    primed = true;
  };
  notifications.subscribeChanges(check);
  notifications.utils.status.subscribe(check);
  check();
}

export function waitForReady(collection: MailboxCollection): Promise<string> {
  return new Promise((resolve) => {
    const check = () => {
      const status = collection.utils.status.get();
      if (!status.ready) return false;
      resolve(status.observedSeq);
      return true;
    };
    if (check()) return;
    const unsubscribe = collection.utils.status.subscribe(() => {
      if (check()) unsubscribe();
    });
  });
}

/**
 * Mailboxes in "All inboxes" and the other unified lists: those included, one per account. The
 * same account reachable through two mailboxes (two workspaces, or yours and a delegated one of
 * someone else's) shows only through the winner (`findDuplicates`).
 */
export function unifiedIds(store: Pick<MailStore, 'mailboxes' | 'preferences'>): Set<string> {
  const included = [...store.mailboxes.state.values()].filter(
    (mailbox) =>
      mailbox.status !== 'removing' &&
      store.preferences.state.get(mailbox.id)?.includeInUnified !== false,
  );
  const { losers } = mailboxDuplicates(included);
  return new Set(included.filter((mailbox) => !losers.has(mailbox.id)).map((m) => m.id));
}

/** The mail store if a screen has already created it (for checks that should not create it). */
export function existingMailStore(): MailStore | undefined {
  return store;
}

/**
 * The mail collections for this page, created on first use and kept for its lifetime. With
 * several workspaces (multi mode) every workspace's mail, merged.
 */
export function mailStore(): MailStore {
  if (store) return store;
  store = isMultiWorkspace() ? createMergedMailStore() : createSingleMailStore();
  return store;
}

/** One workspace's mail over the shared client (no workspace header), as before workspaces. */
function createSingleMailStore(): MailStore {
  const { api, transport } = serverConnection();
  const session = () => api.session.get();
  const mailboxes = createMailboxCollection(api, async () => mailboxScopes(await session()), {
    gcTime: 0,
  });
  const labels = createLabelCollection(api, async () => mailboxScopes(await session()), {
    gcTime: 0,
  });
  const preferences = createMailboxPreferenceCollection(
    api,
    async () => userScopes(await session()),
    { gcTime: 0 },
  );
  const views = createViewCollection(api, async () => userScopes(await session()), {
    gcTime: 0,
  });
  const threadStates = createThreadStateCollection(api, async () => userScopes(await session()), {
    gcTime: 0,
  });
  // Eager collections sync for the page's lifetime, whether or not a view is mounted.
  void mailboxes.preload();
  void labels.preload();
  void preferences.preload();
  void views.preload();
  void threadStates.preload();

  let settings: UserSettingsStore | undefined;
  const currentCheckpoint = (): Date | null => {
    if (!settings?.isReady()) return null;
    const home = settings.get('home');
    return checkpoint(new Date(), {
      enabled: home.checkIns.enabled,
      times: home.checkIns.times,
      timeZone: home.checkIns.timeZone,
      manualCheckInAt: home.manualCheckInAt,
    });
  };

  const viewContext = (): ViewContext | undefined => {
    if (!labels.utils.status.get().ready || !mailboxes.utils.status.get().ready) return undefined;
    const readable = new Set<string>();
    for (const mailbox of mailboxes.state.values()) {
      if (mailbox.status !== 'removing') readable.add(mailbox.id);
    }
    const ready = settings?.isReady() === true;
    return {
      labels: labels.state,
      unifiedMailboxIds: unifiedIds({ mailboxes, preferences }),
      readableMailboxIds: readable,
      ...(views.utils.status.get().ready ? { views: views.state } : {}),
      ...(ready ? { splits: settings!.get('layout').splits } : {}),
      ...(ready && threadStates.utils.status.get().ready
        ? {
            hold: {
              checkpoint: currentCheckpoint(),
              states: threadStates.state,
              preview: settings!.get('home').preview,
            },
          }
        : {}),
    };
  };
  let system: SystemLabels | undefined;
  const systemLabels = () =>
    (system ??= new SystemLabels({ labels: labels.state, mailboxes: mailboxes.state }));
  labels.subscribeChanges(() => (system = undefined));
  mailboxes.subscribeChanges(() => (system = undefined));

  // The outbox and the windows refer to each other: the windows show rows through the
  // overlay, and the outbox confirms commands by the windows' feed position.
  const late: { threads?: ThreadWindows } = {};
  const outbox = createTriageOutbox({
    api,
    feed: {
      cursor: () => late.threads?.feedCursor(),
      subscribe: (listener) => late.threads?.subscribeFeed(listener) ?? (() => {}),
      pull: () => late.threads?.pull() ?? Promise.resolve(),
    },
    onOverlayChange: (rows, change) =>
      late.threads ? late.threads.overlayChanged(rows, change) : change(),
    // Thread-state changes (done, snooze) confirm once the state collection has read their seq.
    stateFeed: {
      cursor: () => threadStates.utils.status.get().observedSeq,
      subscribe: (listener) => {
        let seen = threadStates.utils.status.get().observedSeq;
        return threadStates.utils.status.subscribe(() => {
          const now = threadStates.utils.status.get().observedSeq;
          if (now === seen) return;
          seen = now;
          listener();
        });
      },
      pull: () => threadStates.utils.pull(),
    },
  });
  const threads = createThreadWindows({
    api,
    initialCursor: () => waitForReady(mailboxes),
    viewContext,
    overlay: outbox,
  });
  late.threads = threads;
  const triage = createTriage({
    outbox,
    system: systemLabels,
    stateOf: (threadId) => outbox.applyState(threadId, threadStates.state.get(threadId)),
  });
  const notifications = createNotificationsCollection(
    api,
    async () => ownUserScopes(await session()),
    { id: 'triage-notifications', gcTime: 0 },
  );
  void notifications.preload();
  watchWriteFailures(notifications, outbox);
  // Leaving with changes not yet sent would lose them (the outbox is in memory).
  if (typeof window !== 'undefined')
    window.addEventListener('beforeunload', (event) => {
      if (outbox.unsentKey() === '') return;
      event.preventDefault();
      event.returnValue = '';
    });

  // Unified lists depend on which mailboxes are included; rebuild them when that changes.
  let lastUnified = '';
  const checkUnified = () => {
    const key = [...unifiedIds({ mailboxes, preferences })].sort().join(',');
    if (lastUnified && key !== lastUnified) threads.invalidate();
    lastUnified = key;
  };
  mailboxes.subscribeChanges(checkUnified);
  preferences.subscribeChanges(checkUnified);
  onDuplicateInputsChange(checkUnified);
  void session().then((current) => setMailViewer(current.user.id));

  // Views, splits and the check-in hold decide membership too: a new checkpoint or a changed
  // view rebuilds the lists; thread-state changes (a hold set by sync) reconcile them.
  let lastShape = '';
  const checkShape = () => {
    const layout = settings?.isReady() ? settings.get('layout').splits.join(',') : '';
    const shape = [
      currentCheckpoint()?.getTime() ?? '-',
      layout,
      settings?.isReady() ? settings.get('home').preview : '',
      [...views.state.values()].map((view) => `${view.id}:${view.revision}`).join(','),
    ].join('|');
    if (lastShape && shape !== lastShape) threads.invalidate();
    lastShape = shape;
  };
  views.subscribeChanges(checkShape);
  threadStates.subscribeChanges(() => threads.reconcile());
  void session().then((current) => {
    settings = settingsStore(current.user.id);
    settings.subscribe(checkShape);
    checkShape();
  });
  // Check-ins pass with time: look for a new checkpoint every 15 seconds.
  setInterval(checkShape, 15_000);

  // A collection with no mailboxes has no scopes to follow, so it cannot see a mailbox
  // linked elsewhere; while there are none, re-snapshot on change events (throttled).
  let lastProbe = 0;
  transport.subscribe((event) => {
    if (event.type !== 'changes' || mailboxes.size > 0) return;
    const now = Date.now();
    if (now - lastProbe < 2000) return;
    lastProbe = now;
    void store?.resync();
  });

  const imageSources = blobImageSources((path) => transport.blobUrl(path));

  const single: MailStore = {
    mail: createMailApi(api),
    mailboxes,
    preferences,
    labels,
    views,
    threadStates,
    threads,
    outbox,
    triage,
    systemLabels,
    notifications,
    checkpoint: currentCheckpoint,
    async resync() {
      await Promise.all([
        mailboxes.utils.resync(),
        labels.utils.resync(),
        preferences.utils.resync(),
        views.utils.resync(),
      ]);
    },
    blobUrl: (path) => transport.blobUrl(path),
    imageSources,
  };
  return single;
}

/** CSP sources for images in message bodies: the blob URL origin (or scheme) of a transport. */
export function blobImageSources(blobUrl: (path: string) => string): string[] {
  const probe = blobUrl('/v1/mail/blobs/probe');
  try {
    const url = new URL(probe);
    return url.protocol === 'http:' || url.protocol === 'https:' ? [url.origin] : [url.protocol];
  } catch {
    return [];
  }
}

/**
 * The preferences collection a mailbox's preference is written to: with several workspaces its
 * own workspace's (the merged one only reads).
 */
export function mailboxPreferences(mailboxId: string): MailboxPreferenceCollection {
  const store = mailStore();
  const owner = store.workspaces?.ofMailbox(mailboxId);
  return (owner ? store.workspaces?.mail(owner)?.preferences : undefined) ?? store.preferences;
}

/** The views collection views are written to: with several workspaces the home's. */
export function writableViews(): ViewCollection {
  const store = mailStore();
  if (!store.workspaces) return store.views;
  for (const entry of workspaceSet().entries()) {
    if (!entry.home) continue;
    const views = store.workspaces.mail(entry.organizationId)?.views;
    if (views) return views;
  }
  return store.views;
}

/** The client acting in a thread's workspace (the shared one with one workspace). */
export function apiForThread(threadId: string) {
  return apiFor(existingMailStore()?.workspaces?.ofThread(threadId));
}

/** The client acting in a message's workspace (the shared one with one workspace). */
export function apiForMessage(messageId: string) {
  return apiFor(existingMailStore()?.workspaces?.registry.message(messageId));
}
