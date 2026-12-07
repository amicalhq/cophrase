// SPDX-License-Identifier: AGPL-3.0-only

import { FakeServer } from '@cophrase/client/testing';
import { MAIL_COMMANDS } from '@cophrase/contracts';
import { REQUESTED_SCOPES } from '@cophrase/mail-providers/scopes';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { mockApi, type MockApiOptions } from '@cophrase/app/e2e';

const CLIENT_ID = '1234567890-abc.apps.googleusercontent.com';
const CLIENT_SECRET = 'test-client-secret';

/** The desktop app's own server, with or without a built-in Google client. */
function builtInServer(
  builtInGoogle: boolean,
  mail: { mailboxes?: []; threads: number } = { threads: 6 },
) {
  return new FakeServer({
    deployment: 'embedded',
    mail: {
      fixtures: false,
      ...mail,
      oauth: { builtInGoogle, scopes: REQUESTED_SCOPES },
    },
  });
}

/** A page of the desktop app: the API is mocked and the desktop sign-in has its stand-in. */
async function openBuiltIn(context: BrowserContext, server: FakeServer, options?: MockApiOptions) {
  await mockApi(context, server, options);
  await context.addInitScript(() => {
    (window as unknown as { __cophraseFakeSignIn: boolean }).__cophraseFakeSignIn = true;
  });
}

/** Bodies of the requests the server received at `path`. */
function bodies(server: FakeServer, path: string) {
  return server.requests.filter((r) => r.path === path).map((r) => r.body);
}

function commands(server: FakeServer, type: string) {
  return bodies(server, '/v1/commands')
    .filter((body) => (body as { type?: string }).type === type)
    .map((body) => (body as { payload: Record<string, unknown> }).payload);
}

async function saveApp(page: Page, clientId = CLIENT_ID) {
  const dialog = page.getByTestId('google-app-dialog');
  await dialog.getByLabel('Client ID').fill(clientId);
  await dialog.getByLabel('Client secret').fill(CLIENT_SECRET);
  await dialog.getByRole('button', { name: 'Save app' }).click();
  await expect(dialog.getByTestId('google-app')).toContainText(clientId);
  return dialog;
}

const accountRow = (page: Page, address: string) =>
  page.getByTestId('account-row').filter({ hasText: address });

test.describe('your own Google app', () => {
  test('without a built-in Google client, Gmail connects through an app of your own', async ({
    context,
    page,
  }) => {
    const server = builtInServer(false);
    await openBuiltIn(context, server);
    await page.goto('/settings/accounts');
    // The way in is a section of its own, not tucked under Advanced.
    await expect(page.getByTestId('accounts-google-app')).toContainText('Your Google app');
    await expect(page.getByTestId('accounts-advanced')).toHaveCount(0);

    await page.getByTestId('accounts-add').click();
    await page
      .getByTestId('add-account-dialog')
      .getByRole('button', { name: 'Continue with Google' })
      .click();
    const dialog = page.getByTestId('google-app-dialog');
    await expect(dialog.getByRole('heading', { name: 'Use your own Google app' })).toBeVisible();

    // The setup steps: the three APIs, the client type, the scopes the server requests, and the
    // 7-day expiry in testing.
    const setup = dialog.getByTestId('google-app-setup');
    await expect(setup).toContainText('Gmail API');
    await expect(setup).toContainText('Google Calendar API');
    await expect(setup).toContainText('People API');
    await expect(setup).toContainText('Desktop app');
    await expect(dialog.getByTestId('google-app-scopes').getByRole('listitem')).toHaveText([
      ...REQUESTED_SCOPES.gmail,
    ]);
    await expect(dialog.getByTestId('google-app-publish-note')).toContainText('7 days');

    // A secret pasted as the client ID is caught before anything is sent.
    await dialog.getByLabel('Client ID').fill('GOCSPX-not-a-client-id');
    await dialog.getByLabel('Client secret').fill(CLIENT_SECRET);
    await dialog.getByRole('button', { name: 'Save app' }).click();
    await expect(dialog.getByTestId('google-app-problem')).toContainText(
      'ends with .apps.googleusercontent.com',
    );
    expect(commands(server, MAIL_COMMANDS.createOAuthClient)).toEqual([]);

    await saveApp(page);
    expect(commands(server, MAIL_COMMANDS.createOAuthClient)).toEqual([
      {
        id: expect.stringMatching(/^oac_/),
        provider: 'gmail',
        kind: 'desktop',
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
      },
    ]);
    // Saved: the secret is not on the page any more, and there is no field holding it.
    await expect(dialog.getByLabel('Client secret')).toHaveCount(0);
    await expect(dialog).not.toContainText(CLIENT_SECRET);
    await expect(dialog.getByTestId('google-app')).toContainText('No accounts connected yet');

    // Linking goes through the saved app.
    await dialog.getByTestId('google-app-connect').click();
    await expect(dialog).toBeHidden();
    await expect(page.getByTestId('add-account-dialog')).toBeHidden();
    await expect(accountRow(page, 'ada@gmail.example')).toContainText('Synced');
    const [saved] = server.mail!.oauth.clients;
    expect(bodies(server, '/v1/mail/oauth/gmail/start')).toEqual([
      expect.objectContaining({ client: 'desktop', oauthClientId: saved!.id }),
    ]);

    // Listed with its account; deleting it says which accounts need reconnecting.
    await expect(page.getByTestId('google-app-row')).toContainText('1 app saved · 1 account');
    await page.getByTestId('google-app-manage').click();
    await expect(dialog.getByTestId('google-app')).toContainText('ada@gmail.example');
    await dialog.getByRole('button', { name: `Delete ${CLIENT_ID}` }).click();
    const confirm = page.getByTestId('google-app-delete-dialog');
    await expect(confirm).toContainText(
      '1 account connected with it (ada@gmail.example) will stop syncing until you reconnect it.',
    );
    await confirm.getByRole('button', { name: 'Delete app' }).click();
    await expect(confirm).toBeHidden();
    await expect(dialog.getByTestId('google-app')).toHaveCount(0);
    await expect(dialog.getByLabel('Client ID')).toBeVisible();
    expect(server.mail!.oauth.clients).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(accountRow(page, 'ada@gmail.example')).toContainText('Sign-in expired');

    // Nothing left to sign in with: reconnecting says what to do.
    await accountRow(page, 'ada@gmail.example').getByRole('button', { name: 'Reconnect' }).click();
    await expect(
      page.getByText('Add your own Google app in Settings → Accounts to connect Gmail.'),
    ).toBeVisible();
  });

  test('with a built-in Google client, Google sign-in is unchanged and the option sits under Advanced', async ({
    context,
    page,
  }) => {
    const server = builtInServer(true);
    await openBuiltIn(context, server);
    await page.goto('/settings/accounts');
    await expect(page.getByTestId('accounts-advanced')).toBeVisible();
    await expect(page.getByTestId('accounts-google-app')).toHaveCount(0);
    await expect(page.getByTestId('google-app-row')).toBeHidden();

    // "Continue with Google" signs in with the built-in client.
    await page.getByTestId('accounts-add').click();
    await expect(
      page
        .getByTestId('add-account-dialog')
        .getByRole('button', { name: 'Continue with Microsoft' }),
    ).toBeVisible();
    await page
      .getByTestId('add-account-dialog')
      .getByRole('button', { name: 'Continue with Google' })
      .click();
    await expect(page.getByTestId('add-account-dialog')).toBeHidden();
    await expect(accountRow(page, 'ada@gmail.example')).toBeVisible();
    await expect(page.getByTestId('google-app-dialog')).toHaveCount(0);
    expect(bodies(server, '/v1/mail/oauth/gmail/start')).toEqual([
      expect.not.objectContaining({ oauthClientId: expect.anything() }),
    ]);

    // Advanced: save an app of your own and link a second account with it.
    await page.getByTestId('accounts-advanced').getByRole('button', { name: 'Advanced' }).click();
    await page.getByTestId('google-app-manage').click();
    const dialog = await saveApp(page);
    await dialog.getByTestId('google-app-connect').click();
    await expect(dialog).toBeHidden();
    await expect(accountRow(page, 'ada.2@gmail.example')).toBeVisible();
    const [saved] = server.mail!.oauth.clients;
    expect(saved!.mailboxIds).toHaveLength(1);
    expect(bodies(server, '/v1/mail/oauth/gmail/start').at(-1)).toMatchObject({
      oauthClientId: saved!.id,
    });
    await expect(page.getByTestId('google-app-row')).toContainText('1 app saved · 1 account');

    // The account linked with the app reconnects through it; the other one stays built-in.
    await page.getByTestId('google-app-manage').click();
    await dialog.getByRole('button', { name: `Delete ${CLIENT_ID}` }).click();
    const confirm = page.getByTestId('google-app-delete-dialog');
    await confirm.getByRole('button', { name: 'Delete app' }).click();
    await expect(confirm).toBeHidden();
    await expect(dialog.getByTestId('google-app')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(accountRow(page, 'ada.2@gmail.example')).toContainText('Sign-in expired');
    await expect(accountRow(page, 'ada@gmail.example')).toContainText('Synced');
    await accountRow(page, 'ada.2@gmail.example')
      .getByRole('button', { name: 'Reconnect' })
      .click();
    await expect(accountRow(page, 'ada.2@gmail.example')).toContainText('Synced');
    expect(bodies(server, '/v1/mail/oauth/gmail/start').at(-1)).toEqual(
      expect.not.objectContaining({ oauthClientId: expect.anything() }),
    );
  });

  test('without a built-in Microsoft client, Microsoft sign-in is not offered', async ({
    context,
    page,
  }) => {
    const server = new FakeServer({
      deployment: 'embedded',
      mail: { threads: 6, fixtures: false, oauth: { builtInMicrosoft: false } },
    });
    await openBuiltIn(context, server);
    await page.goto('/settings/accounts');
    await page.getByTestId('accounts-add').click();
    const add = page.getByTestId('add-account-dialog');
    await expect(add.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
    await expect(add.getByRole('button', { name: 'Other email (IMAP)' })).toBeVisible();
    await expect(add.getByRole('button', { name: 'Continue with Microsoft' })).toHaveCount(0);
  });

  test('first-run setup leaves Microsoft sign-in out when there is no built-in client', async ({
    context,
    page,
  }) => {
    const server = new FakeServer({
      deployment: 'embedded',
      mail: { mailboxes: [], threads: 0, fixtures: false, oauth: { builtInMicrosoft: false } },
    });
    await openBuiltIn(context, server, { onboarding: 'pending' });
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Link your email' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Other email (IMAP)' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Continue with Microsoft' })).toHaveCount(0);
  });

  test('first-run setup links Gmail through your own app when there is no built-in client', async ({
    context,
    page,
  }) => {
    const server = builtInServer(false, { mailboxes: [], threads: 0 });
    await openBuiltIn(context, server, { onboarding: 'pending' });
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Link your email' })).toBeVisible();
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    const dialog = await saveApp(page);
    await dialog.getByTestId('google-app-connect').click();
    await expect(dialog).toBeHidden();
    await expect(page.getByTestId('onboarding-accounts')).toContainText('ada@gmail.example');
  });
});
