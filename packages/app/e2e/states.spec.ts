// SPDX-License-Identifier: AGPL-3.0-only

// Designed empty, loading, error and offline states: what a screen shows when the server is
// down, a request fails or there is nothing to show, and that no raw exception text gets out.
import { FakeServer } from '@cophrase/client/testing';
import { expect, test, type Page } from '@playwright/test';
import { API_URL, mockApi } from '@cophrase/app/e2e';

// The development page uses the server a spec brings (the API is mocked) instead of its own.
test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    (window as unknown as { __cophraseFakeSignIn: boolean }).__cophraseFakeSignIn = true;
  });
});

/** Exception text a user must never see: `Error:` prefixes, stack frames, raw JS failures. */
const RAW_ERROR =
  /\b\w*Error:|\n\s+at \S+ \(|\bat \S+\.(?:js|ts|tsx):\d+|undefined is not|Cannot read properties/;

async function expectNoRawErrors(page: Page) {
  await expect(page.locator('body')).not.toHaveText(RAW_ERROR);
}

/** A server answer that carries exactly the kind of text the table keeps out. */
const leakyFailure = {
  status: 500,
  contentType: 'application/json',
  body: JSON.stringify({
    code: 'internal',
    message:
      'TypeError: Cannot read properties of undefined (reading "id")\n    at list (views.ts:12:3)',
  }),
};

test.describe('states', () => {
  test('a list that fails to load says so plainly and retries', async ({ context, page }) => {
    const server = new FakeServer({ mail: { threads: 20 } });
    await mockApi(context, server);
    let failing = true;
    await page.route(`${API_URL}/v1/mail/threads**`, (route) =>
      failing ? route.fulfill(leakyFailure) : route.fallback(),
    );
    await page.goto('/mail/starred');
    const error = page.getByTestId('list-error');
    await expect(error).toBeVisible();
    await expect(error).toContainText('Couldn’t load this list');
    await expect(error).toContainText('Something went wrong on the server. Try again.');
    await expectNoRawErrors(page);

    failing = false;
    await error.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByTestId('list-error')).toHaveCount(0);
    await expect(page.getByTestId('thread-row').first()).toBeVisible();
  });

  test('a failed search shows the reason from the message table', async ({ context, page }) => {
    await mockApi(context, new FakeServer({ mail: { threads: 20 } }));
    await page.route(`${API_URL}/v1/mail/search**`, (route) => route.fulfill(leakyFailure));
    await page.goto('/search?q=budget');
    // Search retries a few times before it gives up.
    await expect(page.getByTestId('search-error')).toContainText('Search failed', {
      timeout: 20_000,
    });
    await expect(page.getByTestId('search-error')).toContainText(
      'Something went wrong on the server',
    );
    await expectNoRawErrors(page);
  });

  test('an unreachable server shows the offline state, not a failure', async ({
    context,
    page,
  }) => {
    await mockApi(context, new FakeServer({ mail: { threads: 20 } }));
    await page.route(`${API_URL}/v1/**`, (route) => route.abort('connectionrefused'));
    await page.goto('/');
    await expect(page.getByTestId('connection-state')).toContainText('Can’t reach the server');
    await expectNoRawErrors(page);
  });

  test('a link to nowhere lands on a designed page inside the app', async ({ context, page }) => {
    await mockApi(context, new FakeServer({ mail: { threads: 5 } }));
    await page.goto('/this/does/not/exist');
    await expect(page.getByTestId('route-not-found')).toContainText('There’s nothing here');
    await page.getByRole('link', { name: 'Go to Inbox' }).click();
    await expect(page.getByTestId('thread-row').first()).toBeVisible();
    await expectNoRawErrors(page);
  });

  test('empty lists and filters have their own words', async ({ context, page }) => {
    await mockApi(context, new FakeServer({ mail: { threads: 0, fixtures: false } }));
    await page.goto('/mail/starred');
    await expect(page.getByTestId('list-empty')).toContainText('No starred threads');
    await page.goto('/');
    await expect(page.locator('[data-state="inbox-zero"]')).toBeVisible();
    await expectNoRawErrors(page);
  });

  test('a refused change explains itself in a toast, without the server’s raw text', async ({
    context,
    page,
  }) => {
    const server = new FakeServer({ mail: { threads: 20 } });
    await mockApi(context, server);
    await page.goto('/');
    await expect(page.getByTestId('thread-row').first()).toBeVisible();
    server.rejectNextCommand('provider_error', 'Error: IMAP NO [ALERT] at imap.ts:40');
    await page.keyboard.press('j');
    await page.keyboard.press('e');
    const toast = page.locator('[data-sonner-toast]').filter({ hasText: 'Couldn’t archive' });
    await expect(toast).toBeVisible();
    await expect(toast).not.toContainText('IMAP');
    await expectNoRawErrors(page);
  });
});
