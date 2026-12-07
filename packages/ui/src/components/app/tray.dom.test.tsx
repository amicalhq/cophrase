// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exitCopyOf, TrayBar, TrayPanel, type TrayEntry } from './tray.tsx';

let container: HTMLDivElement;
let root: Root;
/** jsdom has no layout: the width the tray measures. */
let width = 1000;
Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
  configurable: true,
  get: () => width,
});

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (globalThis as { CSS?: { escape?: (s: string) => string } }).CSS ??= {};
  globalThis.CSS.escape ??= (s: string) => s.replace(/["\\]/g, '\\$&');
  width = 1000;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.replaceChildren();
});

const entry = (id: string, extra: Partial<TrayEntry> = {}): TrayEntry => ({
  id,
  icon: null,
  label: id,
  onOpen: vi.fn(),
  onClose: vi.fn(),
  ...extra,
});

const item = (id: string) =>
  container.querySelector<HTMLButtonElement>(`[data-tray-item="${id}"]`)!;

function key(target: Element, name: string) {
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true }));
  });
}

describe('TrayBar keyboard', () => {
  it('moves with arrows, wraps, and keeps one tab stop', () => {
    const items = [entry('a'), entry('b')];
    const end = [entry('ai')];
    act(() => root.render(<TrayBar items={items} end={end} />));
    item('a').focus();
    key(item('a'), 'ArrowRight');
    expect(document.activeElement).toBe(item('b'));
    key(item('b'), 'End');
    expect(document.activeElement).toBe(item('ai'));
    key(item('ai'), 'ArrowRight');
    expect(document.activeElement).toBe(item('a'));
    act(() => root.render(<TrayBar items={items} end={end} />));
    expect(
      [...container.querySelectorAll('[data-tray-item]')].map((el) => (el as HTMLElement).tabIndex),
    ).toEqual([0, -1, -1]);
  });

  it('Delete closes the focused item, unless it opts out', () => {
    const a = entry('a');
    const chat = entry('chat', { keyboardClose: false });
    act(() => root.render(<TrayBar items={[a]} end={[chat]} />));
    expect(item('a').getAttribute('aria-keyshortcuts')).toBe('Delete');
    expect(item('chat').hasAttribute('aria-keyshortcuts')).toBe(false);
    item('a').focus();
    key(item('a'), 'Delete');
    expect(a.onClose).toHaveBeenCalledOnce();
    item('chat').focus();
    key(item('chat'), 'Backspace');
    expect(chat.onClose).not.toHaveBeenCalled();
  });

  it('Esc hands focus back; keys from elsewhere (a portaled menu) are ignored', () => {
    const onEscape = vi.fn();
    act(() => root.render(<TrayBar items={[entry('a')]} onEscape={onEscape} />));
    item('a').focus();
    key(item('a'), 'Escape');
    expect(onEscape).toHaveBeenCalledOnce();
    // A key from a non-item element inside the bar's React tree.
    const bar = container.querySelector('[data-slot=tray]')!;
    key(bar, 'Escape');
    expect(onEscape).toHaveBeenCalledOnce();
  });

  it('marks an item that needs attention', () => {
    act(() =>
      root.render(<TrayBar items={[entry('a', { alert: 'Not saved', testId: 'tray-draft' })]} />),
    );
    expect(container.querySelector('[data-testid="tray-draft-alert"]')).not.toBeNull();
    expect(item('a').title).toContain('Not saved');
  });

  it('shows a notice above the row, outside the toolbar, and keeps an open panel’s room instead', () => {
    const notice = <span data-testid="notice">Reply</span>;
    act(() => root.render(<TrayBar items={[]} end={[entry('chat', { panel: 'chat', notice })]} />));
    const shown = container.querySelector('[data-testid=notice]');
    expect(shown).not.toBeNull();
    expect(shown!.closest('[role=toolbar]')).toBeNull();
    expect(container.querySelector('[data-panel-open]')).toBeNull();
    act(() =>
      root.render(
        <TrayBar items={[]} end={[entry('chat', { panel: 'chat', notice, active: true })]} />,
      ),
    );
    expect(container.querySelector('[data-testid=notice]')).toBeNull();
    expect(container.querySelector('[data-tray-key=chat]')!.hasAttribute('data-panel-open')).toBe(
      true,
    );
  });

  it('puts the overflow behind +N, keyboard reachable', () => {
    // Room for one item: both go behind "+N".
    width = 200;
    act(() => root.render(<TrayBar items={[entry('a'), entry('b')]} />));
    const more = container.querySelector<HTMLButtonElement>('[data-testid="tray-more"]')!;
    expect(more.textContent).toBe('+2');
    expect(more.tabIndex).toBe(0);
  });
});

function Counter() {
  const [count, setCount] = useState(0);
  return (
    <button type="button" data-testid="counter" onClick={() => setCount((n) => n + 1)}>
      {count}
    </button>
  );
}

describe('TrayPanel', () => {
  it('switching to full screen keeps the content mounted', () => {
    const render = (fullscreen: boolean) =>
      act(() =>
        root.render(
          <TrayPanel anchor="x" align="start" fullscreen={fullscreen}>
            <Counter />
          </TrayPanel>,
        ),
      );
    render(false);
    act(() => container.querySelector<HTMLButtonElement>('[data-testid=counter]')!.click());
    render(true);
    expect(container.querySelector('[data-slot=tray-panel]')!.hasAttribute('data-fullscreen')).toBe(
      true,
    );
    expect(container.querySelector('[data-testid=counter]')!.textContent).toBe('1');
    render(false);
    expect(container.querySelector('[data-testid=counter]')!.textContent).toBe('1');
  });

  it('sits in its item’s place: bottom edges level, right edges level, never past the window', () => {
    const anchor = document.createElement('div');
    anchor.dataset.trayKey = 'x';
    anchor.getBoundingClientRect = () =>
      ({ left: 600, right: 900, top: 742, bottom: 770, width: 300, height: 28 }) as DOMRect;
    document.body.append(anchor);
    const html = document.documentElement;
    vi.spyOn(html, 'clientWidth', 'get').mockReturnValue(1000);
    vi.spyOn(html, 'clientHeight', 'get').mockReturnValue(800);
    act(() =>
      root.render(
        <TrayPanel anchor="x" align="end">
          <Counter />
        </TrayPanel>,
      ),
    );
    const panel = container.querySelector<HTMLElement>('[data-slot=tray-panel]')!;
    expect(panel.style.right).toBe('100px');
    expect(panel.style.bottom).toBe('30px');
    vi.restoreAllMocks();
  });

  it('the fade-out copy is inert, without ids, test ids or frames', () => {
    const node = document.createElement('div');
    node.innerHTML =
      '<section data-testid="composer" data-composer-key="k" id="a"><input id="b" data-testid="subject"><iframe class="frame"></iframe></section>';
    document.body.append(node);
    const copy = exitCopyOf(node);
    expect(copy.inert).toBe(true);
    expect(copy.getAttribute('aria-hidden')).toBe('true');
    expect(copy.querySelector('[id],[data-testid],[data-composer-key],iframe')).toBeNull();
    expect(copy.querySelector('.frame')).not.toBeNull();
  });

  it('leaves no copy under reduced motion', async () => {
    const matchMedia = vi.fn(() => ({ matches: true }));
    vi.stubGlobal('matchMedia', matchMedia);
    act(() =>
      root.render(
        <TrayPanel anchor="x" align="start">
          <Counter />
        </TrayPanel>,
      ),
    );
    act(() => root.render(null));
    await Promise.resolve();
    expect(document.querySelector('[data-exiting]')).toBeNull();
    vi.unstubAllGlobals();
  });
});
