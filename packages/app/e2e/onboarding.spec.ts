// SPDX-License-Identifier: AGPL-3.0-only

import { FakeServer } from '@cophrase/client/testing';
import { expect, test, type Page } from '@playwright/test';
import { mockApi } from '@cophrase/app/e2e';

// The development page uses the server a spec brings (the API is mocked) instead of its own.
test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    (window as unknown as { __cophraseFakeSignIn: boolean }).__cophraseFakeSignIn = true;
  });
});

const emptyServer = () => new FakeServer({ mail: { mailboxes: [], threads: 0, fixtures: false } });

const currentStep = (page: Page) => page.locator('[aria-current="step"]');

test.describe('onboarding', () => {
  test('a first run goes straight to setup without flashing the inbox shell', async ({
    context,
    page,
  }) => {
    await mockApi(context, emptyServer(), { onboarding: 'pending' });
    // Records whether the inbox's sidebar or list skeleton was ever in the page.
    await page.addInitScript(() => {
      const seen = { shell: false };
      (window as unknown as { __shellSeen: typeof seen }).__shellSeen = seen;
      new MutationObserver(() => {
        if (document.querySelector('[data-slot="sidebar"], [data-testid="list-loading"]'))
          seen.shell = true;
      }).observe(document, { childList: true, subtree: true });
    });
    await page.goto('/');
    await expect(page).toHaveURL(/\/welcome$/);
    await expect(page.getByRole('heading', { name: 'Link your email' })).toBeVisible();
    expect(
      await page.evaluate(
        () => (window as unknown as { __shellSeen: { shell: boolean } }).__shellSeen.shell,
      ),
    ).toBe(false);
  });

  test('a fresh install links IMAP, picks a look, skips AI and lands on the inbox; it resumes after a reload', async ({
    context,
    page,
  }) => {
    const server = emptyServer();
    await mockApi(context, server, { onboarding: 'pending' });
    await page.goto('/');
    await expect(page).toHaveURL(/\/welcome$/);
    await expect(page.getByRole('heading', { name: 'Link your email' })).toBeVisible();

    // The providers are on the page; IMAP opens its form in a dialog.
    await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Continue with Microsoft' })).toBeVisible();
    await page.getByRole('button', { name: 'Other email (IMAP)' }).click();
    const dialog = page.getByTestId('imap-dialog');
    await dialog.getByLabel('Email address').fill('ada@fastmail.example');
    await dialog.getByLabel('IMAP server').fill('imap.fastmail.example');
    await dialog.getByLabel('Password', { exact: true }).fill('app-password');
    await dialog.getByRole('button', { name: 'Add account' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByTestId('onboarding-accounts')).toContainText('ada@fastmail.example');
    await page.getByTestId('onboarding-continue').click();

    await expect(page.getByRole('heading', { name: 'Make it yours' })).toBeVisible();
    await page.getByTestId('onboarding-themes').getByRole('radio', { name: 'Paper' }).click();
    await expect(
      page.getByTestId('onboarding-themes').getByRole('radio', { name: 'Paper' }),
    ).toHaveAttribute('aria-checked', 'true');

    // Quitting mid-setup (here: a reload on the inbox) comes back to the same step.
    await page.goto('/');
    await expect(page).toHaveURL(/\/welcome$/);
    await expect(page.getByRole('heading', { name: 'Make it yours' })).toBeVisible();
    await expect(currentStep(page)).toHaveText('Look');

    await page.getByTestId('onboarding-continue').click();
    await expect(page.getByRole('heading', { name: 'Bring your own AI (optional)' })).toBeVisible();
    await page.getByTestId('onboarding-continue').click();

    await expect(page.getByRole('heading', { name: 'A few keys to start' })).toBeVisible();
    await expect(page.getByTestId('onboarding-tips').getByRole('img')).not.toHaveCount(0);
    await page.getByTestId('onboarding-finish').click();
    await expect(page).toHaveURL(/\/$/);
    await expect
      .poll(() => (server.userSetting('onboarding') as { completedAt: string | null }).completedAt)
      .toMatch(/^\d{4}-/);

    // Finished setup never comes back.
    await page.reload();
    await expect(page.getByTestId('onboarding')).toHaveCount(0);
    await expect(page).toHaveURL(/\/$/);
  });

  test('setup can’t be skipped until an account is linked, then skip setup goes to the inbox', async ({
    context,
    page,
  }) => {
    await mockApi(context, emptyServer(), { onboarding: 'pending' });
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Link your email' })).toBeVisible();
    await expect(page.getByTestId('provider-buttons')).toBeVisible();
    await expect(page.getByTestId('onboarding-skip-all')).toHaveCount(0);
    await expect(page.getByTestId('onboarding-continue')).toHaveCount(0);

    await page.getByRole('button', { name: 'Other email (IMAP)' }).click();
    const dialog = page.getByTestId('imap-dialog');
    await dialog.getByLabel('Email address').fill('ada@fastmail.example');
    await dialog.getByLabel('IMAP server').fill('imap.fastmail.example');
    await dialog.getByLabel('Password', { exact: true }).fill('app-password');
    await dialog.getByRole('button', { name: 'Add account' }).click();
    await expect(page.getByTestId('onboarding-accounts')).toContainText('ada@fastmail.example');

    await page.getByTestId('onboarding-skip-all').click();
    await expect(page).toHaveURL(/\/$/);
    await page.reload();
    await expect(page.getByTestId('onboarding')).toHaveCount(0);
  });

  test('a failed web sign-in comes back to setup with the reason', async ({ context, page }) => {
    await mockApi(context, emptyServer(), { onboarding: 'pending' });
    await page.goto('/?linkError=access_denied');
    await expect(page).toHaveURL(/\/welcome\?linkError=access_denied$/);
    await expect(page.getByText('Couldn’t add the account')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Link your email' })).toBeFocused();
  });

  test('typing /welcome with mail already linked goes back to the inbox', async ({
    context,
    page,
  }) => {
    await mockApi(context, new FakeServer({ mail: { threads: 6 } }), { onboarding: 'pending' });
    await page.goto('/welcome');
    await expect(page).toHaveURL(/\/(\?.*)?$/);
    await expect(page.getByTestId('thread-row').first()).toBeVisible();
  });

  test('someone with mail linked before setup existed never sees it', async ({ context, page }) => {
    await mockApi(context, new FakeServer({ mail: { threads: 6 } }), { onboarding: 'pending' });
    await page.goto('/');
    await expect(page.getByTestId('thread-row').first()).toBeVisible();
    await expect(page).toHaveURL(/\/(\?.*)?$/);
    await expect(page.getByTestId('onboarding')).toHaveCount(0);
  });
});
