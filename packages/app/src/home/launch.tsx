// SPDX-License-Identifier: AGPL-3.0-only

// What the first frames show while Home's launch answer is unknown: Home's skeleton when this
// device last opened on Home, otherwise a blank wait. Never the inbox's skeleton before Home.
import { cn, findWallpaper, Skeleton, useTheme, wallpaperBackground } from '@cophrase/ui';
import { useState } from 'react';
import {
  parseLaunchCache,
  shouldShowOnLaunch,
  type HomeLayout,
  type LaunchCache,
} from './state.ts';

// Per device: whether the last launch opened on Home, for whom, and with which wallpaper.
const LAUNCH_KEY = 'cophrase.home.launch.last';

export function readLaunchCache(): LaunchCache | null {
  try {
    return parseLaunchCache(globalThis.localStorage?.getItem(LAUNCH_KEY));
  } catch {
    return null;
  }
}

/** Stores the launch answer, keeping the layout Home last measured for the same person. */
export function writeLaunchCache(value: LaunchCache): void {
  const previous = readLaunchCache();
  const layout = value.layout ?? (previous?.userId === value.userId ? previous.layout : undefined);
  try {
    globalThis.localStorage?.setItem(
      LAUNCH_KEY,
      JSON.stringify({ ...value, ...(layout ? { layout } : {}) }),
    );
  } catch {
    // Storage blocked: the next launch waits for the synced answer, which is only slower.
  }
}

/** Home reports how it laid out (once its cards settle), for the next launch's skeleton. */
export function rememberHomeLayout(userId: string, layout: HomeLayout): void {
  const previous = readLaunchCache();
  if (!previous || previous.userId !== userId) return;
  if (
    previous.layout?.cards === layout.cards &&
    previous.layout.cardHeight === Math.round(layout.cardHeight)
  )
    return;
  writeLaunchCache({ ...previous, layout });
}

/** Cards when Home hasn't been measured here yet: the next event and the mail that needs you. */
const DEFAULT_LAYOUT: HomeLayout = { cards: 2, cardHeight: 160 };

/**
 * Home's layout on its wallpaper before its content is known. It keeps Home's line boxes and
 * spacing (greeting, clock, date, check-in line, cards, the hint at the bottom) and the cards
 * Home last showed here, so nothing moves when Home replaces it.
 */
export function HomeSkeleton({ cache }: { cache: Pick<LaunchCache, 'wallpaper' | 'layout'> }) {
  const { mode } = useTheme();
  const wallpaper = findWallpaper(cache.wallpaper);
  const layout = cache.layout ?? DEFAULT_LAYOUT;
  const tone = wallpaper.kind === 'bundled' || mode === 'dark' ? 'light' : 'dark';
  const bar = tone === 'light' ? 'bg-white/20' : 'bg-black/10';
  return (
    <div
      aria-busy="true"
      aria-label="Home"
      data-testid="home-skeleton"
      data-cards={layout.cards}
      className="fixed inset-0 z-50 flex flex-col overflow-hidden"
      style={{ background: wallpaperBackground(wallpaper, mode) }}
    >
      <div
        aria-hidden
        className={cn(
          'pointer-events-none absolute inset-0',
          tone === 'light' ? 'bg-scrim-for-light-text' : 'bg-scrim-for-dark-text',
        )}
      />
      {/* The same boxes as Home's: each bar sits in a line of the text it stands for. */}
      <div className="relative flex flex-1 flex-col items-center gap-6 overflow-hidden p-6">
        <div className="mt-auto flex flex-col items-center">
          <div className="flex h-7 items-center">
            <Skeleton className={cn('h-4 w-48 rounded-full', bar)} />
          </div>
          <Skeleton className={cn('h-18 w-80 rounded-2xl sm:h-24 sm:w-md', bar)} />
          <div className="mt-1 flex h-6 items-center">
            <Skeleton className={cn('h-3.5 w-44 rounded-full', bar)} />
          </div>
        </div>
        <div className="flex h-5 items-center">
          <Skeleton className={cn('h-3.5 w-36 rounded-full', bar)} />
        </div>
        {layout.cards > 0 ? (
          <div className="flex w-full max-w-4xl flex-wrap justify-center gap-3">
            {Array.from({ length: layout.cards }, (_, card) => (
              <div
                key={card}
                data-slot="home-card"
                className="home-card flex min-h-40 w-full flex-col gap-3 rounded-xl p-4 sm:w-72"
                style={{ height: layout.cardHeight }}
              >
                <Skeleton className="h-3 w-24" />
                <Skeleton className="h-3 w-3/4" />
                <Skeleton className="h-2.5 w-1/2" />
                <Skeleton className="h-3 w-2/3" />
                <Skeleton className="h-2.5 w-1/2" />
              </div>
            ))}
          </div>
        ) : null}
        <div className="mb-auto" />
      </div>
      <p aria-hidden className="relative pb-6 text-xs invisible">
        Press any key or click to continue
      </p>
    </div>
  );
}

/**
 * What the page shows before the session and workspaces are known (the shell isn't mounted
 * yet): Home's skeleton when this device last opened on Home and the URL is one Home covers,
 * else nothing, as before.
 */
export function LaunchStandIn() {
  const [cache] = useState(readLaunchCache);
  const [eligible] = useState(() => {
    const location = globalThis.location;
    if (!location) return false;
    const search = Object.fromEntries(new URLSearchParams(location.search));
    return shouldShowOnLaunch(true, { pathname: location.pathname, search });
  });
  return cache?.show && eligible ? <HomeSkeleton cache={cache} /> : null;
}

/** The first launch on this device: a blank page in the shell's background until it is known. */
export function LaunchPending() {
  return <div className="fixed inset-0 z-50 bg-sidebar" data-testid="home-launch-pending" />;
}
