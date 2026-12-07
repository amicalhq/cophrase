// SPDX-License-Identifier: AGPL-3.0-only

// The checked-in CLDR Windows → IANA table: known mappings, valid IANA names, and the generator's
// parser on a small document.
import { describe, expect, it } from 'vitest';
import { parseWindowsZones } from '../scripts/generate-windows-zones.ts';
import {
  WINDOWS_TO_IANA,
  WINDOWS_ZONES_SOURCE,
  ianaFromWindows,
} from '../src/time/windows-zones.ts';

describe('Windows time zone table', () => {
  it('maps the zones Graph commonly sends', () => {
    expect(ianaFromWindows('Pacific Standard Time')).toBe('America/Los_Angeles');
    expect(ianaFromWindows('Eastern Standard Time')).toBe('America/New_York');
    expect(ianaFromWindows('GMT Standard Time')).toBe('Europe/London');
    expect(ianaFromWindows('W. Europe Standard Time')).toBe('Europe/Berlin');
    expect(ianaFromWindows('Lord Howe Standard Time')).toBe('Australia/Lord_Howe');
    expect(ianaFromWindows('Samoa Standard Time')).toBe('Pacific/Apia');
    expect(['Asia/Calcutta', 'Asia/Kolkata']).toContain(ianaFromWindows('India Standard Time'));
    expect(ianaFromWindows('UTC')).toBe('Etc/UTC');
  });

  it('returns null for unknown and custom names', () => {
    expect(ianaFromWindows('tzone://Microsoft/Custom')).toBeNull();
    expect(ianaFromWindows('Not A Zone')).toBeNull();
    expect(ianaFromWindows('toString')).toBeNull();
  });

  it('names only zones the runtime knows, from a pinned CLDR release', () => {
    expect(WINDOWS_ZONES_SOURCE).toMatch(/\/cldr\/release-\d+\//);
    expect(Object.keys(WINDOWS_TO_IANA).length).toBeGreaterThan(130);
    for (const [windows, iana] of Object.entries(WINDOWS_TO_IANA)) {
      expect(
        () => new Intl.DateTimeFormat('en', { timeZone: iana }),
        `${windows} → ${iana}`,
      ).not.toThrow();
    }
  });

  it('parses territory 001 entries only', () => {
    const parsed = parseWindowsZones(`
      <mapTimezones otherVersion="7e11800" typeVersion="2021a">
        <mapZone other="Hawaiian Standard Time" territory="001" type="Pacific/Honolulu"/>
        <mapZone other="Hawaiian Standard Time" territory="US" type="Pacific/Honolulu"/>
        <mapZone other="A &amp; B Time" territory="001" type="Etc/GMT+1 Etc/GMT+2"/>
      </mapTimezones>`);
    expect(parsed.typeVersion).toBe('2021a');
    expect([...parsed.zones]).toEqual([
      ['Hawaiian Standard Time', 'Pacific/Honolulu'],
      ['A & B Time', 'Etc/GMT+1'],
    ]);
    expect(() => parseWindowsZones('<supplementalData/>')).toThrow();
  });
});
