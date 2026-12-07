// SPDX-License-Identifier: AGPL-3.0-only

import type { FakeServer } from '@cophrase/client/testing';
import {
  defaultUserSetting,
  SETTINGS_COMMANDS,
  type HttpMethod,
  type ServerEvent,
  type UserSettingValue,
} from '@cophrase/contracts';
import type { BrowserContext, Page } from '@playwright/test';

export const API_URL = 'http://localhost:4400';

declare global {
  interface Window {
    /** Installed by mockApi: deliver a server event to this page's event stream. */
    __cophraseEmit?: (event: unknown) => void;
  }
}

/**
 * Replaces `EventSource` in the page with one the test drives, because route-fulfilled
 * responses cannot stream. Each instance opens on the next tick; `__cophraseEmit` sends a
 * server event to every open instance.
 */
export function installEventSource() {
  const sources = new Set<EventTarget & { readyState: number }>();
  class TestEventSource extends EventTarget {
    readyState = 0;
    readonly url: string;
    readonly withCredentials: boolean;
    constructor(url: string, init?: { withCredentials?: boolean }) {
      super();
      this.url = url;
      this.withCredentials = init?.withCredentials ?? false;
      sources.add(this);
      setTimeout(() => {
        if (this.readyState === 2) return;
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
      }, 0);
    }
    close() {
      this.readyState = 2;
      sources.delete(this);
    }
  }
  window.EventSource = TestEventSource as unknown as typeof EventSource;
  window.__cophraseEmit = (event) => {
    for (const source of sources) {
      source.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }));
    }
  };
}

export interface MockApiOptions {
  /** Forward every server event to every page automatically. Default true. */
  relayEvents?: boolean;
  /**
   * The user's Home setting, stored when the server has mail (Home only opens on launch once a
   * mailbox exists). By default Home neither shows on launch nor after inactivity, so specs
   * about other screens are not covered by it; `'default'` stores nothing (app defaults).
   */
  home?: Partial<UserSettingValue<'home'>> | 'default';
  /**
   * First-run setup. By default it is stored as finished, so a server with mail but no
   * mailbox still opens on the inbox; `'pending'` stores nothing, as on a fresh install.
   */
  onboarding?: 'done' | 'pending';
}

const QUIET_HOME: Partial<UserSettingValue<'home'>> = {
  showOnLaunch: false,
  inactivityMinutes: null,
};

/** Stores the Home and first-run settings a spec starts from (see `MockApiOptions`). */
export async function prepareServer(server: FakeServer, options: MockApiOptions = {}) {
  const home = options.home ?? QUIET_HOME;
  if (server.mail && home !== 'default') {
    const before = server.requests.length;
    await server.externalCommand(SETTINGS_COMMANDS.update, {
      key: 'home',
      value: { ...defaultUserSetting('home'), ...home },
    });
    // Setup, not page traffic: specs count the requests their pages make.
    server.requests.splice(before);
  }
  if (server.mail && (options.onboarding ?? 'done') === 'done') {
    const before = server.requests.length;
    await server.externalCommand(SETTINGS_COMMANDS.update, {
      key: 'onboarding',
      value: { step: 'tips', startedAt: null, completedAt: '2026-01-01T00:00:00.000Z' },
    });
    server.requests.splice(before);
  }
}

/**
 * Route-intercepted `/v1/*` backed by an in-process fake server, shared by every page in
 * the context, so two pages see each other's writes through the feed.
 */
export async function mockApi(
  context: BrowserContext,
  server: FakeServer,
  options: MockApiOptions = {},
) {
  await context.addInitScript(installEventSource);
  await prepareServer(server, options);

  /** Requests per page and path, for asserting what triggered a pull. */
  const counts = new Map<Page, Map<string, number>>();

  if (options.relayEvents ?? true) {
    server.transport().subscribe((event) => {
      for (const page of context.pages()) void emit(page, event).catch(() => {});
    });
  }

  await context.route(`${API_URL}/v1/**`, async (route) => {
    const request = route.request();
    const origin = (await request.headerValue('origin')) ?? '*';
    const cors = {
      'access-control-allow-origin': origin,
      'access-control-allow-credentials': 'true',
      'access-control-allow-headers': 'content-type, accept',
      'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE',
    };
    if (request.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: cors });
      return;
    }
    const url = new URL(request.url());
    const page = request.frame().page();
    const perPage = counts.get(page) ?? new Map<string, number>();
    counts.set(page, perPage);
    perPage.set(url.pathname, (perPage.get(url.pathname) ?? 0) + 1);

    // Upload parts are raw bytes; everything else is JSON.
    const binary = (await request.headerValue('content-type')) === 'application/octet-stream';
    const buffer = binary ? request.postDataBuffer() : null;
    const raw = binary ? null : request.postData();
    const response = await server.handle({
      method: request.method() as HttpMethod,
      path: `${url.pathname}${url.search}`,
      ...(buffer
        ? { body: new Uint8Array(buffer) }
        : raw
          ? { body: JSON.parse(raw) as unknown }
          : {}),
    });
    // Blob routes answer with bytes and their own headers; everything else is JSON.
    if (response.body instanceof Uint8Array) {
      await route.fulfill({
        status: response.status,
        headers: { ...cors, ...response.headers },
        body: Buffer.from(response.body),
      });
      return;
    }
    await route.fulfill({
      status: response.status,
      headers: { ...cors, 'content-type': 'application/json' },
      body: JSON.stringify(response.body),
    });
  });

  return {
    server,
    /** How many requests a page made to a path (e.g. `/v1/changes`). */
    requestCount: (page: Page, pathname: string): number => {
      return counts.get(page)?.get(pathname) ?? 0;
    },
  };
}

/** Deliver a server event to one page. */
export function emit(page: Page, event: ServerEvent): Promise<void> {
  return page.evaluate((e) => window.__cophraseEmit?.(e), event as unknown);
}
