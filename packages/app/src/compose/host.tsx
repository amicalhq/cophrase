// SPDX-License-Identifier: AGPL-3.0-only

// Compose wiring for the shell: compose, reply, reply all and forward from anywhere (keys,
// palette, buttons), the tray draft on screen (a panel above its tray item, or full screen), Drafts/Outbox/Scheduled navigation, and
// "Write to <contact>" palette entries.
import { draftListOf } from '@cophrase/client';
import { defaultUserSetting, type ContactSuggestion, type DraftKind } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { Button, Skeleton, TrayPanel } from '@cophrase/ui';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { lazy, Suspense, useEffect, useLayoutEffect, useState, type ComponentType } from 'react';
import { suggestContactsAcross } from './contacts.ts';
import { useServer } from '../data.ts';
import { currentTriageTarget, useShortcutAction, useShortcutHint } from '../keyboard/engine.ts';
import { useMailboxes } from '../mail/hooks.ts';
import { useUserSetting } from '../settings.ts';
import { setKeepClear } from '../tray/panels.ts';
import { draftTrayKey } from '../tray/keys.ts';
import {
  composeCollections,
  openNewMessage,
  openReply,
  preloadComposer,
  useComposers,
  type ComposerEntry,
} from './store.ts';

type ComposerComponent = ComponentType<{ entry: ComposerEntry }>;

/**
 * The composer's code once it has loaded. `lazy` suspends on its first render even when the
 * chunk is already in memory, and React then holds the fallback for a few hundred milliseconds,
 * so an opened panel would wait (or sit empty): once loaded, the composer renders directly.
 */
let loadedComposer: ComposerComponent | undefined;

function loadComposer() {
  return preloadComposer().then((m) => {
    loadedComposer = m.Composer;
    return { default: m.Composer };
  });
}

/** The composer and its editor load on demand: while idle after start, or when a draft opens. */
const LazyComposer = lazy(loadComposer);

function usePreloadComposer(enabled: boolean) {
  useEffect(() => {
    if (!enabled || loadedComposer) return;
    const run = () => void loadComposer().catch(() => {});
    if (typeof requestIdleCallback === 'function') {
      const id = requestIdleCallback(run, { timeout: 4000 });
      return () => cancelIdleCallback(id);
    }
    const timer = setTimeout(run, 1500);
    return () => clearTimeout(timer);
  }, [enabled]);
}

/** The composer's layout while its code loads: header, field rows, text lines, footer. */
function ComposerSkeleton({ inline }: { inline: boolean }) {
  return (
    <div
      aria-busy
      aria-label="Loading the composer"
      data-testid="composer-skeleton"
      className={
        inline
          ? 'mb-2 flex h-64 flex-col rounded-xl border border-border bg-panel'
          : 'flex size-full flex-col'
      }
    >
      <div className="flex h-10 items-center px-4">
        <Skeleton className="h-3.5 w-28" />
      </div>
      <div className="flex flex-col gap-3 px-4 pt-2">
        <div className="flex items-center gap-2">
          <Skeleton className="h-3 w-10" />
          <Skeleton className="h-3 w-40" />
        </div>
        <div className="flex items-center gap-2">
          <Skeleton className="h-3 w-10" />
          <Skeleton className="h-3 w-56" />
        </div>
      </div>
      <div className="flex flex-1 flex-col gap-2 px-4 pt-6">
        <Skeleton className="h-3 w-3/4" />
        <Skeleton className="h-3 w-1/2" />
      </div>
      <div className="flex items-center gap-2 px-3 pt-1.5 pb-2.5">
        <Skeleton className="h-7 w-20 rounded-md" />
        <Skeleton className="size-6 rounded-md" />
        <Skeleton className="size-6 rounded-md" />
      </div>
    </div>
  );
}

/**
 * The composer, directly when its code is loaded, else lazily behind a skeleton. Decided once per
 * mount, so the code arriving never remounts a composer that is already on screen.
 */
function Composer({ entry }: { entry: ComposerEntry }) {
  const [Loaded] = useState(() => loadedComposer);
  if (Loaded) return <Loaded entry={entry} />;
  return (
    <Suspense fallback={<ComposerSkeleton inline={entry.mode === 'inline'} />}>
      <LazyComposer entry={entry} />
    </Suspense>
  );
}

const COMPOSE_DEFAULTS = defaultUserSetting('compose');

/** The thread a reply targets: the one open in the reader, else the one under the cursor. */
function replyThread(): { threadId: Id<'thr'>; inline: boolean } | undefined {
  const target = currentTriageTarget();
  if (!target) return undefined;
  const threadId = target.openThreadId ?? target.threadIds[0];
  if (!threadId) return undefined;
  return { threadId, inline: target.openThreadId === threadId && target.scope === 'reader' };
}

function useReplyAction(
  actionId: 'thread.reply' | 'thread.reply_all' | 'thread.forward',
  kind: () => Exclude<DraftKind, 'new'>,
) {
  useShortcutAction(
    actionId,
    () => {
      const target = replyThread();
      if (target) void openReply(kind(), target.threadId, { inline: target.inline });
    },
    { enabled: () => replyThread() !== undefined },
  );
}

/** Keeps toasts off a full-screen composer's toolbar. */
function useFullscreenToolbarClear(entry: ComposerEntry | undefined) {
  const key = entry?.mode === 'fullscreen' ? entry.key : null;
  useLayoutEffect(() => {
    if (!key) return;
    let frame = 0;
    let observer: ResizeObserver | undefined;
    const measure = () => {
      const footer = document.querySelector(
        `[data-composer-key="${CSS.escape(key)}"] [data-slot="composer-footer"]`,
      );
      if (!footer) {
        // The composer's code is still loading.
        frame = requestAnimationFrame(measure);
        return;
      }
      setKeepClear('composer-toolbar', footer.getBoundingClientRect());
      if (!observer) {
        observer = new ResizeObserver(measure);
        observer.observe(footer);
        observer.observe(document.documentElement);
      }
    };
    measure();
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      setKeepClear('composer-toolbar', null);
    };
  }, [key]);
}

/** Starts compose for the shell; renders the tray draft on screen (panel or full screen). */
export function ComposeHost() {
  const server = useServer();
  const { entries } = useMailboxes();
  const ready = server.state === 'ready' && server.mail && entries.length > 0;
  const navigate = useNavigate();
  const composers = useComposers();
  const defaultReply = useUserSetting('compose', COMPOSE_DEFAULTS).value.defaultReply;

  useShortcutAction('compose.new', () => void openNewMessage(), { when: ready });
  useReplyAction('thread.reply', () => (defaultReply === 'reply_all' ? 'reply_all' : 'reply'));
  useReplyAction('thread.reply_all', () => 'reply_all');
  useReplyAction('thread.forward', () => 'forward');
  useShortcutAction('nav.drafts', () => void navigate({ to: '/drafts' }), { when: ready });
  useShortcutAction('nav.outbox', () => void navigate({ to: '/outbox' }), { when: ready });
  useShortcutAction('nav.scheduled', () => void navigate({ to: '/scheduled' }), { when: ready });

  usePreloadComposer(Boolean(ready));
  if (ready) composeCollections();
  const onScreen = composers.find((c) => c.mode === 'panel' || c.mode === 'fullscreen');
  useFullscreenToolbarClear(onScreen);
  if (!onScreen) return null;
  // One container for both: switching between panel and full screen keeps the composer
  // mounted (editor history, selection, an open picker, uploads under way). Its content shows
  // with the panel (the code is loaded before a draft opens), or a skeleton of its layout.
  return (
    <TrayPanel
      key={onScreen.key}
      anchor={draftTrayKey(onScreen.session.id)}
      align="end"
      size="compose"
      fullscreen={onScreen.mode === 'fullscreen'}
      data-testid="compose-panel"
      onRectChange={(rect) => setKeepClear('compose-panel', rect)}
    >
      <Composer entry={onScreen} />
    </TrayPanel>
  );
}

/** The inline reply for a thread open in the reader, if one is open. */
export function InlineComposer({ threadId }: { threadId: Id<'thr'> }) {
  const composers = useComposers();
  const entry = composers.find((c) => c.mode === 'inline' && c.threadId === threadId);
  return entry ? <Composer key={entry.key} entry={entry} /> : null;
}

/** Reply, Reply all and Forward under a thread in the reader (hidden while replying inline). */
export function ReplyBar({ threadId }: { threadId: Id<'thr'> }) {
  const composers = useComposers();
  const replyHint = useShortcutHint('thread.reply');
  const allHint = useShortcutHint('thread.reply_all');
  const forwardHint = useShortcutHint('thread.forward');
  if (composers.some((c) => c.mode === 'inline' && c.threadId === threadId)) return null;
  const button = (
    kind: Exclude<DraftKind, 'new'>,
    label: string,
    hint: ReturnType<typeof useShortcutHint>,
  ) => (
    <Button
      size="sm"
      variant="outline"
      onClick={() => void openReply(kind, threadId, { inline: true })}
      title={hint ? `${label} (${hint.label})` : label}
    >
      {label}
    </Button>
  );
  return (
    <div className="flex gap-2 px-4 pb-10 sm:px-8" data-testid="reply-bar">
      {button('reply', 'Reply', replyHint)}
      {button('reply_all', 'Reply all', allHint)}
      {button('forward', 'Forward', forwardHint)}
    </div>
  );
}

/** Drafts in the Outbox (queued in the undo window, sending, failed), for the sidebar badge. */
export function useOutboxCount(enabled: boolean): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const { drafts } = composeCollections();
    const update = () =>
      setCount([...drafts.state.values()].filter((d) => draftListOf(d) === 'outbox').length);
    update();
    const subscription = drafts.subscribeChanges(update);
    return () => subscription.unsubscribe();
  }, [enabled]);
  return count;
}

/** Contact suggestions for "Write to <contact>" palette entries. */
export function useContactSuggestions(query: string, enabled: boolean): ContactSuggestion[] {
  const q = query.trim();
  const result = useQuery({
    queryKey: ['compose', 'palette-contacts', q],
    queryFn: () => suggestContactsAcross(q, 5),
    enabled: enabled && q.length >= 2,
    staleTime: 30_000,
  });
  return result.data ?? [];
}

export { openNewMessage };
