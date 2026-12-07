// SPDX-License-Identifier: AGPL-3.0-only

import { expect, test } from '@playwright/test';

test.describe('the development page', () => {
  test('shows the mail of the in-page fake server', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByTestId('thread-row').first()).toBeVisible();
    await expect(page.getByTestId('mailbox-nav-item')).not.toHaveCount(0);
  });
});
