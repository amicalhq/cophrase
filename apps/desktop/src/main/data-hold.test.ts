// SPDX-License-Identifier: AGPL-3.0-only

// The data hold marker: written whole, removed, and read tolerantly (an unreadable marker holds).
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DATA_HOLD_FILE, createDataHold, dataHoldNotice, readDataHold } from './data-hold.ts';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cophrase-data-hold-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('data hold', () => {
  it('has no hold without a marker', () => {
    expect(createDataHold(dir).current()).toBeNull();
  });

  it('sets, replaces and clears the hold, leaving only the marker behind', async () => {
    const hold = createDataHold(dir, () => new Date('2026-12-01T10:00:00.000Z'));
    await hold.set('A restore is copying files.');
    expect(hold.current()).toEqual({
      reason: 'A restore is copying files.',
      since: '2026-12-01T10:00:00.000Z',
    });
    await hold.set('Another reason');
    expect(hold.current()?.reason).toBe('Another reason');
    expect(readdirSync(dir)).toEqual([DATA_HOLD_FILE]);
    await hold.clear();
    expect(hold.current()).toBeNull();
    expect(readdirSync(dir)).toEqual([]);
    // Clearing again is harmless.
    await hold.clear();
  });

  it('refuses an empty reason', async () => {
    await expect(createDataHold(dir).set('  ')).rejects.toThrow();
    expect(readdirSync(dir)).toEqual([]);
  });

  it('counts a marker it cannot read as held', () => {
    const path = join(dir, DATA_HOLD_FILE);
    for (const body of ['', 'not json', 'null', '{"since":"2026-12-01"}', '{"reason":""}']) {
      writeFileSync(path, body);
      expect(readDataHold(path), body).toMatchObject({ since: null });
      expect(readDataHold(path)?.reason.length).toBeGreaterThan(0);
    }
    rmSync(path);
    // A directory where the marker should be.
    mkdirSync(path);
    expect(readDataHold(path)).not.toBeNull();
  });

  it('keeps a readable reason and drops a bad date', () => {
    const path = join(dir, DATA_HOLD_FILE);
    writeFileSync(path, JSON.stringify({ reason: 'Copying', since: 'yesterday' }));
    expect(readDataHold(path)).toEqual({ reason: 'Copying', since: null });
  });

  it('tells the user the reason and where the marker is', () => {
    const { message, detail } = dataHoldNotice({ reason: 'Copying', since: null }, '/data/x.json');
    expect(message).toContain('can’t open');
    expect(detail).toContain('Copying');
    expect(detail).toContain('/data/x.json');
  });
});
