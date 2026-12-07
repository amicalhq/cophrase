// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment jsdom
// The whole app mounted by `mountApp` with the sample extension, over the fake server with the
// sample's fake module: each point shows at its place in the real screens.
import type { FakeModule, FakeServer } from '@cophrase/client/testing';
import { COMPOSE_COMMANDS } from '@cophrase/contracts';
import { toast } from '@cophrase/ui';
import { act } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { serverConnection } from '../api.ts';
import {
  APP_TEST_TIMEOUT,
  click,
  go,
  has,
  lacks,
  mountWithFakeServer,
  sampleMarkers,
  shown,
  waitUntil,
} from './sample-app.testing.ts';
import {
  resetSampleSwitches,
  SAMPLE_REASON,
  SAMPLE_REASON_TEXT,
  SAMPLE_SEND_OPTIONS,
  sampleExtension,
  sampleFakeModule,
  sampleLog,
  sampleSwitches,
} from './sample.testing.tsx';

vi.setConfig({ testTimeout: APP_TEST_TIMEOUT });

/** Settings → AI shows only on a server that offers AI. */
const aiModule: FakeModule = { id: 'ai', capabilities: () => ({ ai: { version: 1 } }) };

const byTestId = (id: string) => `[data-testid="${id}"]`;
const one = (selector: string) => document.querySelector(selector);
const inside = (outer: string, inner: string) => one(`${outer} ${inner}`) !== null;

let server: FakeServer;
let threads: string[];

beforeAll(async () => {
  ({ server } = await mountWithFakeServer({
    extensions: [sampleExtension],
    modules: [sampleFakeModule, aiModule],
    path: '/mail/all',
    ready: has(`[data-thread] ${byTestId('sample-row-mark')}`),
  }));
  threads = [...document.querySelectorAll('[data-thread]')].map((row) =>
    row.getAttribute('data-thread')!,
  );
}, APP_TEST_TIMEOUT);

afterEach(() => {
  resetSampleSwitches();
  server.beforeRequest = undefined;
});

/** The toasts on screen, by their text. */
const toasts = () =>
  [...document.querySelectorAll('[data-sonner-toast]')].map((toast) => toast.textContent ?? '');

/** The send commands the fake server received. */
const sends = () =>
  server.requests.flatMap((request) => {
    const body = request.body as { type?: string; payload?: { options?: unknown } } | undefined;
    return request.path === '/v1/commands' && body?.type === COMPOSE_COMMANDS.sendDraft
      ? [body.payload]
      : [];
  });

const drafts = () => [...document.querySelectorAll('[data-draft-id]')];

/** The template create commands the fake server received. */
const templateCreates = () =>
  server.requests.flatMap((request) => {
    const body = request.body as { type?: string; payload?: unknown } | undefined;
    return request.path === '/v1/commands' && body?.type === COMPOSE_COMMANDS.createTemplate
      ? [body.payload]
      : [];
  });

/** Types `value` into the input at `selector` as a person would. */
function fill(selector: string, value: string): void {
  const input = one(selector) as HTMLInputElement;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** A `beforeRequest` hook that has the fake server refuse each send with `reason`. */
const refuseSends =
  (reason: string) =>
  (request: { body?: unknown }): void => {
    const body = request.body as { type?: string } | undefined;
    if (body?.type === COMPOSE_COMMANDS.sendDraft)
      server.rejectNextCommand('conflict', 'Refused.', { reason });
  };

/** Opens `thread` in the reader and starts a reply; resolves with the reply's composer. */
async function reply(thread: string): Promise<Element> {
  await go(`/mail/all?thread=${thread}`, () =>
    expect(one(byTestId('sample-reader-header'))?.textContent).toBe(`Reviewed ${thread}`),
  );
  const before = drafts();
  await click(await shown('[data-testid^="reply-bar-reply"]'), () =>
    expect(drafts().filter((draft) => !before.includes(draft))).toHaveLength(1),
  );
  return drafts().find((draft) => !before.includes(draft))!;
}

/** The element `testId` in `composer`. */
const within = (composer: Element, testId: string) => composer.querySelector(byTestId(testId));

describe('the app with the sample extension', () => {
  it('ran its start once, before the first render', () => {
    expect(sampleLog).toEqual(['start', 'render gate']);
  });

  it('wraps the frame in the gate and the page area in the content gate', () => {
    expect(inside(byTestId('sample-gate'), byTestId('app-sidebar'))).toBe(true);
    expect(inside(byTestId('sample-content-gate'), byTestId('list-pane'))).toBe(true);
    expect(inside(byTestId('sample-content-gate'), byTestId('app-sidebar'))).toBe(false);
  });

  it('shows the banner and overlay in the frame, and its section and Try row in the sidebar', () => {
    expect(sampleMarkers()).toEqual(
      expect.arrayContaining(['sample-shell.banner', 'sample-shell.overlay']),
    );
    expect(one(byTestId('app-sidebar'))!.textContent).toContain('All reports');
    expect(one(byTestId('app-sidebar'))!.textContent).toContain('Start reviews');
  });

  it('adds its item to the account menu', async () => {
    expect(one(byTestId('sample-shell.menu'))).toBeNull();
    await click(one(byTestId('account-menu')), has(byTestId('sample-shell.menu')));
    expect(one(byTestId('sample-shell.menu'))!.textContent).toBe('Reports');
    await click(one(byTestId('account-menu')), lacks(byTestId('sample-shell.menu')));
  });

  it("replaces the sidebar's status line and the notice above the mail list", async () => {
    expect(one(byTestId('sample-list-notice'))).toBeNull();
    sampleSwitches.sidebarStatus = true;
    sampleSwitches.listNotice = true;
    await go('/settings/reports', has(byTestId('sample-reports-settings')));
    await go('/mail/all', has(byTestId('sample-list-notice')));
    await waitUntil(() =>
      expect(one(byTestId('sync-indicator'))?.textContent).toContain('Reviews paused'),
    );
    sampleSwitches.sidebarStatus = false;
    sampleSwitches.listNotice = false;
    await go('/settings/reports', has(byTestId('sample-reports-settings')));
    await go('/mail/all', lacks(byTestId('sample-list-notice')));
    await waitUntil(() =>
      expect(one(byTestId('sync-indicator'))?.textContent).not.toContain('Reviews paused'),
    );
  });

  it('marks every row of the list', () => {
    const rows = document.querySelectorAll('[data-thread]');
    expect(rows.length).toBeGreaterThan(4);
    expect(document.querySelectorAll(`[data-thread] ${byTestId('sample-row-mark')}`)).toHaveLength(
      rows.length,
    );
  });

  it('adds its header, timeline entry and footer to the reader, and runs its Done', async () => {
    const first = threads[0]!;
    const reader = byTestId('reader-frame');
    await go(`/mail/all?thread=${first}`, has(`${reader} ${byTestId('sample-reader-footer')}`));
    expect(one(`${reader} ${byTestId('sample-reader-header')}`)!.textContent).toBe(
      `Reviewed ${first}`,
    );
    await shown(`${byTestId('thread-messages')} ${byTestId('sample-reader-timeline')}`);
    expect(one(byTestId('sample-reader-body'))).toBeNull();
    await click(one(byTestId('reader-done')), () => expect(sampleLog).toContain(`done ${first}`));
  });

  it('shows its body in place of the messages', async () => {
    sampleSwitches.replaceBody = true;
    await go(`/mail/all?thread=${threads[1]}`, has(byTestId('sample-reader-body')));
    expect(inside(byTestId('reader-frame'), byTestId('sample-reader-body'))).toBe(true);
    expect(one(byTestId('thread-messages'))).toBeNull();
  });

  it("adds its notice and banner to a reply, and runs its action in Send's place", async () => {
    const composer = await reply(threads[0]!);
    expect(within(composer, 'sample-composer-notice')!.textContent).toBe(
      'This reply will be reviewed.',
    );
    expect(within(composer, 'sample-composer-banner')!.textContent).toBe('Review requested');
    expect(within(composer, 'composer-send')).toBeNull();
    const action = within(composer, 'composer-primary-action');
    expect(action!.textContent).toBe('Send for review');
    const draftId = composer.getAttribute('data-draft-id');
    await click(action, () => expect(sampleLog).toContain(`review ${draftId}`));
    expect(sends()).toEqual([]);
  });

  it("shows its action's failure with the sample's text for the refusal, and keeps the reply", async () => {
    sampleSwitches.reviewRefused = true;
    await click(one(byTestId('composer-primary-action')), () =>
      expect(toasts()).toContainEqual(expect.stringContaining('Send for review didn’t finish')),
    );
    expect(toasts()).toContainEqual(expect.stringContaining(SAMPLE_REASON_TEXT));
    expect(one(byTestId('composer-primary-action'))).not.toBeNull();
    expect(sends()).toEqual([]);
  });

  it('disables Send while composers are read-only', async () => {
    sampleSwitches.noPrimaryAction = true;
    sampleSwitches.readOnly = true;
    const composer = await reply(threads[2]!);
    expect(within(composer, 'composer-primary-action')).toBeNull();
    expect((within(composer, 'composer-send') as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps the reply and sends nothing when its send options throw, then sends with them', async () => {
    sampleSwitches.noPrimaryAction = true;
    const composer = await reply(threads[3]!);
    const draftId = composer.getAttribute('data-draft-id');
    const send = within(composer, 'composer-send') as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    sampleSwitches.sendOptionsThrows = true;
    await click(send, () => expect(toasts()).toContainEqual(expect.stringContaining('Not sent')));
    expect(one(`[data-draft-id="${draftId}"]`)).not.toBeNull();
    expect(sends()).toEqual([]);

    sampleSwitches.sendOptionsThrows = false;
    await click(within(composer, 'composer-send'), () => expect(sends()).toHaveLength(1));
    expect(sends()[0]).toMatchObject({ id: draftId, options: SAMPLE_SEND_OPTIONS });
    await waitUntil(lacks(`[data-draft-id="${draftId}"]`));
  });

  it('shows a send refused for its own reason itself: no toast, and the reply comes back', async () => {
    sampleSwitches.noPrimaryAction = true;
    const composer = await reply(threads[4]!);
    const draftId = composer.getAttribute('data-draft-id')!;
    // The earlier tests' toasts go first, so the toasts after the send are this send's.
    act(() => {
      toast.dismiss();
    });
    await waitUntil(() => expect(toasts()).toEqual([]));
    server.beforeRequest = refuseSends(SAMPLE_REASON);
    const before = sends().length;
    await click(within(composer, 'composer-send'), () => {
      expect(sampleLog).toContain(`refusal ${draftId} ${SAMPLE_REASON}`);
      expect(one(`[data-draft-id="${draftId}"] ${byTestId('composer-send')}`)).not.toBeNull();
    });
    expect(sends()).toHaveLength(before + 1);
    // Its "Sending…" toast goes, and no "Not sent" toast takes its place.
    await waitUntil(() => expect(toasts()).toEqual([]));
  });

  it('opens its frame page by URL, behind both gates, with its search', async () => {
    await go('/reports?range=month', has(byTestId('sample-reports-page')));
    const page = one(byTestId('sample-reports-page'))!;
    expect(page.textContent).toBe('Reports for month');
    expect(page.closest(byTestId('sample-content-gate'))).not.toBeNull();
    expect(page.closest(byTestId('sample-gate'))).not.toBeNull();
  });

  it('opens its page route on its own, with no frame and no gate', async () => {
    await go('/shared-report/abc', has(byTestId('sample-shared-report')));
    expect(one(byTestId('sample-shared-report'))!.textContent).toBe('Shared report abc');
    expect(one(byTestId('sample-gate'))).toBeNull();
    expect(one(byTestId('app-sidebar'))).toBeNull();
  });

  it('lists its settings entries in the settings sidebar and opens their pages', async () => {
    await go('/settings/reports', has(byTestId('sample-reports-settings')));
    expect(one(byTestId('sample-content-gate'))).toBeNull();
    const text = document.body.textContent ?? '';
    expect(text).toContain('Numbers about your mail.');
    expect(text).toMatch(/YouAccountsReports/);
    expect(text).toContain('Review rules');
    await go('/settings/review-rules', has(byTestId('sample-review-rules')));
  });

  it('shows its part of Settings → AI', async () => {
    await go('/settings/ai', has(byTestId('sample-settings.ai')));
    expect(one(byTestId('sample-settings.ai'))!.textContent).toBe('Reviews use no model');
  });

  it('adds to each account row and to the account dialog', async () => {
    await go(
      '/settings/accounts',
      has(`${byTestId('account-row')} ${byTestId('sample-settings.account.row')}`),
    );
    const rows = [...document.querySelectorAll(byTestId('account-row'))];
    const marks = rows.map(
      (row) => row.querySelector(byTestId('sample-settings.account.row'))?.textContent,
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(marks.every((mark) => /^\S+@\S+$/.test(mark ?? ''))).toBe(true);
    const menus = rows[0]!.querySelectorAll('button[aria-label^="Actions for"]');
    await click(menus[menus.length - 1], has('[role="menuitem"]'));
    await click(
      [...document.querySelectorAll('[role="menuitem"]')].find((item) =>
        item.textContent?.startsWith('Name, color'),
      ),
      has(byTestId('sample-settings.account.details')),
    );
    expect(one(byTestId('sample-settings.account.details'))!.textContent).toBe(marks[0]);
  });

  it('adds its choice to the template editor, which saves what it sets', async () => {
    await go('/settings/templates', has(byTestId('template-new')));
    await click(one(byTestId('template-new')), has(byTestId('sample-settings.template.editor')));
    const choice = () => one(byTestId('sample-settings.template.editor'))!;
    expect(inside(byTestId('template-editor'), byTestId('sample-settings.template.editor'))).toBe(
      true,
    );
    expect(choice().textContent).toBe('Only me');
    fill(byTestId('template-name'), 'Weekly review');
    await click(choice(), () => expect(choice().textContent).toBe('Every reviewer'));
    await click(one(byTestId('template-save')), () =>
      expect(templateCreates()).toEqual([
        expect.objectContaining({ name: 'Weekly review', visibility: 'organization' }),
      ]),
    );
    await waitUntil(() => expect(one(byTestId('template-row'))?.textContent).toContain('Shared'));
  });

  it('holds back the page area while the content gate is closed, but not settings', async () => {
    sampleSwitches.contentClosed = true;
    await go('/mail/all', has(byTestId('sample-content-closed')));
    expect(one(byTestId('list-pane'))).toBeNull();
    expect(one(byTestId('app-sidebar'))).not.toBeNull();
    await go('/settings/accounts', has(byTestId('account-row')));
    expect(one(byTestId('sample-content-closed'))).toBeNull();
  });

  it("answers the fake module's capability, command and route on the app's connection", async () => {
    const { transport } = serverConnection();
    const capabilities = await transport.request({ method: 'GET', path: '/v1/capabilities' });
    expect(capabilities.body).toMatchObject({ capabilities: { sampleReports: { version: 1 } } });
    const id = 'cmd_01m94e0000000000000000000a';
    const command = await transport.request({
      method: 'POST',
      path: '/v1/commands',
      body: { id, type: 'sample_reports.mark_reviewed', payload: {} },
    });
    expect(command.body).toEqual({ id, status: 'applied', result: { reviewed: true } });
    const route = await transport.request({
      method: 'GET',
      path: '/v1/sample-reports?range=month',
    });
    expect(route).toMatchObject({
      status: 200,
      body: { reports: [{ id: 'weekly', range: 'month' }] },
    });
  });
});
