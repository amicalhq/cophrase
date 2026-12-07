// SPDX-License-Identifier: AGPL-3.0-only

import {
  Button,
  cn,
  findWallpaper,
  ShortcutKeys,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  useTheme,
  wallpaperBackground,
  type ShortcutDisplay,
} from '@cophrase/ui';
import { IconClockHour9, IconEdit, IconSearch, IconSparkles } from '@tabler/icons-react';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useAiAvailable } from '../ai/settings/data.ts';
import { aiDock } from '../ai/store.ts';
import { openNewMessage } from '../compose/host.tsx';
import { useCapabilities, useServer } from '../data.ts';
import { useMailboxes } from '../mail/hooks.ts';
import { openSearch } from '../mail/search-box.tsx';
import type { UserSettingHandle } from '../settings.ts';
import {
  engine,
  useShortcutAction,
  useShortcutHint,
  useShortcutScope,
} from '../keyboard/engine.ts';
import { homeActionRuns, noteHomeActionRun } from './actions.ts';
import {
  describeCheckIn,
  dismissesHome,
  formatClock,
  formatDate,
  greeting,
  isEditable,
  nextCheckIn,
} from './state.ts';
import { BriefCard, NeedsYouCard, NextEventCard } from './cards.tsx';
import { rememberHomeLayout } from './launch.tsx';

function deviceZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** The current time, ticking on each minute boundary. */
function useNow(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const current = new Date();
      setNow(current);
      timer = setTimeout(tick, 60_000 - (current.getTime() % 60_000) + 50);
    };
    timer = setTimeout(tick, 60_000 - (Date.now() % 60_000) + 50);
    return () => clearTimeout(timer);
  }, []);
  return now;
}

/** A label and its shortcut, for Home's tooltips. */
function Hint({ label, shortcut }: { label: string; shortcut: ShortcutDisplay | undefined }) {
  return (
    <>
      {label}
      {shortcut ? <ShortcutKeys shortcut={shortcut} className="ms-1.5" /> : null}
    </>
  );
}

/** A Home action over the wallpaper, with a tooltip naming it and its shortcut. */
function HomeAction({
  label,
  shortcut,
  tone,
  side,
  onClick,
  children,
  testId,
  text,
}: {
  label: string;
  shortcut: ShortcutDisplay | undefined;
  tone: 'light' | 'dark';
  side: 'bottom' | 'top';
  onClick: () => void;
  children: ReactNode;
  testId: string;
  /** Shown beside the icon; icon-only without it. */
  text?: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size={text ? 'sm' : 'icon'}
            aria-label={label}
            data-testid={testId}
            onClick={onClick}
            className={tone === 'light' ? 'text-white hover:bg-white/15 hover:text-white' : ''}
          />
        }
      >
        {children}
        {text}
      </TooltipTrigger>
      <TooltipContent side={side}>
        <Hint label={label} shortcut={shortcut} />
      </TooltipContent>
    </Tooltip>
  );
}

export function HomeScreen({
  setting,
  onDismiss,
}: {
  setting: UserSettingHandle<'home'>;
  onDismiss: (stay?: boolean) => void;
}) {
  const home = setting.value;
  const { mode } = useTheme();
  const server = useServer();
  const now = useNow();
  const root = useRef<HTMLDivElement>(null);
  const wallpaper = findWallpaper(home.wallpaper);
  const photo = wallpaper.kind === 'bundled';
  // Photos get light text over a dark scrim in either theme; generated wallpapers follow it.
  const tone = photo || mode === 'dark' ? 'light' : 'dark';

  const name = server.state === 'ready' ? server.session.user.name : undefined;
  const calendar = useCapabilities().data?.capabilities.calendar !== undefined;
  const ai = useAiAvailable();
  const navigate = useNavigate();
  const canCompose = useMailboxes().entries.length > 0;
  const searchHint = useShortcutHint('search.focus');
  const composeHint = useShortcutHint('compose.new');
  const aiHint = useShortcutHint('ai.dock');
  const checkInHint = useShortcutHint('check_in.now');
  // Following a card's link leaves Home where the link goes.
  const leave = () => onDismiss(true);
  // Home's actions leave it first, then act once the app is back in front.
  const leaveThen = (action: () => void) => () => {
    onDismiss(true);
    setTimeout(action, 0);
  };
  const plan = { ...home.checkIns };
  const next = nextCheckIn(now, plan);
  const zone = deviceZone();

  const checkInNow = () =>
    void setting.patch({ manualCheckInAt: new Date().toISOString() }).catch(() => {});
  useShortcutScope('home');
  useShortcutAction(
    'check_in.now',
    () => {
      noteHomeActionRun();
      checkInNow();
    },
    { allowInOverlay: true, when: home.checkIns.enabled },
  );

  // Remember how the cards laid out (count, row height) so the next launch's skeleton lines up.
  const cardsRef = useRef<HTMLDivElement>(null);
  const userId = server.state === 'ready' ? server.session.user.id : undefined;
  useEffect(() => {
    const cards = cardsRef.current;
    if (!cards || !userId || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const items = [...cards.children] as HTMLElement[];
      rememberHomeLayout(userId, {
        cards: items.length,
        cardHeight: Math.max(0, ...items.map((item) => item.offsetHeight)),
      });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(cards);
    return () => observer.disconnect();
  }, [userId]);

  // Take focus so keys reach Home, unless a text field has it; give it back on dismiss.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    if (!isEditable(previous)) root.current?.focus({ preventScroll: true });
    return () => {
      if (previous && previous !== document.body && previous.isConnected) {
        previous.focus({ preventScroll: true });
      }
    };
  }, []);

  // Keys go to the shortcut engine first: Home's own actions (and a started sequence such as
  // `g …`) keep it open. Any other key dismisses it (bare modifiers and Tab excepted; Enter and
  // Space work Home's buttons) and goes no further.
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!dismissesHome(event.key) || event.key === 'Tab') return;
      const target = event.target as HTMLElement | null;
      const onControl =
        target !== root.current &&
        root.current?.contains(target) &&
        (event.key === 'Enter' || event.key === ' ');
      if (onControl) return;
      const before = homeActionRuns();
      const consumed = engine.handleKeyDown(event);
      event.preventDefault();
      event.stopPropagation();
      if (consumed && (homeActionRuns() !== before || engine.pendingChord() !== null)) return;
      dismissRef.current();
    };
    window.addEventListener('keydown', onKey, { capture: true });
    return () => window.removeEventListener('keydown', onKey, { capture: true });
  }, []);

  return (
    <div
      ref={root}
      role="dialog"
      aria-modal="true"
      aria-label="Home"
      tabIndex={-1}
      data-testid="home-screen"
      data-wallpaper={`${wallpaper.kind}:${wallpaper.id}`}
      data-tone={tone}
      className={cn(
        'fixed inset-0 z-50 flex flex-col overflow-hidden outline-none select-none',
        tone === 'light' ? 'text-white' : 'text-neutral-900',
      )}
      style={{ background: wallpaperBackground(wallpaper, mode) }}
      onClick={(event) => {
        // Cards keep clicks (selecting text, padding); anything else continues to the app.
        if (!(event.target as HTMLElement).closest('button, a, [data-slot="home-card"]'))
          onDismiss();
      }}
    >
      {/* Scrim: keeps text legible over any wallpaper. */}
      <div
        aria-hidden
        className={cn(
          'pointer-events-none absolute inset-0',
          tone === 'light' ? 'bg-scrim-for-light-text' : 'bg-scrim-for-dark-text',
        )}
        data-testid="home-scrim"
      />
      <div
        className={cn(
          // Auto margins centre the content but let it scroll from the top when it overflows.
          'relative flex flex-1 flex-col items-center gap-6 overflow-y-auto p-6 text-center',
          tone === 'light' ? 'text-shadow-on-wallpaper' : '',
        )}
      >
        <div className="mt-auto">
          <p className="text-lg font-medium opacity-90" data-testid="home-greeting">
            {greeting(now, name)}
          </p>
          <time
            dateTime={now.toISOString()}
            className="block text-7xl font-semibold tracking-tight tabular-nums sm:text-8xl"
            data-testid="home-clock"
          >
            {formatClock(now, home.clock)}
          </time>
          <p className="mt-1 text-base opacity-85">{formatDate(now)}</p>
        </div>

        <div className="flex flex-col items-center gap-2 text-sm" data-testid="home-check-in">
          {home.checkIns.enabled && next ? (
            <span className="flex flex-wrap items-center justify-center gap-x-1.5 gap-y-1">
              <IconClockHour9 className="size-4" stroke={1.75} aria-hidden />
              Next check-in{' '}
              {describeCheckIn(next, now, {
                clock: home.clock,
                planZone: home.checkIns.timeZone,
                deviceZone: zone,
              })}
              <span aria-hidden className="opacity-60">
                ·
              </span>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      onClick={checkInNow}
                      className="rounded-sm font-medium underline-offset-4 hover:underline focus-visible:underline focus-visible:outline-none"
                    />
                  }
                >
                  Check in now
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  <Hint label="Check in now" shortcut={checkInHint} />
                </TooltipContent>
              </Tooltip>
            </span>
          ) : (
            <span className="opacity-85">Check-ins are off</span>
          )}
        </div>

        {server.state === 'ready' && server.mail ? (
          // Fixed order: the next event, the mail that needs you, the latest brief.
          <div
            ref={cardsRef}
            data-testid="home-cards"
            className="flex w-full max-w-4xl flex-wrap justify-center gap-3"
          >
            {calendar ? <NextEventCard onLeave={leave} /> : null}
            {home.preview !== 'off' ? <NeedsYouCard home={home} onLeave={leave} ai={ai} /> : null}
            {ai ? <BriefCard onLeave={leave} /> : null}
          </div>
        ) : null}

        <div className="mb-auto" />
      </div>
      <p className="relative pb-6 text-center text-xs opacity-75">
        Press any key or click to continue
      </p>
      {/* Search and compose, top right, as in the sidebar's header. */}
      <div className="absolute end-4 top-4 flex items-center gap-1" data-testid="home-actions">
        <HomeAction
          label="Search"
          shortcut={searchHint}
          tone={tone}
          side="bottom"
          testId="home-search"
          onClick={leaveThen(() => openSearch(navigate))}
        >
          <IconSearch stroke={1.75} />
        </HomeAction>
        {canCompose ? (
          <HomeAction
            label="Compose"
            shortcut={composeHint}
            tone={tone}
            side="bottom"
            testId="home-compose"
            onClick={leaveThen(() => void openNewMessage())}
          >
            <IconEdit stroke={1.75} />
          </HomeAction>
        ) : null}
      </div>
      {/* AI, bottom right, where the tray's AI item sits. */}
      {ai ? (
        <div className="absolute end-4 bottom-4">
          <HomeAction
            label="AI"
            shortcut={aiHint}
            tone={tone}
            side="top"
            testId="home-ai"
            text="AI"
            onClick={leaveThen(() => aiDock().open({ threadId: aiDock().get().threadId }))}
          >
            <IconSparkles stroke={1.75} />
          </HomeAction>
        </div>
      ) : null}
    </div>
  );
}
