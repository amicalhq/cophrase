// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment jsdom
// The whole app mounted with no extension, on the screens where the sample extension shows its
// points: nothing of the sample renders, and its pages are not found.
import type { FakeModule } from '@cophrase/client/testing';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  APP_TEST_TIMEOUT,
  click,
  go,
  has,
  lacks,
  mountWithFakeServer,
  sampleMarkers,
} from './sample-app.testing.ts';
import { sampleFakeModule, sampleLog } from './sample.testing.tsx';

vi.setConfig({ testTimeout: APP_TEST_TIMEOUT });

const aiModule: FakeModule = { id: 'ai', capabilities: () => ({ ai: { version: 1 } }) };

beforeAll(async () => {
  await mountWithFakeServer({
    extensions: [],
    modules: [sampleFakeModule, aiModule],
    path: '/mail/all',
    // The rows have loaded (and would carry the sample's marks by now).
    ready: () => expect(document.querySelectorAll('[data-thread]').length).toBeGreaterThan(1),
  });
}, APP_TEST_TIMEOUT);

const one = (id: string) => document.querySelector(`[data-testid="${id}"]`);
const byTestId = (id: string) => `[data-testid="${id}"]`;
/** The account menu's items show. */
const menuOpen = has('[role="menuitem"]');

describe('the app with no extension', () => {
  it('renders the frame, the list and the reader with none of the sample', async () => {
    expect(one('app-sidebar')).not.toBeNull();
    expect(document.querySelectorAll('[data-thread]').length).toBeGreaterThan(1);
    expect(one('app-sidebar')!.textContent).not.toContain('All reports');
    await click(one('account-menu'), menuOpen);
    expect(sampleMarkers()).toEqual([]);
    await click(one('account-menu'), lacks('[role="menuitem"]'));
    const thread = document.querySelector('[data-thread]')!.getAttribute('data-thread');
    await go(`/mail/all?thread=${thread}`, has('[data-testid^="reply-bar-reply"]'));
    expect(one('thread-messages')).not.toBeNull();
    await click(
      document.querySelector('[data-testid^="reply-bar-reply"]'),
      has(byTestId('composer-send')),
    );
    expect(one('composer-primary-action')).toBeNull();
    expect(sampleMarkers()).toEqual([]);
  });

  it('renders the settings pages with none of the sample', async () => {
    await go('/settings/accounts', has(byTestId('account-row')));
    expect(document.body.textContent).not.toContain('Review rules');
    await go('/settings/ai', () => expect(document.body.textContent).toContain('Providers'));
    expect(sampleMarkers()).toEqual([]);
  });

  it("does not find the sample's pages", async () => {
    await go('/reports', has(byTestId('route-not-found')));
    expect(one('sample-reports-page')).toBeNull();
    // Each not-found page comes after a page without that notice, so its notice is its own.
    await go('/settings/accounts', has(byTestId('account-row')));
    await go('/settings/reports', has(byTestId('route-not-found')));
    await go('/settings/accounts', has(byTestId('account-row')));
    await go('/shared-report/abc', has(byTestId('route-not-found')));
    expect(sampleMarkers()).toEqual([]);
    expect(sampleLog).toEqual([]);
  });
});
