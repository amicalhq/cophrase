// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { clockLine, zoneName } from '../src/skills/ask.ts';

const NOW = Date.parse('2026-12-02T18:24:00Z');

describe('the clock line of an Ask AI prompt', () => {
  it('names the zone by its name, not the city in its ID', () => {
    const line = clockLine({ now: NOW, timeZone: 'America/Cambridge_Bay' });
    expect(line).toContain('Mountain Standard Time (America/Cambridge_Bay)');
    expect(line).toContain('call it Mountain Standard Time, not by the city in its ID');
    expect(line).toContain('Wednesday, December 2, 2026 at 11:24 AM');
  });

  it('falls back to the ID for a zone it cannot name', () => {
    expect(zoneName(NOW, 'Not/AZone')).toBe('Not/AZone');
  });
});
