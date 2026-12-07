// SPDX-License-Identifier: AGPL-3.0-only

// The whole app in jsdom over the fake server, for tests that check where the sample extension's
// points show. jsdom has no layout, media queries or observers; the stand-ins below give the
// screens a fixed 1200×800 box so lists render their rows. Imported by tests only.
import { FakeServer, type FakeModule } from '@cophrase/client/testing';
import type { Transport } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { act } from 'react';
import { expect } from 'vitest';
import { mountApp } from '../mount.tsx';
import { SAMPLE_MARKERS } from './sample.testing.tsx';
import type { AppExtension } from './types.ts';

class NoObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}

function installBrowserStandIns(): void {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.scrollTo = () => {};
  window.matchMedia = (query: string) =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: () => false,
    }) as MediaQueryList;
  Object.assign(globalThis, { ResizeObserver: NoObserver, IntersectionObserver: NoObserver });
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.scrollTo = () => {};
  for (const [name, size] of [
    ['clientHeight', 800],
    ['clientWidth', 1200],
  ] as const)
    Object.defineProperty(Element.prototype, name, { configurable: true, get: () => size });
}

/** How long a whole-app test waits for the screen it expects. */
export const APP_WAIT = 10_000;

/** The per-test timeout of the whole-app test files: several waits of up to `APP_WAIT`. */
export const APP_TEST_TIMEOUT = 30_000;

/**
 * Lets the app's queries, live collections and timers run, in short steps inside `act`, until
 * `check` passes (returns without throwing). Throws `check`'s last error after `timeout`.
 */
export async function waitUntil(check: () => void, timeout = APP_WAIT): Promise<void> {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      check();
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

/** Waits until `selector` matches an element, and returns it. */
export async function shown(selector: string): Promise<Element> {
  await waitUntil(() => expect(document.querySelector(selector)).not.toBeNull());
  return document.querySelector(selector)!;
}

/**
 * Goes to `path` as the browser's back and forward do, then waits until `ready` passes: a sign
 * of the page `path` leads to, so a check for something absent runs on that page.
 */
export async function go(path: string, ready: () => void): Promise<void> {
  act(() => {
    window.history.pushState({}, '', path);
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await waitUntil(ready);
}

/** Clicks an element inside `act`, then waits until `ready` passes. */
export async function click(element: Element | null | undefined, ready: () => void): Promise<void> {
  expect(element).toBeInstanceOf(HTMLElement);
  act(() => {
    // Menus open on the pointer events that come before a click.
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup'])
      element!.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 }));
    (element as HTMLElement).click();
  });
  await waitUntil(ready);
}

/** A `ready` check: `selector` matches an element. */
export const has = (selector: string) => () =>
  expect(document.querySelector(selector)).not.toBeNull();

/** A `ready` check: `selector` matches nothing. */
export const lacks = (selector: string) => () =>
  expect(document.querySelector(selector)).toBeNull();

/**
 * Mounts the app once with `extensions`, at `path`, over a fake server with mail, calendar and
 * `modules` (as the in-page development server answers). Once per test file: `mountApp` has no
 * unmount, and the app keeps module-level state.
 */
export async function mountWithFakeServer(options: {
  extensions: readonly AppExtension[];
  modules?: readonly FakeModule[];
  path: string;
  /** A sign that the first page finished loading. */
  ready: () => void;
  organizationId?: Id<'org'>;
}): Promise<{ server: FakeServer; root: HTMLElement }> {
  installBrowserStandIns();
  const server = new FakeServer({
    deployment: 'embedded',
    mail: { threads: 5 },
    calendar: true,
    modules: options.modules ?? [],
    ...(options.organizationId ? { organizationId: options.organizationId } : {}),
  });
  const base = server.transport();
  const transport: Transport = {
    ...base,
    blobUrl: (path) => server.mail?.blobDataUrl(path) ?? base.blobUrl(path),
  };
  const root = document.createElement('div');
  document.body.append(root);
  window.history.pushState({}, '', options.path);
  act(() => {
    mountApp(root, {
      transport,
      onboarding: false,
      extensions: options.extensions,
    });
  });
  await waitUntil(options.ready);
  return { server, root };
}

/** The `data-testid` of every sample marker in `scope`, in document order. */
export function sampleMarkers(scope: ParentNode = document): string[] {
  return [...scope.querySelectorAll(SAMPLE_MARKERS)].map(
    (element) => element.getAttribute('data-testid') ?? '',
  );
}
