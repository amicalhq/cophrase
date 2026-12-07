// SPDX-License-Identifier: AGPL-3.0-only

import { FakeServer } from '@cophrase/client/testing';
import { MAIL_COMMANDS, SETTINGS_COMMANDS, defaultUserSetting } from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import { expect, test, type Page } from '@playwright/test';
import { mockApi } from '@cophrase/app/e2e';

// The development page uses the server a spec brings (the API is mocked) instead of its own.
test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    (window as unknown as { __cophraseFakeSignIn: boolean }).__cophraseFakeSignIn = true;
  });
});

const rows = (page: Page) => page.getByTestId('thread-row');
const tabs = (page: Page) => page.getByTestId('split-tab');

async function createView(server: FakeServer, name: string, raw: string, clauses: unknown[]) {
  const id = newId('vw');
  const response = await server.externalCommand(MAIL_COMMANDS.createView, {
    id,
    name,
    query: { raw, clauses },
  });
  expect(response.status).toBe('applied');
  return id;
}

test.describe('views', () => {
  test('switches Inbox split tabs with ] and [', async ({ context, page }) => {
    const server = new FakeServer({ mail: { threads: 60 } });
    await mockApi(context, server);
    const mail = server.mail!;
    const starred = await createView(server, 'Important', 'is:starred', [
      { kind: 'is', value: 'starred', negated: false },
    ]);
    const unread = await createView(server, 'Unread', 'is:unread', [
      { kind: 'is', value: 'unread', negated: false },
    ]);
    await server.externalCommand(SETTINGS_COMMANDS.update, {
      key: 'layout',
      value: { ...defaultUserSetting('layout'), splits: [starred, unread] },
    });
    const first = (view: string) => mail.view(view)[0]!;

    await page.goto('/');
    await expect(tabs(page)).toHaveText(['Important', 'Unread', 'Other']);
    await expect(tabs(page).nth(0)).toHaveAttribute('aria-selected', 'true');
    await expect(rows(page).first()).toHaveAttribute('data-thread', first(`split:${starred}`).id);
    await expect(page.getByTestId('list-count')).toHaveAttribute(
      'data-total',
      String(mail.view(`split:${starred}`).length),
    );

    await page.keyboard.press(']');
    await expect(page).toHaveURL(new RegExp(`tab=${unread}`));
    await expect(tabs(page).nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(rows(page).first()).toHaveAttribute('data-thread', first(`split:${unread}`).id);

    await page.keyboard.press(']');
    await expect(page).toHaveURL(/tab=other/);
    await expect(rows(page).first()).toHaveAttribute('data-thread', first('other').id);
    await expect(page.getByTestId('list-count')).toHaveAttribute(
      'data-total',
      String(mail.view('other').length),
    );

    // Wraps around, and back.
    await page.keyboard.press(']');
    await expect(tabs(page).nth(0)).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('[');
    await expect(page).toHaveURL(/tab=other/);
  });

  test('saves a search as a view', async ({ context, page }) => {
    const server = new FakeServer({ mail: { threads: 60 } });
    await mockApi(context, server);
    await page.goto('/search?q=from%3Apriya');
    await expect(page.getByTestId('search-results')).toBeVisible();
    await page.getByTestId('save-search').click();
    await page.getByTestId('save-search-name').fill('From Priya');
    await page.getByTestId('save-search-confirm').click();

    await expect(page).toHaveURL(/\/mail\/view\/vw_[0-9a-z]{26}$/);
    await expect(page.getByRole('heading', { name: 'From Priya' })).toBeVisible();
    const id = /\/mail\/view\/(vw_[0-9a-z]{26})$/.exec(page.url())![1]!;
    const saved = server.mail!.views.find((view) => view.id === id)!;
    expect(saved.query.clauses).toEqual([{ kind: 'from', value: 'priya', negated: false }]);
    // A sender view is on the search path: listed page by page, without a count.
    const expected = server.mail!.view(`view:${id}` as never);
    expect(expected.length).toBeGreaterThan(0);
    await expect(page.getByTestId('view-results')).toBeVisible();
    await expect(rows(page).first()).toHaveAttribute('data-thread', expected[0]!.id);
    await expect(page.getByTestId('list-count')).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'From Priya' })).toBeVisible();
  });

  test('holds new Inbox mail until the next check-in', async ({ context, page }) => {
    const server = new FakeServer({ mail: { threads: 40 } });
    const before = Date.parse('2026-11-03T15:00:00.000Z');
    const after = Date.parse('2026-11-03T16:05:00.000Z');
    let now = before;
    server.clock = () => now;
    await mockApi(context, server, {
      home: {
        showOnLaunch: false,
        inactivityMinutes: null,
        preview: 'all',
        checkIns: { enabled: true, times: ['16:00'], timeZone: 'UTC' },
      },
    });
    const mail = server.mail!;
    const box = mail.mailboxes[0]!.id;
    const held = mail.deliver(box, { subject: 'Held for the check-in', at: mail.now + 60_000 });
    mail.setThreadState(held.id, { heldSince: '2026-11-03T14:55:00.000Z' });
    await page.clock.install({ time: before });

    await page.goto('/home');
    await expect(page.getByTestId('home-waiting-row')).toHaveCount(1);
    await expect(page.getByTestId('home-waiting-row')).toContainText('Held for the check-in');

    await page.goto('/');
    await expect(rows(page).first()).toBeVisible();
    await expect(rows(page).first()).not.toHaveAttribute('data-thread', held.id);
    await expect(page.locator(`[data-thread="${held.id}"]`)).toHaveCount(0);

    // The 16:00 check-in passes: the held thread is delivered to the Inbox.
    now = after;
    await page.clock.setSystemTime(after);
    await page.clock.runFor(16_000);
    await expect(rows(page).first()).toHaveAttribute('data-thread', held.id);
  });
});
