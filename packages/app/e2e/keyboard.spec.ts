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

const rows = (page: Page) => page.getByTestId('thread-row');
const cursorRow = (page: Page) => page.locator('[data-testid="thread-row"][data-cursor]');
const peek = (page: Page) => page.getByTestId('reader');
const palette = (page: Page) => page.getByTestId('command-palette');
const sheet = (page: Page) => page.getByTestId('shortcut-sheet');
const sheetEntry = (page: Page, action: string) =>
  page.locator(`[data-testid="shortcut-sheet-entry"][data-action="${action}"]`);
const settingsRow = (page: Page, action: string) =>
  page.locator(`[data-testid="shortcut-row"][data-action="${action}"]`);

function settingsWrites(server: FakeServer) {
  return server.requests.filter(
    (r) =>
      r.path === '/v1/commands' &&
      (r.body as { type?: string } | undefined)?.type === 'settings.update',
  );
}

async function openInbox(page: Page, server: FakeServer) {
  await page.goto('/');
  await expect(rows(page).first()).toContainText(server.mail!.view('inbox')[0]!.subject);
}

test.describe('keyboard', () => {
  test('moves through the inbox and between views with keys only', async ({ context, page }) => {
    const server = new FakeServer({ mail: { threads: 40 } });
    await mockApi(context, server);
    const inbox = server.mail!.view('inbox');
    await openInbox(page, server);

    await page.keyboard.press('j');
    await expect(cursorRow(page)).toHaveAttribute('data-thread', inbox[0]!.id);
    await page.keyboard.press('j');
    await page.keyboard.press('j');
    await expect(cursorRow(page)).toHaveAttribute('data-thread', inbox[2]!.id);
    await page.keyboard.press('k');
    await expect(cursorRow(page)).toHaveAttribute('data-thread', inbox[1]!.id);

    await page.keyboard.press('g');
    await page.keyboard.press('s');
    await expect(page).toHaveURL(/\/mail\/starred$/);
    await expect(page.getByRole('heading', { name: 'Starred' })).toBeVisible();
    await page.keyboard.press('g');
    await page.keyboard.press('i');
    await expect(page).toHaveURL(/\/$/);

    // `/` opens search and focuses it; single keys then type instead of navigating.
    await page.keyboard.press('/');
    await expect(page.getByRole('searchbox', { name: 'Search mail' })).toBeFocused();
    await page.keyboard.type('jk');
    await expect(page.getByRole('searchbox', { name: 'Search mail' })).toHaveValue('jk');
    await expect(page).toHaveURL(/\/search/);
  });

  test('opens and closes the reader from the keyboard', async ({ context, page }) => {
    const server = new FakeServer({ mail: { threads: 40 } });
    await mockApi(context, server);
    const inbox = server.mail!.view('inbox');
    await openInbox(page, server);

    await page.keyboard.press('j');
    await page.keyboard.press('j');
    await page.keyboard.press('o');
    await expect(peek(page).getByRole('heading', { level: 2 })).toHaveText(inbox[1]!.subject);
    await page.keyboard.press('j');
    await expect(peek(page).getByRole('heading', { level: 2 })).toHaveText(inbox[2]!.subject);
    await page.keyboard.press('Escape');
    await expect(peek(page)).toBeHidden();
    await expect(page).not.toHaveURL(/thread=/);
    await expect(cursorRow(page)).toHaveAttribute('data-thread', inbox[2]!.id);
  });

  test('the palette lists actions with their keys and runs a navigation', async ({
    context,
    page,
  }) => {
    const server = new FakeServer({ mail: { threads: 40 } });
    await mockApi(context, server);
    await openInbox(page, server);

    await page.keyboard.press('ControlOrMeta+k');
    const input = page.getByRole('combobox', { name: 'Command' });
    await expect(input).toBeFocused();
    await expect(palette(page).getByRole('listbox')).toBeVisible();
    // Shortcuts are paused while the palette has focus.
    await page.keyboard.type('starred');
    await expect(input).toHaveValue('starred');
    const starred = page.getByRole('option', { name: /^Starred/ });
    await expect(starred.getByRole('img', { name: 'G then S' })).toBeVisible();
    await expect(page.getByRole('option').first()).toContainText('Search mail for “starred”');
    await page.keyboard.press('ArrowDown');
    await expect(starred).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Enter');
    await expect(palette(page)).toBeHidden();
    await expect(page).toHaveURL(/\/mail\/starred$/);

    // ⌘K toggles, and the palette shows the cheat sheet action with its key.
    await page.keyboard.press('ControlOrMeta+k');
    await page.keyboard.type('shortcuts');
    await expect(
      page.getByRole('option', { name: /Show keyboard shortcuts/ }).getByRole('img', { name: '?' }),
    ).toBeVisible();
    await page.keyboard.press('ControlOrMeta+k');
    await expect(palette(page)).toBeHidden();
  });

  test('a rebound key works and shows in the cheat sheet', async ({ context, page }) => {
    const server = new FakeServer({ mail: { threads: 40 } });
    await mockApi(context, server);
    await page.goto('/settings/shortcuts');

    const starred = settingsRow(page, 'nav.starred');
    await starred.getByRole('button', { name: 'Change G then S for Go to Starred' }).click();
    await expect(starred.getByText('Press keys…', { exact: true }).first()).toBeVisible();
    await page.keyboard.press('g');
    await page.keyboard.press('x');
    await expect(
      starred.getByRole('button', { name: 'Change G then X for Go to Starred' }),
    ).toBeVisible();
    await expect.poll(() => settingsWrites(server).length).toBe(1);
    expect(settingsWrites(server)[0]!.body).toMatchObject({
      payload: { key: 'shortcuts', value: { overrides: { 'nav.starred': ['g x'] } } },
    });

    // A key another action uses is refused until the user moves it.
    const done = settingsRow(page, 'thread.done');
    await done.getByRole('button', { name: 'Change E for Mark done' }).click();
    await page.keyboard.press('/');
    await expect(done.getByRole('alert')).toContainText('is used by “Search mail”');
    await done.getByRole('button', { name: 'Cancel' }).click();
    await expect(done.getByRole('alert')).toBeHidden();
    await expect(done.getByRole('button', { name: 'Change E for Mark done' })).toBeVisible();
    expect(settingsWrites(server)).toHaveLength(1);

    await page.locator('body').press('?');
    await expect(sheet(page)).toBeVisible();
    await expect(
      sheetEntry(page, 'nav.starred').getByRole('img', { name: 'G then X' }),
    ).toBeVisible();
    await expect(
      sheetEntry(page, 'nav.starred').getByRole('img', { name: 'G then S' }),
    ).toHaveCount(0);
    await expect(page.getByRole('dialog')).toContainText('CoPhrase preset, 1 changed');
    await page.keyboard.press('Escape');
    await expect(sheet(page)).toBeHidden();

    await page.keyboard.press('g');
    await page.keyboard.press('x');
    await expect(page).toHaveURL(/\/mail\/starred$/);
  });

  test('switching to the Gmail preset changes the keys', async ({ context, page }) => {
    const server = new FakeServer({ mail: { threads: 40 } });
    await mockApi(context, server);
    await page.goto('/settings/shortcuts');

    await expect(settingsRow(page, 'thread.done').getByRole('img', { name: 'E' })).toBeVisible();
    await page.getByRole('button', { name: 'Gmail' }).click();
    await expect(page.getByRole('button', { name: 'Gmail' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(settingsRow(page, 'thread.archive').getByRole('img', { name: 'E' })).toBeVisible();
    await expect(settingsRow(page, 'thread.done')).toContainText('Not set');
    await expect(settingsRow(page, 'thread.snooze').getByRole('img', { name: 'B' })).toBeVisible();
    await expect.poll(() => settingsWrites(server).length).toBe(1);
    expect(settingsWrites(server)[0]!.body).toMatchObject({
      payload: { key: 'shortcuts', value: { preset: 'gmail' } },
    });

    await page.locator('body').press('?');
    await expect(page.getByRole('dialog')).toContainText('Gmail preset');
    await expect(sheetEntry(page, 'thread.close').getByRole('img', { name: 'U' })).toBeVisible();
    await expect(sheetEntry(page, 'thread.done')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(sheet(page)).toBeHidden();

    // In the inbox, Gmail's `u` goes back to the list.
    await page.keyboard.press('g');
    await page.keyboard.press('i');
    await expect(rows(page).first()).toBeVisible();
    await page.keyboard.press('j');
    await page.keyboard.press('Enter');
    await expect(peek(page)).toBeVisible();
    await page.keyboard.press('u');
    await expect(peek(page)).toBeHidden();
  });
});
