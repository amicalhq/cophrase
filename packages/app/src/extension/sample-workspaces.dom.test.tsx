// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment jsdom
// The whole app with the sample extension when the person has two workspaces: the places and
// marks that show only then. A fake module lists the workspaces; both read the same fake mail.
import type { FakeModule } from '@cophrase/client/testing';
import type { Id } from '@cophrase/ids';
import { act } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { aiDock } from '../ai/store.ts';
import { APP_TEST_TIMEOUT, go, has, mountWithFakeServer, waitUntil } from './sample-app.testing.ts';
import {
  resetSample,
  resetSampleSwitches,
  sampleExtension,
  sampleFakeModule,
  sampleLog,
  sampleSwitches,
} from './sample.testing.tsx';

vi.setConfig({ testTimeout: APP_TEST_TIMEOUT });

const HOME: Id<'org'> = 'org_01m94e00000000000000000001';
const STUDIO: Id<'org'> = 'org_01m94e00000000000000000002';

const summary = (id: Id<'org'>, name: string, home: boolean) => ({
  organization: { id, name, slug: name.toLowerCase(), logo: null },
  home,
  access: { state: 'ok', reason: '', until: null },
  role: 'owner',
  memberCount: home ? 1 : 3,
});

/** Two workspaces, and AI offered with nothing to answer an ask across them. */
const twoWorkspaces: FakeModule = {
  id: 'two-workspaces',
  capabilities: () => ({
    workspaces: { version: 1 },
    ai: { version: 1 },
    aiAcrossWorkspaces: { version: 1, enabled: false, reason: 'no_provider' },
  }),
  route: (request) =>
    request.method === 'GET' && request.path === '/v1/workspaces'
      ? {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: { workspaces: [summary(HOME, 'Home', true), summary(STUDIO, 'Studio', false)] },
        }
      : undefined,
};

const all = (id: string) => document.querySelectorAll(`[data-testid="${id}"]`);
const one = (id: string) => document.querySelector(`[data-testid="${id}"]`);
const byTestId = (id: string) => `[data-testid="${id}"]`;

beforeAll(async () => {
  await mountWithFakeServer({
    extensions: [sampleExtension],
    modules: [twoWorkspaces, sampleFakeModule],
    organizationId: HOME,
    path: '/settings/accounts',
    ready: () => {
      expect(document.documentElement.getAttribute('data-workspace-mode')).toBe('multi');
      expect(all('sample-workspace-badge').length).toBeGreaterThanOrEqual(2);
    },
  });
}, APP_TEST_TIMEOUT);

afterEach(() => resetSampleSwitches());

describe('the app with the sample extension and two workspaces', () => {
  it('runs with several workspaces', () => {
    expect(document.documentElement.getAttribute('data-workspace-mode')).toBe('multi');
  });

  it('adds its place after the workspace list and badges each workspace there', () => {
    expect(one('sample-settings.workspaces')!.textContent).toBe('All reviews');
    expect(all('sample-workspace-badge').length).toBeGreaterThanOrEqual(2);
  });

  it("adds its place to a workspace's page, with the mark's note and its per-workspace page", async () => {
    // The row's value comes once the workspace's own capabilities are read.
    await go(`/settings/workspaces/${STUDIO}`, () => {
      expect(one('sample-settings.workspace')?.textContent).toBe(STUDIO);
      expect(one('workspace-settings-workspace')?.textContent ?? '').toMatch(/reviewers this week/);
    });
    const text = document.body.textContent ?? '';
    expect(text).toContain('Reviewed every week.');
    expect(text).toContain('Review rules');
    // Its row, with its line and value (its `after` names a row not shown here: last).
    const rows = one('workspace-settings-workspace')!.textContent ?? '';
    expect(rows).toContain('Review rules');
    expect(rows.indexOf('Review rules')).toBeLessThan(rows.indexOf('Who reviews what'));
    // Its `useValue`, from the workspace's own capabilities, over its plain `value`.
    expect(rows).toMatch(/\d+ reviewers this week/);
    await go(`/settings/workspaces/${STUDIO}/review-rules`, has(byTestId('sample-review-rules')));
  });

  it("leaves out a per-workspace page's link by its `useShown`, and the page still answers", async () => {
    sampleSwitches.perWorkspaceHidden = true;
    await go(`/settings/workspaces/${HOME}`, () =>
      expect(one('sample-settings.workspace')?.textContent).toBe(HOME),
    );
    expect(one('workspace-settings-workspace')?.textContent ?? '').not.toContain('Review rules');
    await go(`/settings/workspaces/${HOME}/review-rules`, has(byTestId('sample-review-rules')));
  });

  it("shows a locked workspace's content, with its actions, in place of its pages", async () => {
    resetSample();
    sampleSwitches.locked = true;
    await go(`/settings/workspaces/${STUDIO}`, has(byTestId('sample-workspace-locked-content')));
    expect(one('workspace-settings-workspace')).toBeNull();
    expect(one('workspace-settings-mail')).toBeNull();
    expect(document.body.textContent).not.toContain('Reviews are being prepared.');
    act(() =>
      (one('sample-workspace-locked-content')!.querySelector('button') as HTMLElement).click(),
    );
    expect(sampleLog).toContain('ask for review');
  });

  it('badges each workspace in the main sidebar', async () => {
    await go('/mail/all', () => {
      expect(one('app-sidebar')).not.toBeNull();
      expect(all('sample-workspace-badge').length).toBeGreaterThanOrEqual(2);
    });
  });

  it('adds its place to the AI notice when AI has nothing to run on', async () => {
    expect(one('sample-ai.unavailable')).toBeNull();
    act(() => aiDock().open({ tab: 'chat' }));
    await waitUntil(has(byTestId('sample-ai.unavailable')));
    expect(one('sample-ai.unavailable')!.textContent).toBe('Reviews need AI');
  });

  it('shows the reason of a locked workspace where its accounts would be', async () => {
    expect(document.body.textContent).not.toContain('Reviews are being prepared.');
    sampleSwitches.locked = true;
    await go('/settings/accounts', () => expect(all('accounts-workspace-locked')).toHaveLength(2));
    expect(one('accounts-workspace-locked')!.textContent).toBe('Reviews are being prepared.');
  });
});
