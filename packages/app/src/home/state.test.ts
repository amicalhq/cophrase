// SPDX-License-Identifier: AGPL-3.0-only

import { checkpoint } from '@cophrase/contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  IDLE_RETRY_MS,
  IdleWatcher,
  describeCheckIn,
  dismissesHome,
  greeting,
  isEditable,
  launchCacheFor,
  launchView,
  nextCheckIn,
  parseLaunchCache,
  shouldShowOnLaunch,
  type LaunchInputs,
  type IdleClock,
} from './state.ts';

class FakeClock implements IdleClock {
  time = 0;
  #timers = new Map<number, { at: number; callback: () => void }>();
  #next = 1;
  now = () => this.time;
  setTimeout = (callback: () => void, ms: number) => {
    const id = this.#next++;
    this.#timers.set(id, { at: this.time + ms, callback });
    return id;
  };
  clearTimeout = (handle: unknown) => {
    this.#timers.delete(handle as number);
  };
  /** Moves time forward, running due timers in order. */
  advance(ms: number) {
    const end = this.time + ms;
    for (;;) {
      const due = [...this.#timers.entries()]
        .filter(([, t]) => t.at <= end)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.#timers.delete(due[0]);
      this.time = due[1].at;
      due[1].callback();
    }
    this.time = end;
  }
  pending() {
    return this.#timers.size;
  }
}

const MIN = 60_000;

describe('IdleWatcher', () => {
  it('fires once after the idle minutes and again only after activity', () => {
    const clock = new FakeClock();
    const onIdle = vi.fn();
    const watcher = new IdleWatcher({ minutes: 15, onIdle, clock });
    clock.advance(14 * MIN);
    expect(onIdle).not.toHaveBeenCalled();
    clock.advance(MIN);
    expect(onIdle).toHaveBeenCalledTimes(1);
    clock.advance(60 * MIN);
    expect(onIdle).toHaveBeenCalledTimes(1);
    expect(clock.pending()).toBe(0);

    watcher.activity();
    clock.advance(15 * MIN);
    expect(onIdle).toHaveBeenCalledTimes(2);
  });

  it('restarts the period on activity', () => {
    const clock = new FakeClock();
    const onIdle = vi.fn();
    const watcher = new IdleWatcher({ minutes: 10, onIdle, clock });
    clock.advance(9 * MIN);
    watcher.activity();
    clock.advance(9 * MIN);
    expect(onIdle).not.toHaveBeenCalled();
    clock.advance(MIN);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it('does nothing when turned off, and picks up a new duration', () => {
    const clock = new FakeClock();
    const onIdle = vi.fn();
    const watcher = new IdleWatcher({ minutes: null, onIdle, clock });
    clock.advance(600 * MIN);
    expect(onIdle).not.toHaveBeenCalled();
    expect(clock.pending()).toBe(0);
    watcher.setMinutes(5);
    // The idle period counts from the last activity, which is long past.
    clock.advance(0);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it('catches up on return when background timers were throttled', () => {
    const clock = new FakeClock();
    const onIdle = vi.fn();
    const watcher = new IdleWatcher({ minutes: 15, onIdle, clock });
    // Time passes without timers running (a throttled background tab).
    clock.time = 20 * MIN;
    watcher.check();
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it('waits while a text field has focus, then shows once it is free', () => {
    const clock = new FakeClock();
    const onIdle = vi.fn();
    let typing = true;
    new IdleWatcher({ minutes: 1, onIdle, clock, canShow: () => !typing });
    clock.advance(MIN);
    expect(onIdle).not.toHaveBeenCalled();
    clock.advance(IDLE_RETRY_MS * 3);
    expect(onIdle).not.toHaveBeenCalled();
    typing = false;
    clock.advance(IDLE_RETRY_MS);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it('stops its timer on dispose', () => {
    const clock = new FakeClock();
    const onIdle = vi.fn();
    new IdleWatcher({ minutes: 1, onIdle, clock }).dispose();
    clock.advance(10 * MIN);
    expect(onIdle).not.toHaveBeenCalled();
  });
});

describe('shouldShowOnLaunch', () => {
  it('shows on the plain inbox and /home when enabled', () => {
    expect(shouldShowOnLaunch(true, { pathname: '/', search: {} })).toBe(true);
    expect(shouldShowOnLaunch(true, { pathname: '/home', search: {} })).toBe(true);
    expect(shouldShowOnLaunch(true, { pathname: '/', search: { mailbox: 'mbx_1' } })).toBe(true);
  });

  it('never covers a deep link or shows when turned off', () => {
    expect(shouldShowOnLaunch(true, { pathname: '/', search: { thread: 'thr_1' } })).toBe(false);
    expect(shouldShowOnLaunch(true, { pathname: '/settings/home', search: {} })).toBe(false);
    expect(shouldShowOnLaunch(false, { pathname: '/', search: {} })).toBe(false);
  });
});

describe('nextCheckIn', () => {
  const plan = { enabled: true, times: ['09:00', '18:00'], timeZone: 'Europe/Berlin' };

  it('is the next scheduled time in the plan zone', () => {
    // 10:00 Berlin (CET, UTC+1) → 18:00 Berlin = 17:00Z.
    expect(nextCheckIn(new Date('2026-01-15T09:00:00Z'), plan)?.toISOString()).toBe(
      '2026-01-15T17:00:00.000Z',
    );
    // 19:00 Berlin → 09:00 tomorrow = 08:00Z.
    expect(nextCheckIn(new Date('2026-01-15T18:00:00Z'), plan)?.toISOString()).toBe(
      '2026-01-16T08:00:00.000Z',
    );
  });

  it('is strictly after now', () => {
    expect(nextCheckIn(new Date('2026-01-15T17:00:00Z'), plan)?.toISOString()).toBe(
      '2026-01-16T08:00:00.000Z',
    );
  });

  it('is null when off or without times', () => {
    expect(nextCheckIn(new Date(), { ...plan, enabled: false })).toBeNull();
    expect(nextCheckIn(new Date(), { ...plan, times: [] })).toBeNull();
  });

  it('follows DST changes', () => {
    // New York springs forward on 2026-03-08: 9:00 EDT is 13:00Z (EST would be 14:00Z).
    const ny = { enabled: true, times: ['09:00'], timeZone: 'America/New_York' };
    expect(nextCheckIn(new Date('2026-03-07T15:00:00Z'), ny)?.toISOString()).toBe(
      '2026-03-08T13:00:00.000Z',
    );
    // A time skipped by the change (02:30) moves forward to 03:30 EDT = 07:30Z.
    const skipped = { enabled: true, times: ['02:30'], timeZone: 'America/New_York' };
    expect(nextCheckIn(new Date('2026-03-08T05:00:00Z'), skipped)?.toISOString()).toBe(
      '2026-03-08T07:30:00.000Z',
    );
  });

  it('agrees with checkpoint(): the next check-in becomes the checkpoint when reached', () => {
    const schedule = { ...plan, manualCheckInAt: null };
    for (const iso of ['2026-03-29T00:30:00Z', '2026-10-25T07:59:00Z', '2026-06-01T12:00:00Z']) {
      const next = nextCheckIn(new Date(iso), plan)!;
      expect(checkpoint(next, schedule)?.toISOString()).toBe(next.toISOString());
      const before = new Date(next.getTime() - 1);
      expect(checkpoint(before, schedule)!.getTime()).toBeLessThan(next.getTime());
    }
  });
});

describe('describeCheckIn', () => {
  const now = new Date('2026-01-15T09:00:00Z');

  it('says today or tomorrow in the device zone', () => {
    const opts = { clock: '24h' as const, planZone: 'UTC', deviceZone: 'UTC', locale: 'en-GB' };
    expect(describeCheckIn(new Date('2026-01-15T18:00:00Z'), now, opts)).toBe('today at 18:00');
    expect(describeCheckIn(new Date('2026-01-16T09:00:00Z'), now, opts)).toBe('tomorrow at 9:00');
  });

  it('adds the schedule zone when it differs from the device', () => {
    const text = describeCheckIn(new Date('2026-01-15T17:00:00Z'), now, {
      clock: '24h',
      planZone: 'Europe/Berlin',
      deviceZone: 'UTC',
      locale: 'en-GB',
    });
    expect(text).toBe('today at 17:00 (18:00 in Europe/Berlin)');
  });
});

describe('greeting', () => {
  it('uses the part of day and the first name', () => {
    expect(greeting(new Date(2026, 0, 1, 8), 'Ada Park')).toBe('Good morning, Ada');
    expect(greeting(new Date(2026, 0, 1, 13))).toBe('Good afternoon');
    expect(greeting(new Date(2026, 0, 1, 22), ' ')).toBe('Good evening');
  });
});

describe('dismissal and focus', () => {
  it('any key but a bare modifier dismisses', () => {
    expect(dismissesHome('a')).toBe(true);
    expect(dismissesHome('Escape')).toBe(true);
    expect(dismissesHome('Meta')).toBe(false);
    expect(dismissesHome('Shift')).toBe(false);
  });

  it('treats text inputs, text areas and editable content as editable', () => {
    const el = (tagName: string, extra: Record<string, unknown> = {}) =>
      ({ tagName, isContentEditable: false, ...extra }) as unknown as HTMLElement;
    expect(isEditable(el('INPUT', { type: 'text' }))).toBe(true);
    expect(isEditable(el('INPUT', { type: 'search' }))).toBe(true);
    expect(isEditable(el('INPUT', { type: 'checkbox' }))).toBe(false);
    expect(isEditable(el('TEXTAREA'))).toBe(true);
    expect(isEditable(el('DIV', { isContentEditable: true }))).toBe(true);
    expect(isEditable(el('BUTTON'))).toBe(false);
    expect(isEditable(null)).toBe(false);
  });
});

describe('launchView', () => {
  const base: LaunchInputs = {
    eligible: true,
    synced: null,
    cached: null,
    interacted: false,
    timedOut: false,
  };

  it('waits blank on the first launch on a device, until the answer is known', () => {
    expect(launchView(base)).toBe('pending');
    expect(launchView({ ...base, synced: true })).toBe('home');
    expect(launchView({ ...base, synced: false })).toBe('app');
  });

  it("follows this device's last answer until settings sync", () => {
    expect(launchView({ ...base, cached: true })).toBe('home');
    expect(launchView({ ...base, cached: false })).toBe('app');
  });

  it('lets the synced answer win over the cached one', () => {
    expect(launchView({ ...base, cached: true, synced: false })).toBe('app');
    expect(launchView({ ...base, cached: false, synced: true })).toBe('home');
  });

  it('never covers a deep link', () => {
    expect(launchView({ ...base, eligible: false, cached: true, synced: true })).toBe('app');
    expect(launchView({ ...base, eligible: false })).toBe('app');
  });

  it('gives way once the person starts working', () => {
    expect(launchView({ ...base, cached: true, interacted: true })).toBe('app');
    expect(launchView({ ...base, synced: true, interacted: true })).toBe('app');
  });

  it('shows the app when the wait runs too long, unless the answer has arrived', () => {
    expect(launchView({ ...base, timedOut: true })).toBe('app');
    expect(launchView({ ...base, cached: true, timedOut: true })).toBe('app');
    expect(launchView({ ...base, synced: true, timedOut: true })).toBe('home');
  });
});

describe('parseLaunchCache', () => {
  it('reads a stored answer and wallpaper', () => {
    const value = { userId: 'usr_1', show: true, wallpaper: { kind: 'generated', id: 'dawn' } };
    expect(parseLaunchCache(JSON.stringify(value))).toEqual(value);
    const photo = { userId: 'usr_2', show: false, wallpaper: { kind: 'bundled', id: 'fjord' } };
    expect(parseLaunchCache(JSON.stringify(photo))).toEqual(photo);
  });

  it('treats a missing or damaged value as no answer', () => {
    expect(parseLaunchCache(null)).toBeNull();
    expect(parseLaunchCache(undefined)).toBeNull();
    expect(parseLaunchCache('')).toBeNull();
    expect(parseLaunchCache('1')).toBeNull();
    expect(parseLaunchCache('{not json')).toBeNull();
    expect(
      parseLaunchCache(
        JSON.stringify({ userId: 'u', show: 'yes', wallpaper: { kind: 'generated', id: 'a' } }),
      ),
    ).toBeNull();
    expect(parseLaunchCache(JSON.stringify({ show: true }))).toBeNull();
    // Without whose answer it was (an older value).
    expect(
      parseLaunchCache(JSON.stringify({ show: true, wallpaper: { kind: 'generated', id: 'a' } })),
    ).toBeNull();
    expect(
      parseLaunchCache(
        JSON.stringify({ userId: 'u', show: true, wallpaper: { kind: 'upload', id: 'a' } }),
      ),
    ).toBeNull();
  });
});

describe('parseLaunchCache layout', () => {
  const base = { userId: 'u', show: true, wallpaper: { kind: 'generated', id: 'dawn' } };

  it('keeps a measured layout', () => {
    expect(
      parseLaunchCache(JSON.stringify({ ...base, layout: { cards: 3, cardHeight: 160.4 } }))
        ?.layout,
    ).toEqual({ cards: 3, cardHeight: 160 });
  });

  it('drops a damaged layout but keeps the answer', () => {
    for (const layout of [
      { cards: -1, cardHeight: 100 },
      { cards: 2 },
      { cards: 1.5, cardHeight: 9 },
      'x',
    ]) {
      const parsed = parseLaunchCache(JSON.stringify({ ...base, layout }));
      expect(parsed?.show).toBe(true);
      expect(parsed?.layout).toBeUndefined();
    }
  });
});

describe('launchCacheFor', () => {
  const cache = {
    userId: 'usr_1',
    show: true,
    wallpaper: { kind: 'generated' as const, id: 'dawn' },
  };

  it("uses the last person's answer before the session is known", () => {
    expect(launchCacheFor(cache, undefined)).toBe(cache);
  });

  it('uses it for the same person, and not for someone else', () => {
    expect(launchCacheFor(cache, 'usr_1')).toBe(cache);
    expect(launchCacheFor(cache, 'usr_2')).toBeNull();
    expect(launchCacheFor(null, undefined)).toBeNull();
  });
});
