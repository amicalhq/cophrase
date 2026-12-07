// SPDX-License-Identifier: AGPL-3.0-only

// The DMG maker's native addons: a `.node` file in build/Release counts as built, and outside
// macOS nothing is compiled.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { addonBuilt, ensureDmgNatives } from './dmg-natives.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('DMG maker native addons', () => {
  it('counts an addon built only once its .node file exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cophrase-dmg-'));
    dirs.push(dir);
    expect(addonBuilt(dir)).toBe(false);
    mkdirSync(join(dir, 'build', 'Release'), { recursive: true });
    expect(addonBuilt(dir)).toBe(false);
    writeFileSync(join(dir, 'build', 'Release', 'volume.node'), '');
    expect(addonBuilt(dir)).toBe(true);
  });

  it('compiles nothing outside macOS', async () => {
    await expect(ensureDmgNatives('/nonexistent', 'linux')).resolves.toBeUndefined();
  });
});
