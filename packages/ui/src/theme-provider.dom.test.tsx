// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment jsdom
import { BUILT_IN_THEMES, defaultTheme } from '@cophrase/theme';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyCachedTheme, readCachedTheme, ThemeProvider, useTheme } from './theme-provider.tsx';

const KEY = 'cophrase.color-scheme';
const paper = BUILT_IN_THEMES.find((theme) => theme.id === 'paper')!;
const frost = BUILT_IN_THEMES.find((theme) => theme.id === 'frost')!;
const styleText = () => document.getElementById('cophrase-theme')?.textContent ?? '';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof globalThis.matchMedia;
  localStorage.clear();
  document.getElementById('cophrase-theme')?.remove();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function ThemeName() {
  return <span data-testid="name">{useTheme().theme.name}</span>;
}

describe('first-paint theme cache', () => {
  it('reads a valid cached theme and ignores anything else', () => {
    expect(readCachedTheme()).toBeUndefined();
    localStorage.setItem(`${KEY}.theme`, '{not json');
    expect(readCachedTheme()).toBeUndefined();
    localStorage.setItem(`${KEY}.theme`, JSON.stringify({ ...paper, colors: { light: {} } }));
    expect(readCachedTheme()).toBeUndefined();
    localStorage.setItem(`${KEY}.theme`, JSON.stringify(paper));
    expect(readCachedTheme()).toEqual(paper);
  });

  it('paints the cached theme and density before React, the default without a cache', () => {
    applyCachedTheme();
    expect(styleText()).toContain(defaultTheme.colors.light.surfaceApp);

    localStorage.setItem(`${KEY}.theme`, JSON.stringify(paper));
    localStorage.setItem(`${KEY}.density`, 'compact');
    applyCachedTheme();
    expect(styleText()).toContain(`--cp-surface-app: ${paper.colors.light.surfaceApp}`);
    expect(styleText()).toContain(`--cp-row-height: ${paper.density.compact.rowHeight}`);
  });

  it('starts the provider from the cache, then the synced theme replaces and refreshes it', () => {
    localStorage.setItem(`${KEY}.theme`, JSON.stringify(paper));
    act(() =>
      root.render(
        <ThemeProvider>
          <ThemeName />
        </ThemeProvider>,
      ),
    );
    expect(container.textContent).toBe('Paper');

    act(() =>
      root.render(
        <ThemeProvider syncedTheme={frost}>
          <ThemeName />
        </ThemeProvider>,
      ),
    );
    expect(container.textContent).toBe('Frost');
    expect(readCachedTheme()).toEqual(frost);
    expect(styleText()).toContain(frost.colors.light.surfaceApp);
  });

  it('does not touch storage when persistence is off', () => {
    act(() =>
      root.render(
        <ThemeProvider storageKey={null} syncedTheme={frost}>
          <ThemeName />
        </ThemeProvider>,
      ),
    );
    expect(localStorage.getItem(`${KEY}.theme`)).toBeNull();
  });
});
