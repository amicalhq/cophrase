// SPDX-License-Identifier: AGPL-3.0-only

import { FakeServer } from '@cophrase/client/testing';
import { expect, test } from '@playwright/test';
import { mockApi } from '@cophrase/app/e2e';

test.describe('the sidebar with no extension', () => {
  test('shows the built-in sections, with a Try row for a feature not set up yet', async ({
    context,
    page,
  }) => {
    // The server offers calendar and no account has it on yet.
    const server = new FakeServer({
      deployment: 'embedded',
      mail: { threads: 3 },
      modules: [{ id: 'calendar-offered', capabilities: () => ({ calendar: { version: 1 } }) }],
    });
    await mockApi(context, server);
    await context.addInitScript(() => {
      (window as unknown as { __cophraseFakeSignIn: boolean }).__cophraseFakeSignIn = true;
    });
    await page.goto('/');
    const sidebar = page.getByTestId('app-sidebar');
    await expect(page.getByTestId('thread-row').first()).toBeVisible();
    const tryRows = sidebar.locator('[data-section="try"]');
    await expect(tryRows.getByRole('link', { name: 'Connect calendar' })).toBeVisible();
    await expect(tryRows.getByRole('link')).toHaveCount(1);
    await expect
      .poll(() =>
        sidebar
          .locator('[data-section]')
          .evaluateAll((sections) =>
            sections.map((section) => (section as HTMLElement).dataset.section),
          ),
      )
      .toEqual(['inbox', 'mailboxes', 'try', 'folders']);
  });
});

test.describe('with nothing registered', () => {
  test.beforeEach(async ({ context }) => {
    await mockApi(context, new FakeServer({ deployment: 'embedded', mail: { threads: 3 } }));
    await context.addInitScript(() => {
      (window as unknown as { __cophraseFakeSignIn: boolean }).__cophraseFakeSignIn = true;
    });
  });

  test('the account menu holds only the built-in items', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByTestId('thread-row').first()).toBeVisible();
    await page.getByTestId('account-menu').click();
    const menu = page.getByRole('menu');
    await expect(menu.getByRole('menuitem', { name: 'Settings' })).toBeVisible();
    await expect(menu.getByRole('menuitem')).toHaveText(['Settings', 'Customize sidebar']);
  });

  test('an unregistered settings page shows the not-found state', async ({ page }) => {
    await page.goto('/settings/unregistered');
    await expect(page.getByTestId('route-not-found')).toBeVisible();
  });

  test('an unregistered page shows the not-found state', async ({ page }) => {
    await page.goto('/unregistered/some-id');
    await expect(page.getByTestId('route-not-found')).toBeVisible();
  });
});
