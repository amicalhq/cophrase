// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { formatLocal, parseLocal, toNaiveMs } from './local.ts';
import { forAll } from './prng.test-helper.ts';
import {
  instantToZoned,
  isValidTimeZone,
  offsetAt,
  resolveZoned,
  zonedToInstant,
} from './zoned.ts';

const iso = (value: string, zone: string) => zonedToInstant(parseLocal(value), zone).toISOString();
const status = (value: string, zone: string) => resolveZoned(parseLocal(value), zone).status;
const local = (instant: string, zone: string) =>
  formatLocal(instantToZoned(new Date(instant), zone));

// DST corpora. Each row: zone, wall-clock time, expected instant, expected status.
const CORPUS: [string, string, string, 'exact' | 'gap' | 'overlap'][] = [
  // New York 2025: spring forward 02:00 → 03:00 on Mar 9, fall back 02:00 → 01:00 on Nov 2.
  ['America/New_York', '2025-03-09T01:59:59', '2025-03-09T06:59:59.000Z', 'exact'],
  ['America/New_York', '2025-03-09T02:00:00', '2025-03-09T07:00:00.000Z', 'gap'],
  ['America/New_York', '2025-03-09T02:30:00', '2025-03-09T07:30:00.000Z', 'gap'],
  ['America/New_York', '2025-03-09T03:00:00', '2025-03-09T07:00:00.000Z', 'exact'],
  ['America/New_York', '2025-11-02T00:59:59', '2025-11-02T04:59:59.000Z', 'exact'],
  ['America/New_York', '2025-11-02T01:00:00', '2025-11-02T05:00:00.000Z', 'overlap'],
  ['America/New_York', '2025-11-02T01:30:00', '2025-11-02T05:30:00.000Z', 'overlap'],
  ['America/New_York', '2025-11-02T02:00:00', '2025-11-02T07:00:00.000Z', 'exact'],
  // London 2025: 01:00 → 02:00 on Mar 30, 02:00 → 01:00 on Oct 26.
  ['Europe/London', '2025-03-30T00:59:59', '2025-03-30T00:59:59.000Z', 'exact'],
  ['Europe/London', '2025-03-30T01:30:00', '2025-03-30T01:30:00.000Z', 'gap'],
  ['Europe/London', '2025-03-30T02:00:00', '2025-03-30T01:00:00.000Z', 'exact'],
  ['Europe/London', '2025-10-26T01:30:00', '2025-10-26T00:30:00.000Z', 'overlap'],
  ['Europe/London', '2025-10-26T02:00:00', '2025-10-26T02:00:00.000Z', 'exact'],
  // Lord Howe: a 30-minute shift. +10:30 ⇄ +11. DST ends Apr 6 2025 (02:00 → 01:30), starts
  // Oct 5 2025 (02:00 → 02:30).
  ['Australia/Lord_Howe', '2025-04-06T01:29:59', '2025-04-05T14:29:59.000Z', 'exact'],
  ['Australia/Lord_Howe', '2025-04-06T01:45:00', '2025-04-05T14:45:00.000Z', 'overlap'],
  ['Australia/Lord_Howe', '2025-04-06T02:00:00', '2025-04-05T15:30:00.000Z', 'exact'],
  ['Australia/Lord_Howe', '2025-10-05T01:59:59', '2025-10-04T15:29:59.000Z', 'exact'],
  ['Australia/Lord_Howe', '2025-10-05T02:15:00', '2025-10-04T15:45:00.000Z', 'gap'],
  ['Australia/Lord_Howe', '2025-10-05T02:30:00', '2025-10-04T15:30:00.000Z', 'exact'],
  // Kolkata: +05:30, no DST.
  ['Asia/Kolkata', '2025-03-09T02:30:00', '2025-03-08T21:00:00.000Z', 'exact'],
  ['Asia/Kolkata', '2025-11-02T01:30:00', '2025-11-01T20:00:00.000Z', 'exact'],
  ['Asia/Kolkata', '2025-01-01T00:00:00', '2024-12-31T18:30:00.000Z', 'exact'],
  // Apia 2011: Samoa skipped 2011-12-30 (−10 → +14 at midnight).
  ['Pacific/Apia', '2011-12-29T23:59:59', '2011-12-30T09:59:59.000Z', 'exact'],
  ['Pacific/Apia', '2011-12-30T00:00:00', '2011-12-30T10:00:00.000Z', 'gap'],
  ['Pacific/Apia', '2011-12-30T12:00:00', '2011-12-30T22:00:00.000Z', 'gap'],
  ['Pacific/Apia', '2011-12-30T23:59:59', '2011-12-31T09:59:59.000Z', 'gap'],
  ['Pacific/Apia', '2011-12-31T00:00:00', '2011-12-30T10:00:00.000Z', 'exact'],
  // Kathmandu moved from +05:30 to +05:45 at 1986-01-01 00:00 (a 15-minute gap).
  ['Asia/Kathmandu', '1986-01-01T00:07:00', '1985-12-31T18:37:00.000Z', 'gap'],
  ['Asia/Kathmandu', '1986-01-01T00:15:00', '1985-12-31T18:30:00.000Z', 'exact'],
  // Kiritimati skipped 1994-12-31 (−10 → +14).
  ['Pacific/Kiritimati', '1994-12-31T12:00:00', '1994-12-31T22:00:00.000Z', 'gap'],
  ['Pacific/Kiritimati', '1995-01-01T00:00:00', '1994-12-31T10:00:00.000Z', 'exact'],
];

describe('zonedToInstant', () => {
  it.each(CORPUS)('%s %s → %s (%s)', (zone, wall, instant, expected) => {
    expect(iso(wall, zone)).toBe(instant);
    expect(status(wall, zone)).toBe(expected);
  });

  it('moves a gap time forward by the gap length', () => {
    expect(local('2025-03-09T07:30:00Z', 'America/New_York')).toBe('2025-03-09T03:30:00');
    expect(local('2025-10-04T15:45:00Z', 'Australia/Lord_Howe')).toBe('2025-10-05T02:45:00');
    expect(local('2011-12-30T22:00:00Z', 'Pacific/Apia')).toBe('2011-12-31T12:00:00');
  });

  it('works in UTC and fixed zones', () => {
    expect(iso('2025-06-01T12:00:00', 'UTC')).toBe('2025-06-01T12:00:00.000Z');
    expect(iso('2025-06-01T12:00:00', 'Etc/GMT+5')).toBe('2025-06-01T17:00:00.000Z');
  });

  it('keeps years below 100 literal', () => {
    expect(iso('0099-06-01T00:00:00', 'UTC')).toBe('0099-06-01T00:00:00.000Z');
  });
});

describe('instantToZoned and offsets', () => {
  it('reads both sides of each transition', () => {
    expect(local('2025-11-02T05:30:00Z', 'America/New_York')).toBe('2025-11-02T01:30:00');
    expect(local('2025-11-02T06:30:00Z', 'America/New_York')).toBe('2025-11-02T01:30:00');
    expect(offsetAt(new Date('2025-11-02T05:30:00Z'), 'America/New_York')).toBe(-4 * 3600_000);
    expect(offsetAt(new Date('2025-11-02T06:30:00Z'), 'America/New_York')).toBe(-5 * 3600_000);
    expect(offsetAt(new Date('2011-12-30T09:00:00Z'), 'Pacific/Apia')).toBe(-10 * 3600_000);
    expect(offsetAt(new Date('2011-12-30T11:00:00Z'), 'Pacific/Apia')).toBe(14 * 3600_000);
    expect(offsetAt(new Date('2025-01-01T00:00:00Z'), 'Australia/Lord_Howe')).toBe(11 * 3600_000);
    expect(offsetAt(new Date('2025-07-01T00:00:00Z'), 'Australia/Lord_Howe')).toBe(10.5 * 3600_000);
  });

  it('validates zone names', () => {
    expect(isValidTimeZone('America/New_York')).toBe(true);
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('Eastern Standard Time')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);
    expect(isValidTimeZone('Mars/Olympus_Mons')).toBe(false);
  });
});

const ZONES = [
  'America/New_York',
  'Europe/London',
  'Australia/Lord_Howe',
  'Asia/Kolkata',
  'Pacific/Apia',
  'America/Sao_Paulo',
  'Pacific/Chatham',
];
const FROM = Date.UTC(1990, 0, 1);
const TO = Date.UTC(2040, 0, 1);

describe('properties', () => {
  it('an instant read in a zone resolves back to itself unless its wall-clock time repeats', () => {
    forAll(0x5eed01, 3000, (r) => {
      const zone = r.pick(ZONES);
      const t = Math.floor((FROM + r.next() * (TO - FROM)) / 1000) * 1000;
      const wall = instantToZoned(t, zone);
      const back = resolveZoned(wall, zone);
      if (back.status === 'overlap') {
        expect(back.instant.getTime()).toBeLessThanOrEqual(t);
        expect(formatLocal(instantToZoned(back.instant, zone))).toBe(formatLocal(wall));
      } else {
        expect(back.status).toBe('exact');
        expect(back.instant.getTime()).toBe(t);
      }
    });
  });

  it('a wall-clock time resolves to an instant that reads back as itself, later (gap) or the first of two (overlap)', () => {
    forAll(0x5eed02, 3000, (r) => {
      const zone = r.pick(ZONES);
      const naive = Math.floor((FROM + r.next() * (TO - FROM)) / 1000) * 1000;
      const wall = instantToZoned(naive, 'UTC');
      const { instant, status: kind } = resolveZoned(wall, zone);
      const readBack = toNaiveMs(instantToZoned(instant, zone));
      if (kind === 'gap') {
        expect(readBack).toBeGreaterThan(naive);
        // Forward by exactly the gap: the offset jump at the transition.
        const jump = offsetAt(instant, zone) - offsetAt(instant.getTime() - 86_400_000, zone);
        expect(readBack - naive).toBe(jump);
      } else {
        expect(readBack).toBe(naive);
      }
      if (kind === 'overlap') {
        // An earlier instant one hour (or 30 minutes) back reads as a different time.
        const earlier = instant.getTime() - 30 * 60_000;
        expect(toNaiveMs(instantToZoned(earlier, zone))).toBeLessThan(naive);
      }
    });
  });
});
