// SPDX-License-Identifier: AGPL-3.0-only

import { FakeServer } from '@cophrase/client/testing';
import { MAIL_COMMANDS } from '@cophrase/contracts';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { mockApi } from '@cophrase/app/e2e';

// The development page uses the server a spec brings (the API is mocked) instead of its own.
test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    (window as unknown as { __cophraseFakeSignIn: boolean }).__cophraseFakeSignIn = true;
  });
});

function mailServer() {
  return new FakeServer({ mail: { threads: 60 } });
}

/** Payloads of the commands the server received, by type. */
function payloads(server: FakeServer, type: string) {
  return server.requests
    .filter((r) => r.path === '/v1/commands' && (r.body as { type?: string })?.type === type)
    .map((r) => (r.body as { payload: Record<string, unknown> }).payload);
}

async function openImapForm(page: Page) {
  await page.goto('/settings/accounts');
  await page.getByRole('button', { name: 'Add account' }).click();
  const dialog = page.getByTestId('add-account-dialog');
  await dialog.getByRole('button', { name: 'Other email (IMAP)' }).click();
  return dialog;
}

async function fillImap(dialog: Locator, address: string) {
  await dialog.getByLabel('Email address').fill(address);
  await dialog.getByLabel('IMAP server').fill('imap.fastmail.example');
  await dialog.getByLabel('Password', { exact: true }).fill('app-password');
}

async function choosePort(page: Page, scope: Locator, option: string) {
  await scope.getByLabel('SMTP port').click();
  await page.getByRole('option', { name: option, exact: true }).click();
}

test.describe('IMAP sending (SMTP)', () => {
  test('links an IMAP account without SMTP, and with SMTP using the IMAP login', async ({
    context,
    page,
  }) => {
    const server = mailServer();
    await mockApi(context, server);

    let dialog = await openImapForm(page);
    await fillImap(dialog, 'nosmtp@fastmail.example');
    await dialog.getByRole('button', { name: 'Add account' }).click();
    await expect(dialog).toBeHidden();
    const plain = page.getByTestId('account-row').filter({ hasText: 'nosmtp@fastmail.example' });
    await expect(plain.getByTestId('account-sending')).toHaveText('· Sending not set up');
    await expect(plain.getByRole('button', { name: 'Set up sending' })).toBeVisible();
    const first = payloads(server, MAIL_COMMANDS.linkImap).at(-1)!;
    expect(first).not.toHaveProperty('smtp');
    expect(first).not.toHaveProperty('smtpUsername');
    expect(first).not.toHaveProperty('smtpPassword');

    dialog = await openImapForm(page);
    await fillImap(dialog, 'me@fastmail.example');
    await dialog.getByLabel('SMTP server').fill('smtp.fastmail.example');
    await choosePort(page, dialog, '587 (STARTTLS)');
    await dialog.getByRole('button', { name: 'Add account' }).click();
    await expect(dialog).toBeHidden();
    const row = page.getByTestId('account-row').filter({ hasText: 'me@fastmail.example' });
    await expect(row.getByTestId('account-sending')).toHaveText('· Sending is set up');
    await expect(row.getByRole('button', { name: 'Set up sending' })).toHaveCount(0);
    await row.getByRole('button', { name: 'Actions for me@fastmail.example' }).click();
    await expect(page.getByRole('menuitem', { name: 'Change sending…' })).toBeVisible();
    await page.keyboard.press('Escape');
    const sent = payloads(server, MAIL_COMMANDS.linkImap).at(-1)!;
    expect(sent.smtp).toEqual({ host: 'smtp.fastmail.example', port: 587, security: 'starttls' });
    expect(sent).not.toHaveProperty('smtpUsername');
    expect(sent).not.toHaveProperty('smtpPassword');
  });

  test('sends a separate SMTP login only when asked, and shows SMTP rejections', async ({
    context,
    page,
  }) => {
    const server = mailServer();
    await mockApi(context, server);
    const dialog = await openImapForm(page);
    await fillImap(dialog, 'me@fastmail.example');
    await expect(dialog.getByLabel('SMTP username')).toHaveCount(0);
    await dialog.getByLabel('Use a different SMTP login').check();
    await dialog.getByLabel('SMTP server').fill('fail.fastmail.example');
    await dialog.getByLabel('SMTP username').fill('smtp-user');
    await dialog.getByLabel('SMTP password').fill('smtp-secret');
    await dialog.getByRole('button', { name: 'Add account' }).click();
    await expect(dialog.getByTestId('imap-error')).toHaveText(
      'The SMTP server rejected the username or password.',
    );
    await expect(dialog).not.toContainText('smtp-secret');

    await dialog.getByLabel('SMTP server').fill('smtp.fastmail.example');
    await dialog.getByRole('button', { name: 'Add account' }).click();
    await expect(dialog).toBeHidden();
    const sent = payloads(server, MAIL_COMMANDS.linkImap).at(-1)!;
    expect(sent.smtp).toEqual({ host: 'smtp.fastmail.example', port: 465, security: 'tls' });
    expect(sent.smtpUsername).toBe('smtp-user');
    expect(sent.smtpPassword).toBe('smtp-secret');
    expect(sent.password).toBe('app-password');
    const row = page.getByTestId('account-row').filter({ hasText: 'me@fastmail.example' });
    await expect(row.getByTestId('account-sending')).toHaveText('· Sending is set up');
  });

  test('sets up sending on an existing IMAP account', async ({ context, page }) => {
    const server = mailServer();
    const studio = server.mail!.mailboxes.find((m) => m.provider === 'imap')!;
    await mockApi(context, server);
    await page.goto('/settings/accounts');
    const row = page.getByTestId('account-row').filter({ hasText: studio.address });
    await expect(row.getByTestId('account-sending')).toHaveText('· Sending not set up');
    const gmail = page.getByTestId('account-row').filter({ hasText: 'Gmail' });
    await expect(gmail.getByTestId('account-sending')).toHaveCount(0);

    await row.getByRole('button', { name: 'Set up sending' }).click();
    const dialog = page.getByTestId('smtp-dialog');
    await dialog.getByLabel('SMTP server').fill('fail.studio.example');
    await dialog.getByLabel('SMTP password').fill('wrong-password');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog.getByTestId('smtp-result')).toHaveText(
      'The SMTP server rejected the username or password',
    );
    await expect(dialog).not.toContainText('wrong-password');

    await dialog.getByLabel('SMTP server').fill('private.studio.example');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog.getByTestId('smtp-result')).toHaveText(
      'This SMTP server address or port is not allowed',
    );
    await expect(row.getByTestId('account-sending')).toHaveText('· Sending not set up');

    await dialog.getByLabel('SMTP server').fill('smtp.studio.example');
    await dialog.getByLabel('SMTP password').fill('');
    await choosePort(page, dialog, '587 (STARTTLS)');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toBeHidden();
    await expect(row.getByTestId('account-sending')).toHaveText('· Sending is set up');
    await expect(row.getByRole('button', { name: 'Set up sending' })).toHaveCount(0);
    await row.getByRole('button', { name: `Actions for ${studio.address}` }).click();
    await expect(page.getByRole('menuitem', { name: 'Change sending…' })).toBeVisible();
    await page.keyboard.press('Escape');

    const sent = payloads(server, MAIL_COMMANDS.setSmtp);
    expect(sent).toHaveLength(3);
    expect(sent[0]).toEqual({
      mailboxId: studio.id,
      host: 'fail.studio.example',
      port: 465,
      security: 'tls',
      password: 'wrong-password',
    });
    // Empty login fields mean the IMAP login is used: nothing is sent for them.
    expect(sent[2]).toEqual({
      mailboxId: studio.id,
      host: 'smtp.studio.example',
      port: 587,
      security: 'starttls',
    });
  });
});
