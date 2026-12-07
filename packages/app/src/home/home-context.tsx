// SPDX-License-Identifier: AGPL-3.0-only

import { defaultUserSetting } from '@cophrase/contracts';
import { useLocation, useNavigate } from '@tanstack/react-router';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useServer, useSession } from '../data.ts';
import { useMailboxes } from '../mail/hooks.ts';
import { useUserSetting } from '../settings.ts';
import { useShortcutAction } from '../keyboard/engine.ts';
import { noteHomeActionRun } from './actions.ts';
import { HomeScreen } from './home-screen.tsx';
import { HomeSkeleton, LaunchPending, readLaunchCache, writeLaunchCache } from './launch.tsx';
import {
  IdleWatcher,
  isEditable,
  launchCacheFor,
  launchView,
  shouldShowOnLaunch,
  type LaunchCache,
} from './state.ts';

/** How long a first launch waits blank for Home's answer before showing the app anyway. */
const LAUNCH_WAIT_LIMIT_MS = 4000;

function useTimedOut(active: boolean): boolean {
  const [timedOut, setTimedOut] = useState(false);
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(() => setTimedOut(true), LAUNCH_WAIT_LIMIT_MS);
    return () => clearTimeout(timer);
  }, [active]);
  return timedOut;
}

export type HomeReason = 'launch' | 'idle' | 'manual';

interface HomeContextValue {
  open: boolean;
  reason: HomeReason | null;
  show: (reason?: HomeReason) => void;
  /** Hides Home; at `/home` also goes to the inbox unless `stay` (another link navigates). */
  dismiss: (stay?: boolean) => void;
}

const HomeContext = createContext<HomeContextValue | null>(null);

export function useHome(): HomeContextValue {
  const value = useContext(HomeContext);
  if (!value) throw new Error('useHome must be used inside <HomeProvider>');
  return value;
}

const DEFAULT_HOME = defaultUserSetting('home');

/** Events that count as activity for the inactivity timer. */
const ACTIVITY_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'] as const;

/**
 * Home over the app shell: shown on launch (setting), after inactivity (per device, client-side)
 * and on request. Dismissed by any key or click.
 */
export function HomeProvider({ children }: { children: ReactNode }) {
  const home = useUserSetting('home', DEFAULT_HOME);
  const location = useLocation();
  const navigate = useNavigate();
  const server = useServer();
  const [reason, setReason] = useState<HomeReason | null>(null);
  const open = reason !== null;

  const show = useCallback((next: HomeReason = 'manual') => setReason(next), []);
  const dismiss = useCallback(
    (stay?: boolean) => {
      setReason(null);
      if (!stay && location.pathname === '/home') void navigate({ to: '/', replace: true });
    },
    [location.pathname, navigate],
  );

  // `/home` opens Home over the inbox.
  useEffect(() => {
    if (location.pathname === '/home') setReason((current) => current ?? 'manual');
  }, [location.pathname]);

  // On launch: decided by the synced setting and mailboxes (a stored "off" must win over the
  // default), but the first frames follow this device's last answer so the loading state has
  // the layout of the screen that appears. Not before any account is linked, and not once the
  // user has started working.
  const mailboxes = useMailboxes();
  const userId = useSession().data?.user.id;
  const [cache] = useState(() => launchCacheFor(readLaunchCache(), userId));
  const [interacted, setInteracted] = useState(false);
  const interactedRef = useRef(false);
  const [launchLocation] = useState(() => ({
    pathname: location.pathname,
    search: location.search,
  }));
  const synced: boolean | null =
    server.state === 'unreachable' || (server.state === 'ready' && !server.mail)
      ? false
      : home.ready && server.state === 'ready' && mailboxes.ready
        ? home.value.showOnLaunch && mailboxes.entries.length > 0
        : null;
  const eligible = shouldShowOnLaunch(true, launchLocation);
  const [launchSettled, setLaunchSettled] = useState(false);
  const timedOut = useTimedOut(!launchSettled && eligible && synced === null);
  const view = launchView({
    eligible,
    synced,
    cached: cache?.show ?? null,
    interacted,
    timedOut,
  });
  useEffect(() => {
    if (launchSettled || synced === null) return;
    setLaunchSettled(true);
    if (view === 'home') setReason((current) => current ?? 'launch');
  }, [launchSettled, synced, view]);
  // Remember the answer (and wallpaper) for the next launch on this device.
  const wallpaperKey = JSON.stringify(home.value.wallpaper);
  const mailReady = server.state === 'ready' && Boolean(server.mail);
  useEffect(() => {
    if (!userId || synced === null || !mailReady) return;
    writeLaunchCache({
      userId,
      show: synced,
      wallpaper: JSON.parse(wallpaperKey) as LaunchCache['wallpaper'],
    });
  }, [userId, synced, mailReady, wallpaperKey]);
  const launching = !launchSettled && !open;

  // After inactivity.
  const watcher = useRef<IdleWatcher | null>(null);
  const minutes = home.ready ? home.value.inactivityMinutes : null;
  useEffect(() => {
    const idle = new IdleWatcher({
      minutes: null,
      onIdle: () => setReason((current) => current ?? 'idle'),
      canShow: () => !isEditable(document.activeElement),
    });
    watcher.current = idle;
    let lastMove = 0;
    const onActivity = (event: Event) => {
      if ((event.type === 'pointerdown' || event.type === 'keydown') && !interactedRef.current) {
        interactedRef.current = true;
        setInteracted(true);
      }
      // Pointer moves are frequent; one per second is enough.
      if (event.type === 'pointermove') {
        const now = Date.now();
        if (now - lastMove < 1000) return;
        lastMove = now;
      }
      idle.activity();
    };
    const onReturn = () => {
      if (document.visibilityState === 'visible') idle.check();
    };
    for (const type of ACTIVITY_EVENTS) {
      window.addEventListener(type, onActivity, { capture: true, passive: true });
    }
    document.addEventListener('visibilitychange', onReturn);
    window.addEventListener('focus', onReturn);
    return () => {
      for (const type of ACTIVITY_EVENTS) {
        window.removeEventListener(type, onActivity, { capture: true });
      }
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('focus', onReturn);
      idle.dispose();
      watcher.current = null;
    };
  }, []);
  useEffect(() => {
    watcher.current?.setMinutes(open ? null : minutes);
    if (!open) watcher.current?.activity();
  }, [minutes, open]);

  useShortcutAction(
    'home.show',
    () => {
      noteHomeActionRun();
      show('manual');
    },
    { allowInOverlay: true },
  );

  const value = useMemo(() => ({ open, reason, show, dismiss }), [open, reason, show, dismiss]);
  return (
    <HomeContext.Provider value={value}>
      {children}
      {open ? <HomeScreen setting={home} onDismiss={dismiss} /> : null}
      {launching && view === 'home' ? (
        <HomeSkeleton cache={cache ?? { wallpaper: home.value.wallpaper }} />
      ) : null}
      {launching && view === 'pending' ? <LaunchPending /> : null}
    </HomeContext.Provider>
  );
}
