// SPDX-License-Identifier: AGPL-3.0-only

// Browser notifications for a web tab. Of the tabs open, the one holding the `cophrase-notifier`
// Web Lock offers rows, and it claims only while focused; claims are immediate, so a focused tab
// beats the desktop app (which waits 2 s). The desktop renderer never runs this: there the main
// process notifies, also with every window closed.
import {
  claimNotifications,
  createNotificationsCollection,
  Notifier,
  ownUserScopes,
  parseDockTarget,
  parseEventTarget,
  type ApiClient,
} from '@cophrase/client';
import { defaultUserSetting } from '@cophrase/contracts';
import { useLiveQuery } from '@tanstack/react-db';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useMemo, useRef } from 'react';
import { aiDock } from '../ai/store.ts';
import { noteBriefWorkspace } from '../ai/briefs/workspace.ts';
import { noteEventWorkspace } from '../calendar/store.ts';
import { serverConnection } from '../api.ts';
import { existingMailStore } from '../mail/store.ts';
import { useUserSetting } from '../settings.ts';
import { extensionTexts } from '../extension/install.ts';
import { useWorkspaceEntries } from '../workspace/set.ts';

const LOCK = 'cophrase-notifier';
const DEVICE_KEY = 'cophrase.notifier.device';
const DEFAULTS = defaultUserSetting('notifications');

type Navigate = ReturnType<typeof useNavigate>;

/**
 * Opens the calendar on the instance a reminder is about: `/calendar?event=<instanceKey>&date=
 * <YYYY-MM-DD>` (`event` is the instance to select, `date` the day to open, in the user's
 * calendar time zone). The route belongs to the calendar screens, so it is addressed by path.
 */
export function openEvent(
  navigate: Navigate,
  target: { instanceKey: string; date: string },
  organizationId?: string,
) {
  // Several workspaces: the event's detail is read in the workspace the notification names.
  noteEventWorkspace(target.instanceKey, organizationId);
  void navigate({
    to: '/calendar',
    search: { event: target.instanceKey, date: target.date } as never,
  });
}

/**
 * Opens a thread a notification is about, in its workspace (several workspaces: the
 * notification says which, so the reader asks that workspace first).
 */
export function openThreadIn(navigate: Navigate, threadId: string, organizationId?: string) {
  if (organizationId && /^org_[0-9a-z]{26}$/.test(organizationId))
    existingMailStore()?.workspaces?.registry.recordThreads(organizationId as never, [
      { id: threadId as never },
    ]);
  void navigate({ to: '/', search: { thread: threadId as never } });
}

/**
 * Opens Briefs on the brief a notification is about: `/briefs?brief=<id>` (several workspaces:
 * in the workspace the notification names).
 */
export function openBrief(navigate: Navigate, briefId: string, organizationId?: string) {
  noteBriefWorkspace(briefId, organizationId);
  void navigate({ to: '/briefs', search: { brief: briefId } as never } as never);
}

/** A stable id for this browser profile (not a user identifier). */
export function webDeviceId(): string {
  try {
    const stored = localStorage.getItem(DEVICE_KEY);
    if (stored && /^[A-Za-z0-9_-]{8,64}$/.test(stored)) return stored;
    const id = `web-${crypto.randomUUID().replaceAll('-', '')}`;
    localStorage.setItem(DEVICE_KEY, id);
    return id;
  } catch {
    return `web-${crypto.randomUUID().replaceAll('-', '')}`;
  }
}

function isDesktop(): boolean {
  return typeof (window as { cophraseDesktop?: unknown }).cophraseDesktop === 'object';
}

function supported(): boolean {
  return typeof window !== 'undefined' && 'Notification' in window && !isDesktop();
}

/** Asks the browser for permission (from a click in settings). */
export async function requestBrowserNotifications(): Promise<
  NotificationPermission | 'unsupported'
> {
  if (!supported()) return 'unsupported';
  return Notification.requestPermission();
}

export function browserNotificationPermission(): NotificationPermission | 'unsupported' {
  return supported() ? Notification.permission : 'unsupported';
}

function useHoldsLock(): React.RefObject<boolean> {
  const held = useRef(false);
  useEffect(() => {
    if (!navigator.locks) {
      held.current = true;
      return;
    }
    const controller = new AbortController();
    navigator.locks
      .request(LOCK, { signal: controller.signal }, () => {
        held.current = true;
        // Held until this tab goes away.
        return new Promise<void>((resolve) =>
          controller.signal.addEventListener('abort', () => resolve()),
        );
      })
      .catch(() => {});
    return () => {
      held.current = false;
      controller.abort();
    };
  }, []);
  return held;
}

/** One workspace's notifications (several workspaces: each has its own, claimed there). */
function WebNotifierInner({
  userId,
  api,
  organizationId,
}: {
  userId: string;
  api: ApiClient;
  organizationId?: string;
}) {
  const navigate = useNavigate();
  const settings = useUserSetting('notifications', DEFAULTS).value;
  const showContent = useRef(settings.showContent);
  showContent.current = settings.showContent;
  const holdsLock = useHoldsLock();
  const collection = useMemo(
    () =>
      createNotificationsCollection(api, async () => ownUserScopes(await api.session.get()), {
        gcTime: 0,
      }),
    // One collection per user and workspace.
    [userId, api],
  );
  const notifier = useMemo(
    () =>
      new Notifier({
        deviceId: webDeviceId(),
        delayMs: 0,
        claim: (ids) => claimNotifications(api, ids, webDeviceId()),
        canClaim: () =>
          holdsLock.current && document.hasFocus() && Notification.permission === 'granted',
        showContent: () => showContent.current,
        texts: extensionTexts(),
        show: (shown) => {
          const notification = new Notification(shown.title, { body: shown.body, tag: shown.id });
          notification.onclick = () => {
            window.focus();
            if (shown.event) openEvent(navigate, shown.event, organizationId);
            else if (shown.brief) openBrief(navigate, shown.brief.briefId, organizationId);
            else if (shown.dock) aiDock().open({ tab: shown.dock });
            else if (shown.threadId) openThreadIn(navigate, shown.threadId, organizationId);
            notification.close();
          };
        },
      }),
    [api, holdsLock, navigate],
  );
  const { data } = useLiveQuery({ query: (q) => q.from({ notification: collection }) });
  useEffect(() => {
    if (settings.enabled) notifier.offer(data);
  }, [data, notifier, settings.enabled]);
  return null;
}

/** Desktop: the main process asks to open a thread after a notification click. */
function useDesktopOpenThread() {
  const navigate = useNavigate();
  useEffect(() => {
    if (!isDesktop()) return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as {
        type?: unknown;
        threadId?: unknown;
        organizationId?: unknown;
      } | null;
      const organizationId =
        typeof data?.organizationId === 'string' ? data.organizationId : undefined;
      if (event.source !== window) return;
      if (data?.type === 'cophrase:open-event') {
        const target = parseEventTarget(data);
        if (target) openEvent(navigate, target, organizationId);
        return;
      }
      if (data?.type === 'cophrase:open-ai-dock') {
        const tab = parseDockTarget((data as { tab?: unknown }).tab);
        if (tab) aiDock().open({ tab });
        return;
      }
      if (data?.type === 'cophrase:open-brief') {
        const briefId = (data as { briefId?: unknown }).briefId;
        if (typeof briefId === 'string' && /^brf_[0-9a-z]{26}$/.test(briefId)) {
          openBrief(navigate, briefId, organizationId);
        }
        return;
      }
      if (data?.type !== 'cophrase:open-thread') return;
      if (typeof data.threadId !== 'string' || !/^thr_[0-9a-z]{26}$/.test(data.threadId)) return;
      openThreadIn(navigate, data.threadId, organizationId);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [navigate]);
}

/** Mounted once in the shell; renders nothing. */
export function WebNotifier({ userId }: { userId: string | undefined }) {
  useDesktopOpenThread();
  if (!userId || !supported()) return null;
  return <WebNotifiers userId={userId} />;
}

/** One notifier per workspace with several; the shared client's with one. */
function WebNotifiers({ userId }: { userId: string }) {
  const entries = useWorkspaceEntries();
  if (entries.length === 0)
    return <WebNotifierInner userId={userId} api={serverConnection().api} />;
  return (
    <>
      {entries.map((entry) => (
        <WebNotifierInner
          key={entry.organizationId}
          userId={userId}
          api={entry.api}
          organizationId={entry.organizationId}
        />
      ))}
    </>
  );
}
