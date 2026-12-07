// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { resolveTimeZone } from './zones.ts';

// A sample of the CLDR windowsZones.xml mapping (territory 001).
const WINDOWS = {
  'Eastern Standard Time': 'America/New_York',
  'GMT Standard Time': 'Europe/London',
  'India Standard Time': 'Asia/Kolkata',
  'Lord Howe Standard Time': 'Australia/Lord_Howe',
  'Samoa Standard Time': 'Pacific/Apia',
  'Broken Standard Time': 'Not/A_Zone',
};

describe('resolveTimeZone', () => {
  it('takes IANA names first', () => {
    expect(resolveTimeZone('Europe/London', { windows: WINDOWS })).toBe('Europe/London');
    expect(resolveTimeZone('UTC', { windows: WINDOWS })).toBe('UTC');
    expect(resolveTimeZone(' Asia/Kolkata ', { windows: WINDOWS })).toBe('Asia/Kolkata');
  });

  it('maps Windows names through the table, ignoring case', () => {
    expect(resolveTimeZone('Eastern Standard Time', { windows: WINDOWS })).toBe('America/New_York');
    expect(resolveTimeZone('samoa standard time', { windows: WINDOWS })).toBe('Pacific/Apia');
    expect(
      resolveTimeZone('India Standard Time', { windows: new Map(Object.entries(WINDOWS)) }),
    ).toBe('Asia/Kolkata');
  });

  it('returns null for custom, unmapped, empty and unknown targets', () => {
    expect(resolveTimeZone('tzone://Microsoft/Custom', { windows: WINDOWS })).toBeNull();
    expect(resolveTimeZone('Atlantis Standard Time', { windows: WINDOWS })).toBeNull();
    expect(resolveTimeZone('Broken Standard Time', { windows: WINDOWS })).toBeNull();
    expect(resolveTimeZone('', { windows: WINDOWS })).toBeNull();
    expect(resolveTimeZone(null, { windows: WINDOWS })).toBeNull();
    expect(resolveTimeZone(undefined, { windows: WINDOWS })).toBeNull();
    expect(resolveTimeZone('toString', { windows: WINDOWS })).toBeNull();
  });

  it('defaults to the checked-in CLDR table', () => {
    expect(resolveTimeZone('Pacific Standard Time')).toBe('America/Los_Angeles');
    expect(resolveTimeZone('lord howe standard time')).toBe('Australia/Lord_Howe');
    expect(resolveTimeZone('W. Europe Standard Time')).toBe('Europe/Berlin');
    expect(resolveTimeZone('Not A Zone')).toBeNull();
  });

  it("reads Graph's tzone://Microsoft/Utc as UTC", () => {
    expect(resolveTimeZone('tzone://Microsoft/Utc', { windows: WINDOWS })).toBe('UTC');
  });
});
