// SPDX-License-Identifier: AGPL-3.0-only

// Home's pure logic: when it shows (launch, inactivity), the next check-in and the greeting.
// Kept free of React and the DOM so it is unit tested with a fake clock.

export interface CheckInPlan {
  enabled: boolean;
  times: readonly string[];
  /** IANA time zone. */
  timeZone: string;
}

/** Offset of `timeZone` from UTC at `instant`, in milliseconds. */
function zoneOffsetMs(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(new Date(instant));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return asUtc - Math.floor(instant / 1000) * 1000;
}

/** The instant of a wall-clock time in `timeZone`; times skipped by DST move forward. */
function zonedInstant(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const wall = Date.UTC(year, month, day, hour, minute);
  const first = wall - zoneOffsetMs(wall, timeZone);
  const second = wall - zoneOffsetMs(first, timeZone);
  return Math.max(first, second);
}

/**
 * The first scheduled check-in strictly after `now`, in the plan's time zone. Null when
 * check-ins are off or no times are set. The counterpart of the contracts' `checkpoint()`.
 */
export function nextCheckIn(now: Date, plan: CheckInPlan): Date | null {
  if (!plan.enabled || plan.times.length === 0) return null;
  const at = now.getTime();
  const local = new Date(at + zoneOffsetMs(at, plan.timeZone));
  let earliest = Number.POSITIVE_INFINITY;
  for (let ahead = 0; ahead <= 2; ahead += 1) {
    const day = new Date(
      Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + ahead),
    );
    for (const time of plan.times) {
      const [hour, minute] = time.split(':').map(Number) as [number, number];
      const instant = zonedInstant(
        day.getUTCFullYear(),
        day.getUTCMonth(),
        day.getUTCDate(),
        hour,
        minute,
        plan.timeZone,
      );
      if (instant > at && instant < earliest) earliest = instant;
    }
  }
  return Number.isFinite(earliest) ? new Date(earliest) : null;
}

export type ClockFormat = 'system' | '12h' | '24h';

function hour12(clock: ClockFormat): boolean | undefined {
  return clock === 'system' ? undefined : clock === '12h';
}

/** The large clock: "9:41" or "9:41 AM", in the device's zone. */
export function formatClock(now: Date, clock: ClockFormat, locale?: string): string {
  return new Intl.DateTimeFormat(locale, {
    hour: 'numeric',
    minute: '2-digit',
    hour12: hour12(clock),
  }).format(now);
}

/** "Tuesday, 3 November". */
export function formatDate(now: Date, locale?: string): string {
  return new Intl.DateTimeFormat(locale, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  }).format(now);
}

/** Calendar days from `now` to `then` in `timeZone` (0 today, 1 tomorrow). */
function daysBetween(now: Date, then: Date, timeZone: string): number {
  const day = (d: Date) => {
    const local = d.getTime() + zoneOffsetMs(d.getTime(), timeZone);
    return Math.floor(local / 86_400_000);
  };
  return day(then) - day(now);
}

/**
 * "Next check-in today at 18:00" / "tomorrow at 9:00", shown in the device's zone. When the
 * schedule's zone differs, the time is shown there too ("9:00 in Europe/Berlin").
 */
export function describeCheckIn(
  next: Date,
  now: Date,
  options: { clock: ClockFormat; planZone: string; deviceZone: string; locale?: string },
): string {
  const { clock, planZone, deviceZone, locale } = options;
  const time = (zone: string) =>
    new Intl.DateTimeFormat(locale, {
      hour: 'numeric',
      minute: '2-digit',
      hour12: hour12(clock),
      timeZone: zone,
    }).format(next);
  const days = daysBetween(now, next, deviceZone);
  const when =
    days <= 0
      ? `today at ${time(deviceZone)}`
      : days === 1
        ? `tomorrow at ${time(deviceZone)}`
        : `${new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: deviceZone }).format(next)} at ${time(deviceZone)}`;
  return planZone === deviceZone ? when : `${when} (${time(planZone)} in ${planZone})`;
}

/** "Good morning", "Good afternoon" or "Good evening" by the device's hour. */
export function greeting(now: Date, name?: string): string {
  const hour = now.getHours();
  const part =
    hour >= 5 && hour < 12 ? 'morning' : hour >= 12 && hour < 18 ? 'afternoon' : 'evening';
  const first = name?.trim().split(/\s+/)[0];
  return first ? `Good ${part}, ${first}` : `Good ${part}`;
}

/** Home shows on launch only on the plain Inbox, never over a deep link (a thread, settings). */
export function shouldShowOnLaunch(
  showOnLaunch: boolean,
  location: { pathname: string; search: Record<string, unknown> },
): boolean {
  if (!showOnLaunch) return false;
  if (location.pathname === '/home') return true;
  return location.pathname === '/' && location.search.thread === undefined;
}

/** What a launch shows first: Home (or its skeleton), the app as routed, or a blank wait. */
export type LaunchView = 'home' | 'app' | 'pending';

export interface LaunchInputs {
  /** The launch URL is one Home may cover (see `shouldShowOnLaunch`). */
  eligible: boolean;
  /** Home shows on launch per the synced setting and mailboxes; null until both have loaded. */
  synced: boolean | null;
  /** This device's last synced answer; null when it has none (the first launch here). */
  cached: boolean | null;
  /** A key or click arrived before the answer: the person has started working. */
  interacted: boolean;
  /** The wait took too long: show the app rather than a blank page. */
  timedOut: boolean;
}

/**
 * Decides the first screen so its loading state has the layout of the screen that follows:
 * the synced answer when known, else this device's last answer (Home's skeleton or the app),
 * else a blank wait. Never Home over a deep link or once the person has started working.
 */
export function launchView(input: LaunchInputs): LaunchView {
  if (!input.eligible || input.interacted) return 'app';
  if (input.synced !== null) return input.synced ? 'home' : 'app';
  if (input.timedOut) return 'app';
  if (input.cached !== null) return input.cached ? 'home' : 'app';
  return 'pending';
}

/**
 * This device's last launch answer, whose it was, and the wallpaper Home had, so its skeleton
 * matches. One per device, so it can be read on the first frame, before the session is known.
 */
export interface LaunchCache {
  userId: string;
  show: boolean;
  wallpaper: { kind: 'generated' | 'bundled'; id: string };
  /** How Home last laid out here (its cards and their height), so the skeleton lines up. */
  layout?: HomeLayout;
}

export interface HomeLayout {
  cards: number;
  /** Pixels; the tallest card sets the row's height. */
  cardHeight: number;
}

function parseLayout(value: unknown): HomeLayout | undefined {
  const layout = value as Partial<HomeLayout> | null | undefined;
  const { cards, cardHeight } = layout ?? {};
  if (
    !Number.isInteger(cards) ||
    cards! < 0 ||
    cards! > 6 ||
    typeof cardHeight !== 'number' ||
    !(cardHeight > 0 && cardHeight < 2000)
  )
    return undefined;
  return { cards: cards!, cardHeight: Math.round(cardHeight) };
}

/**
 * The cache as it applies now: before the session loads, the last person's (most launches are
 * theirs); once it has, only if it is theirs, so someone else waits for their own answer.
 */
export function launchCacheFor(
  cache: LaunchCache | null,
  userId: string | undefined,
): LaunchCache | null {
  if (!cache) return null;
  return userId === undefined || cache.userId === userId ? cache : null;
}

/** Reads a stored `LaunchCache`; null when absent or not one (an old or damaged value). */
export function parseLaunchCache(raw: string | null | undefined): LaunchCache | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<LaunchCache> | null;
    const wallpaper = value?.wallpaper;
    if (
      typeof value?.userId !== 'string' ||
      typeof value.show !== 'boolean' ||
      !wallpaper ||
      (wallpaper.kind !== 'generated' && wallpaper.kind !== 'bundled') ||
      typeof wallpaper.id !== 'string'
    )
      return null;
    const layout = parseLayout(value.layout);
    return {
      userId: value.userId,
      show: value.show,
      wallpaper: { kind: wallpaper.kind, id: wallpaper.id },
      ...(layout ? { layout } : {}),
    };
  } catch {
    return null;
  }
}

export interface IdleClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const systemClock: IdleClock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** How often a blocked idle show (e.g. a focused text field) is retried. */
export const IDLE_RETRY_MS = 30_000;

export interface IdleWatcherOptions {
  /** Idle minutes before `onIdle`; null turns the watcher off. */
  minutes: number | null;
  onIdle: () => void;
  /** False while Home must not appear (a text field has focus). Checked when idle is reached. */
  canShow?: () => boolean;
  clock?: IdleClock;
}

/**
 * Calls `onIdle` once after `minutes` without `activity()`. Timers are throttled in background
 * tabs, so `check()` (on focus or visibility) also catches an idle period that already passed.
 * Fires again only after new activity.
 */
export class IdleWatcher {
  #minutes: number | null;
  readonly #onIdle: () => void;
  readonly #canShow: () => boolean;
  readonly #clock: IdleClock;
  #last: number;
  #timer: unknown;
  #fired = false;

  constructor(options: IdleWatcherOptions) {
    this.#minutes = options.minutes;
    this.#onIdle = options.onIdle;
    this.#canShow = options.canShow ?? (() => true);
    this.#clock = options.clock ?? systemClock;
    this.#last = this.#clock.now();
    this.#schedule();
  }

  /** The user did something: restart the idle period. */
  activity(): void {
    this.#last = this.#clock.now();
    this.#fired = false;
    this.#schedule();
  }

  setMinutes(minutes: number | null): void {
    if (minutes === this.#minutes) return;
    this.#minutes = minutes;
    this.#schedule();
  }

  /** Fires now if the idle period has already passed (e.g. on return to the window). */
  check(): void {
    if (this.#minutes === null || this.#fired) return;
    if (this.#clock.now() - this.#last >= this.#minutes * 60_000) this.#fire();
  }

  dispose(): void {
    this.#clear();
  }

  #clear(): void {
    if (this.#timer !== undefined) this.#clock.clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #schedule(delay?: number): void {
    this.#clear();
    if (this.#minutes === null || this.#fired) return;
    const remaining = delay ?? this.#last + this.#minutes * 60_000 - this.#clock.now();
    this.#timer = this.#clock.setTimeout(
      () => {
        this.#timer = undefined;
        if (this.#minutes === null || this.#fired) return;
        if (this.#clock.now() - this.#last >= this.#minutes * 60_000) this.#fire();
        else this.#schedule();
      },
      Math.max(0, remaining),
    );
  }

  #fire(): void {
    if (!this.#canShow()) {
      this.#schedule(IDLE_RETRY_MS);
      return;
    }
    this.#fired = true;
    this.#clear();
    this.#onIdle();
  }
}

const NON_TEXT_INPUTS = [
  'button',
  'checkbox',
  'radio',
  'range',
  'reset',
  'submit',
  'color',
  'file',
];

/** Text fields Home must never take focus from. */
export function isEditable(
  element: { tagName: string; isContentEditable?: boolean } | null,
): boolean {
  if (!element) return false;
  const tag = element.tagName.toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') return !NON_TEXT_INPUTS.includes((element as HTMLInputElement).type);
  return element.isContentEditable === true;
}

/** Keys that dismiss Home: anything but a bare modifier. */
export function dismissesHome(key: string): boolean {
  return !['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Fn', 'OS'].includes(key);
}
