// SPDX-License-Identifier: AGPL-3.0-only

import { FakeServer } from '@cophrase/client/testing';
import { BUILT_IN_THEMES, exportTheme } from '@cophrase/theme';
import { expect, test, type Page } from '@playwright/test';
import { API_URL, mockApi } from '@cophrase/app/e2e';

// The development page uses the server a spec brings (the API is mocked) instead of its own.
test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    (window as unknown as { __cophraseFakeSignIn: boolean }).__cophraseFakeSignIn = true;
  });
});

const cssVar = (page: Page, name: string) =>
  page.evaluate(
    (variable) => getComputedStyle(document.documentElement).getPropertyValue(variable).trim(),
    name,
  );

const commands = (server: Awaited<ReturnType<typeof mockApi>>['server']) =>
  server.requests.filter((r) => r.path === '/v1/commands' && r.body).map((r) => r.body);

test.describe('appearance', () => {
  test.beforeEach(async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' });
  });

  test('a preset applies at once and syncs', async ({ context, page }) => {
    const { server } = await mockApi(context, new FakeServer());
    await page.goto('/settings/appearance');
    await page.getByTestId('appearance-theme').click();
    await page.getByTestId('theme-option-paper').click();
    const paper = BUILT_IN_THEMES.find((theme) => theme.id === 'paper')!;
    await expect.poll(() => cssVar(page, '--cp-surface-app')).toBe(paper.colors.light.surfaceApp);
    await expect(page.getByTestId('appearance-theme')).toContainText('Paper');
    await expect
      .poll(() => commands(server))
      .toContainEqual(
        expect.objectContaining({
          type: 'settings.update',
          payload: { key: 'appearance', value: expect.objectContaining({ themeId: 'paper' }) },
        }),
      );

    // First paint comes from this device's cache: with the server unreachable, a reload still
    // starts in Paper.
    await context.unrouteAll({ behavior: 'ignoreErrors' });
    await context.route(`${API_URL}/**`, (route) => route.abort());
    await page.reload();
    expect(await cssVar(page, '--cp-surface-app')).toBe(paper.colors.light.surfaceApp);
    expect(await cssVar(page, '--radius')).toBe(paper.radius);
  });

  test('accent, font, radius and glass apply at once', async ({ context, page }) => {
    await mockApi(context, new FakeServer());
    await page.goto('/settings/appearance');
    const accent = page.getByTestId('appearance-accent').getByRole('textbox', {
      name: 'Accent',
      exact: true,
    });
    await accent.fill('oklch(0.55 0.2 30)');
    await accent.press('Enter');
    await expect.poll(() => cssVar(page, '--cp-accent')).toBe('oklch(0.55 0.2 30)');

    await page.getByTestId('appearance-font').selectOption('system');
    await expect.poll(() => cssVar(page, '--cp-font-sans')).toMatch(/^ui-sans-serif/);

    await page.getByTestId('appearance-radius').getByRole('button', { name: 'None' }).click();
    await expect.poll(() => cssVar(page, '--radius')).toBe('0');

    await page.getByTestId('appearance-glass').click();
    await expect(page.locator('html')).toHaveAttribute('data-glass', '');

    await page.getByTestId('appearance-reset').click();
    await expect.poll(() => cssVar(page, '--radius')).toBe('0.5rem');
    await expect(page.locator('html')).not.toHaveAttribute('data-glass');
  });

  test('a custom theme is created, warned about, exported, imported and deleted', async ({
    context,
    page,
  }) => {
    await mockApi(context, new FakeServer());
    await page.goto('/settings/appearance');

    // Editing a built-in theme's background warns first, then saves a copy.
    const background = page.getByTestId('appearance-background').getByRole('textbox', {
      name: 'Background',
      exact: true,
    });
    await background.fill('oklch(0.55 0 0)');
    await background.press('Enter');
    await expect(page.getByTestId('appearance-contrast-warning')).toBeVisible();
    await expect(page.getByTestId('appearance-theme')).toContainText('Default');
    await page.getByTestId('appearance-save-anyway').click();
    await expect(page.getByTestId('appearance-theme')).toContainText('Default copy');
    await expect.poll(() => cssVar(page, '--cp-surface-app')).toBe('oklch(0.55 0 0)');

    // Rename, then export the file.
    await page.getByTestId('appearance-theme-name').fill('Slate');
    await page.getByTestId('appearance-theme-name').press('Enter');
    await expect(page.getByTestId('appearance-theme')).toContainText('Slate');
    const download = page.waitForEvent('download');
    await page.getByTestId('appearance-export').click();
    expect((await download).suggestedFilename()).toBe('slate.theme.json');

    // A theme with a non-oklch color is refused with a clear error.
    const frost = BUILT_IN_THEMES.find((theme) => theme.id === 'frost')!;
    const bad = structuredClone(frost);
    bad.colors.dark.accent = 'rgb(0 0 255)';
    await page.getByTestId('appearance-import').click();
    await page.getByTestId('appearance-import-text').fill(JSON.stringify(bad));
    await page.getByTestId('appearance-import-submit').click();
    await expect(page.getByTestId('appearance-import-error')).toContainText(
      'colors.dark.accent is "rgb(0 0 255)"',
    );

    // A valid one is imported under a fresh id and selected.
    await page
      .getByTestId('appearance-import-text')
      .fill(exportTheme({ ...frost, name: 'Glacier' }));
    await page.getByTestId('appearance-import-submit').click();
    await expect(page.getByTestId('appearance-import-dialog')).toBeHidden();
    await expect(page.getByTestId('appearance-theme')).toContainText('Glacier');
    await expect.poll(() => cssVar(page, '--cp-surface-app')).toBe(frost.colors.light.surfaceApp);

    // Delete goes back to the default theme.
    await page.getByTestId('appearance-delete').click();
    await page
      .getByTestId('appearance-delete-confirm')
      .getByRole('button', { name: 'Delete theme' })
      .click();
    await expect(page.getByTestId('appearance-theme')).toContainText('Default');
    await page.getByTestId('appearance-theme').click();
    await expect(page.getByTestId('theme-option-default')).toBeVisible();
    await expect(page.getByRole('menuitemradio', { name: 'Glacier' })).toHaveCount(0);
    await expect(page.getByRole('menuitemradio', { name: 'Slate' })).toHaveCount(1);
  });
});
