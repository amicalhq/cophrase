// SPDX-License-Identifier: AGPL-3.0-only

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GLASS_PANEL_ALPHA, glassContrastIssues, glassPanel } from './glass.ts';
import { BUILT_IN_THEMES } from './presets.ts';

describe('frosted panels', () => {
  it.each(BUILT_IN_THEMES.flatMap((t) => (['light', 'dark'] as const).map((m) => [t.id, m])))(
    '%s %s keeps card text at AA over black and white backdrops',
    (id, mode) => {
      const theme = BUILT_IN_THEMES.find((t) => t.id === id)!;
      expect(glassContrastIssues(theme.colors[mode as 'light' | 'dark'])).toEqual([]);
    },
  );

  it('uses the panel color at the glass alpha', () => {
    expect(glassPanel({ surfacePanel: 'oklch(1 0 0)' })).toBe(
      `oklch(1 0 0 / ${GLASS_PANEL_ALPHA})`,
    );
  });

  it('matches the home-card utility', () => {
    const css = readFileSync(new URL('../../ui/src/styles/globals.css', import.meta.url), 'utf8');
    const percent = `${Math.round(GLASS_PANEL_ALPHA * 100)}%`;
    expect(css).toContain(`color-mix(in oklch, var(--cp-surface-panel) ${percent}, transparent)`);
  });
});
