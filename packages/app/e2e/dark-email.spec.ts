// SPDX-License-Identifier: AGPL-3.0-only

import { FakeServer } from '@cophrase/client/testing';
import { DARK_MODE_FIXTURES } from '@cophrase/sanitize/testing/dark-mode';
import { expect, test } from '@playwright/test';
import { mockApi } from '@cophrase/app/e2e';

// The development page uses the server a spec brings (the API is mocked) instead of its own.
test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    (window as unknown as { __cophraseFakeSignIn: boolean }).__cophraseFakeSignIn = true;
  });
});

/**
 * HTML email in dark mode, on the gallery's synthetic fixtures: mail that adapts cleanly renders
 * on the dark surface after the contrast check, the rest stays on a light paper card, and one
 * message can switch back to its original look. The light pane never changes.
 */
test.describe('email dark mode', () => {
  test.beforeEach(async ({ context, page }) => {
    await mockApi(context, new FakeServer());
    await page.goto('/_gallery');
  });

  for (const fixture of DARK_MODE_FIXTURES) {
    test(`${fixture.id} renders ${fixture.expected} in dark and light in light`, async ({
      page,
    }) => {
      const dark = page.getByTestId('gallery-dark').getByTestId(`gallery-email-${fixture.id}`);
      const light = page.getByTestId('gallery-light').getByTestId(`gallery-email-${fixture.id}`);
      await expect(dark.locator('[data-slot=message-body]')).toHaveAttribute(
        'data-look',
        fixture.expected,
      );
      await expect(light.locator('[data-slot=message-body]')).toHaveAttribute('data-look', 'light');
      // The frame element and its document agree on the scheme.
      const scheme = fixture.expected === 'dark' ? 'dark' : 'light';
      await expect(dark.getByTestId('message-body-frame')).toHaveCSS('color-scheme', scheme);
      await expect(
        dark.frameLocator('[data-testid="message-body-frame"]').locator('body'),
      ).toHaveAttribute('data-look', fixture.expected);
      await expect(dark.getByTestId('body-look-toggle')).toHaveCount(
        fixture.expected === 'dark' ? 1 : 0,
      );
      await expect(light.getByTestId('body-look-toggle')).toHaveCount(0);
    });
  }

  test('one message switches to its original look and back', async ({ page }) => {
    const message = page.getByTestId('gallery-dark').getByTestId('gallery-email-adaptive');
    const body = message.locator('[data-slot=message-body]');
    const toggle = message.getByTestId('body-look-toggle');
    await expect(body).toHaveAttribute('data-look', 'dark');
    // Its own dark-mode styles apply in the dark frame, whatever the system setting.
    await expect(
      message.frameLocator('[data-testid="message-body-frame"]').locator('.card'),
    ).toHaveCSS('background-color', 'rgb(28, 31, 36)');

    await toggle.click();
    await expect(body).toHaveAttribute('data-look', 'paper');
    await expect(toggle).toHaveAttribute('title', 'Show dark');
    await expect(
      message.frameLocator('[data-testid="message-body-frame"]').locator('.card'),
    ).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    // The other messages keep their dark rendering.
    await expect(
      page
        .getByTestId('gallery-dark')
        .getByTestId('gallery-email-simple-html')
        .locator('[data-slot=message-body]'),
    ).toHaveAttribute('data-look', 'dark');

    await toggle.click();
    await expect(body).toHaveAttribute('data-look', 'dark');
    await expect(toggle).toHaveAttribute('title', 'Show original');
  });

  test('frames keep their sandbox and CSP in every look', async ({ page }) => {
    const frames = page.getByTestId('gallery-dark').getByTestId('message-body-frame');
    await expect(frames).toHaveCount(DARK_MODE_FIXTURES.length);
    for (const frame of await frames.all()) {
      await expect(frame).toHaveAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox');
      await expect(frame).toHaveAttribute('srcdoc', /script-src 'none'/);
    }
  });
});
