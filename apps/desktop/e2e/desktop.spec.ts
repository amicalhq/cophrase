// SPDX-License-Identifier: AGPL-3.0-only

import { expect, test, type Page } from '@playwright/test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  appProcessIds,
  harnessPorts,
  launchApp,
  listeningSockets,
  newUserDataDir,
  openSecondWindow,
  showNotes,
  removeUserDataDirs,
  resultsDir,
  serverCall,
  type ServerStatus,
} from './app.ts';
import { oklchToHex } from '@cophrase/theme';
import { desktopRootFlags } from '../src/shared/root-flags.ts';
import { TITLEBAR_HEIGHT, windowBackground } from '../src/main/window-chrome.ts';

async function addNote(page: Page, text: string) {
  await page.getByLabel('Note text').fill(text);
  await page.getByRole('button', { name: 'Add note' }).click();
}

const noteRow = (page: Page, text: string) =>
  page.getByTestId('note-row').filter({ hasText: text });

test.afterEach(removeUserDataDirs);

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map((entry) => join(dir, entry))
    .filter((path) => statSync(path).isFile());
}

test('first run migrates the embedded server; data survives a restart', async () => {
  const userDataDir = newUserDataDir();
  const first = await launchApp(userDataDir);
  const window = await showNotes(await first.firstWindow());
  await expect(window.getByRole('heading', { name: 'Notes' })).toBeVisible();

  const status = await serverCall<ServerStatus>(first, 'status');
  expect(status.firstRun).toBe(true);
  expect(status.dataDir).toBe(join(userDataDir, 'pglite'));
  expect(status.migrations.core).toBeGreaterThan(0);
  expect(status.migrations['notes-demo']).toBeGreaterThan(0);
  expect(status.migrations['tags-demo']).toBeGreaterThan(0);

  await addNote(window, 'Persisted across restarts');
  await expect(noteRow(window, 'Persisted across restarts')).toBeVisible();
  await first.close();

  const second = await launchApp(userDataDir);
  const reopened = await showNotes(await second.firstWindow());
  await expect(noteRow(reopened, 'Persisted across restarts')).toBeVisible();
  const again = await serverCall<ServerStatus>(second, 'status');
  expect(again.firstRun).toBe(false);
  expect(again.migrations).toEqual(status.migrations);
  await second.close();
});

test('a note created in one window appears in another through the event channel', async () => {
  const app = await launchApp(newUserDataDir());
  const one = await showNotes(await app.firstWindow());
  await expect(one.getByTestId('notes-empty')).toBeVisible();
  const two = await showNotes(await openSecondWindow(app));
  await expect(two.getByTestId('notes-empty')).toBeVisible();

  await addNote(one, 'Written in window one');
  await expect(noteRow(one, 'Written in window one')).toBeVisible();
  await expect(noteRow(two, 'Written in window one')).toBeVisible();

  await addNote(two, 'Written in window two');
  await expect(noteRow(one, 'Written in window two')).toBeVisible();

  // A reload gets fresh ports and catches up from the server.
  await one.reload();
  await expect(noteRow(one, 'Written in window two')).toBeVisible();
  await addNote(one, 'After reload');
  await expect(noteRow(two, 'After reload')).toBeVisible();
  await app.close();
});

test('the AI dock streams a chat answer over the MessagePort bridge (built-in server)', async () => {
  const app = await launchApp(newUserDataDir());
  const window = await showNotes(await app.firstWindow());
  // The scripted fake answers (an end-to-end build never calls a vendor).
  await serverCall(app, 'aiSetup');
  await serverCall(app, 'aiScript', {
    replies: [{ text: 'Built-in answers stream through the events port.' }],
  });
  await window.getByTestId('tray-ai').click();
  const dock = window.getByTestId('ai-dock');
  await expect(dock).toBeVisible();
  await dock.getByTestId('ai-prompt').fill('Are you there?');
  await dock.getByTestId('ai-prompt').press('Enter');
  await expect(dock.getByTestId('ai-message-user')).toHaveText('Are you there?');
  await expect(dock.getByTestId('ai-answer')).toHaveText(
    'Built-in answers stream through the events port.',
  );
  await expect(dock.getByTestId('ai-send')).toBeVisible();
  await app.close();
});

test('a custom skill made in the editor runs as a slash command in the AI dock (built-in server)', async () => {
  const app = await launchApp(newUserDataDir());
  const window = await showNotes(await app.firstWindow());
  await serverCall(app, 'aiSetup');
  await window.getByRole('link', { name: 'Settings' }).click();
  await window.getByRole('link', { name: 'Skills' }).click();
  await window.getByTestId('skill-new').click();
  const editor = window.getByTestId('skill-editor');
  await editor.getByTestId('skill-name').fill('Desk note');
  await editor.getByTestId('skill-slug').fill('desk_note');
  await editor.getByTestId('skill-prompt').fill('Answer in one line.');
  // A thread-free source, so the command runs from the dock with no thread open.
  await editor.getByTestId('skill-context-kind').selectOption('search');
  await editor.getByTestId('skill-context-query').fill('renewal');
  await editor.getByTestId('skill-save').click();
  await expect(window.locator('[data-testid="skill-row"][data-skill="desk_note"]')).toBeVisible();

  await serverCall(app, 'aiScript', { replies: [{ text: 'A custom skill answered.' }] });
  await window.getByTestId('tray-ai').click();
  const dock = window.getByTestId('ai-dock');
  await dock.getByTestId('ai-prompt').fill('/desk');
  await expect(dock.getByRole('option', { name: /\/desk_note/ })).toBeVisible();
  await dock.getByTestId('ai-prompt').press('Enter');
  await expect(dock.getByTestId('ai-prompt')).toHaveValue('/desk_note ');
  await dock.getByTestId('ai-prompt').press('Enter');
  await expect(dock.getByTestId('ai-answer')).toHaveText('A custom skill answered.');
  await app.close();
});

test('the renderer loads cophrase:// blobs through the main-process proxy', async () => {
  const app = await launchApp(newUserDataDir());
  const window = await showNotes(await app.firstWindow());
  await expect(window.getByRole('heading', { name: 'Notes' })).toBeVisible();

  const image = await window.evaluate(async () => {
    const img = new Image();
    img.src = 'cophrase://demo/blobs/blob-test-1';
    await img.decode();
    return { width: img.naturalWidth, height: img.naturalHeight };
  });
  expect(image).toEqual({ width: 64, height: 64 });

  const fetched = await window.evaluate(async () => {
    const response = await fetch('cophrase://demo/blobs/blob-test-1');
    const bytes = new Uint8Array(await response.arrayBuffer());
    return {
      status: response.status,
      type: response.headers.get('content-type'),
      signature: Array.from(bytes.slice(1, 4), (byte) => String.fromCharCode(byte)).join(''),
    };
  });
  expect(fetched).toEqual({ status: 200, type: 'image/png', signature: 'PNG' });

  const missing = await window.evaluate(() =>
    fetch('cophrase://demo/blobs/not%20valid').then((response) => response.status),
  );
  expect(missing).toBe(404);

  // Only blob routes are reachable through the scheme; API routes answer 404 unexecuted.
  const nonBlob = await window.evaluate(() =>
    Promise.all(
      ['cophrase://session', 'cophrase://capabilities', 'cophrase://changes?cursor=0'].map((url) =>
        fetch(url).then((response) => response.status),
      ),
    ),
  );
  expect(nonBlob).toEqual([404, 404, 404]);
  await app.close();
});

// Lists listening sockets with lsof on macOS and Linux and with netstat on Windows.
test('the app opens no listening TCP socket', async () => {
  const userDataDir = newUserDataDir();
  const app = await launchApp(userDataDir);
  const window = await showNotes(await app.firstWindow());
  await addNote(window, 'Served without a socket');
  await expect(noteRow(window, 'Served without a socket')).toBeVisible();
  await expect(window.getByRole('heading', { name: 'Notes' })).toBeVisible();

  const status = await serverCall<ServerStatus>(app, 'status');
  const pids = await appProcessIds(app);
  expect(pids).toContain(status.pid);
  const [mainPid] = await app.evaluate(() => [process.pid]);
  const harness = await harnessPorts(app, userDataDir);

  const listeners = listeningSockets(pids);
  // Only the main process listens, and only on the ports Playwright asked for.
  expect(listeners.filter((listener) => !harness.includes(listener.port))).toEqual([]);
  expect(new Set(listeners.map((listener) => listener.pid))).toEqual(new Set([mainPid]));
  await app.close();
});

test('a secret round-trips through the safeStorage bridge as ciphertext', async () => {
  const userDataDir = newUserDataDir();
  const app = await launchApp(userDataDir);
  await app.firstWindow();
  // Probed once at startup and reported to the UI as a capability.
  const capabilities = await serverCall<{ capabilities: Record<string, { enabled?: boolean }> }>(
    app,
    'capabilities',
  );
  expect(capabilities.capabilities.secretStorage).toEqual({ version: 1 });
  const plaintext = `refresh-token-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const id = await serverCall<string>(app, 'putSecret', { kind: 'test.token', plaintext });
  expect(id).toMatch(/^sec_[0-9a-z]{26}$/);
  expect(await serverCall<string>(app, 'getSecret', { id })).toBe(plaintext);

  const row = await serverCall<{ ciphertextHex: string; keyVersion: number }>(app, 'rawSecret', {
    id,
  });
  const plaintextHex = Buffer.from(plaintext, 'utf8').toString('hex');
  expect(row.keyVersion).toBe(1);
  expect(row.ciphertextHex.length).toBeGreaterThan(plaintextHex.length);
  expect(row.ciphertextHex).not.toContain(plaintextHex);
  // safeStorage ciphertext carries Chromium's OSCrypt version prefix.
  expect(row.ciphertextHex.startsWith(Buffer.from('v10').toString('hex'))).toBe(true);
  await app.close();

  // Nothing on disk (database files, WAL, logs) holds the plaintext.
  const needle = Buffer.from(plaintext, 'utf8');
  const leaks = filesUnder(userDataDir).filter((path) => readFileSync(path).includes(needle));
  expect(leaks).toEqual([]);
});

test('screenshots of the window in light and dark', async () => {
  const app = await launchApp(newUserDataDir());
  const window = await showNotes(await app.firstWindow());
  // CSP violations and script errors surface as console errors.
  const errors: string[] = [];
  window.on('console', (message) => {
    errors.push(...(message.type() === 'error' ? [message.text()] : []));
  });
  window.on('pageerror', (error) => errors.push(error.message));
  await window.reload();
  await window.setViewportSize({ width: 1200, height: 800 });
  await addNote(window, 'Plan the quarterly review');
  await addNote(window, 'Reply to the design feedback');
  await expect(noteRow(window, 'Reply to the design feedback')).toBeVisible();
  // The app never autofocuses; drop the focus left by typing so the capture is at rest.
  await window.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect
    .poll(() => window.evaluate(() => document.activeElement === document.body))
    .toBe(true);

  // Playwright emulates the color scheme for its pages, so emulate rather than set nativeTheme.
  await window.emulateMedia({ colorScheme: 'light' });
  await expect(window.locator('html')).not.toHaveClass(/dark/);
  await window.screenshot({ path: join(resultsDir, 'desktop-light.png') });

  await window.emulateMedia({ colorScheme: 'dark' });
  await expect(window.locator('html')).toHaveClass(/dark/);
  await window.screenshot({ path: join(resultsDir, 'desktop-dark.png') });
  expect(errors).toEqual([]);
  await app.close();
});

test('the window chrome follows the platform: integrated title bar on macOS only', async () => {
  const app = await launchApp(newUserDataDir());
  const window = await showNotes(await app.firstWindow());
  const flags = desktopRootFlags(process.platform);
  const html = window.locator('html');
  await expect(html).toHaveAttribute('data-desktop', flags.desktop);
  await expect(html).toHaveAttribute('data-titlebar', flags.titlebar);

  // The frame header moves the window where the title bar is integrated; the window's own
  // controls (sidebar toggle, back, forward) never do.
  const region = (selector: string) =>
    window
      .locator(selector)
      .first()
      .evaluate((element) => getComputedStyle(element).getPropertyValue('-webkit-app-region'));
  const expected = { integrated: 'drag', native: 'none' }[flags.titlebar];
  expect(await region('header[data-app-region="drag"]')).toBe(expected);
  expect(await region('[data-slot="window-nav"] button')).toBe('no-drag');

  // The band above the sidebar, where the window's controls sit, moves the window too where the
  // title bar is integrated (the native frame moves it elsewhere).
  const bands = await window.locator('[data-slot="sidebar-titlebar"]').evaluateAll((elements) =>
    elements.map((element) => ({
      region: getComputedStyle(element).getPropertyValue('-webkit-app-region'),
      top: element.getBoundingClientRect().top,
      height: element.getBoundingClientRect().height,
    })),
  );
  expect(bands).toEqual([
    {
      region: { integrated: 'drag', native: 'none' }[flags.titlebar],
      top: 0,
      height: TITLEBAR_HEIGHT,
    },
  ]);

  // The sidebar toggle, back and forward sit after the traffic lights (16px + three 14px
  // buttons) or at the corner, and stay there with the sidebar closed; the frame header starts
  // after them.
  const nav = window.getByTestId('window-nav');
  const toggle = window.getByTestId('sidebar-toggle');
  await expect(nav.getByRole('button')).toHaveCount(3);
  const left = { integrated: 76, native: 12 }[flags.titlebar];
  const open = (await toggle.boundingBox())!;
  expect(open.x).toBe(left);
  await toggle.click();
  await expect(window.locator('[data-slot="sidebar"]')).toHaveAttribute('data-state', 'collapsed');
  expect((await toggle.boundingBox())!.x).toBe(open.x);
  const header = window.locator('main header[data-app-region="drag"]').first();
  const inset = { integrated: '164px', native: '100px' }[flags.titlebar];
  await expect(header).toHaveCSS('padding-inline-start', inset);
  await toggle.click();
  await expect(window.locator('[data-slot="sidebar"]')).toHaveAttribute('data-state', 'expanded');

  // The pre-paint background is the sidebar base for the system appearance.
  const native = await app.evaluate(({ BrowserWindow, nativeTheme }) => ({
    background: BrowserWindow.getAllWindows()[0]!.getBackgroundColor(),
    dark: nativeTheme.shouldUseDarkColors,
  }));
  expect(native.background.toLowerCase()).toBe(windowBackground(native.dark));
  await app.close();
});

test('a custom theme paints at first show after a relaunch', async () => {
  const background = 'oklch(0.93 0.05 150)';
  const userDataDir = newUserDataDir();
  const first = await launchApp(userDataDir);
  const window = await first.firstWindow();
  await window.getByRole('link', { name: 'Settings' }).click();
  await window.getByRole('link', { name: 'Appearance' }).click();
  await window.getByTestId('appearance-mode').getByRole('radio', { name: 'Light' }).click();
  const field = window
    .getByTestId('appearance-background')
    .getByRole('textbox', { name: 'Background', exact: true });
  await field.fill(background);
  await field.press('Enter');
  // A built-in theme is never changed: the edit becomes a custom copy, which is selected.
  await expect(window.getByTestId('appearance-theme')).toContainText('Default copy');
  await expect
    .poll(() => window.evaluate(() => localStorage.getItem('cophrase.color-scheme.theme')))
    .toContain(background);
  await first.close();

  // Relaunch on the same data: the first frame already has the custom background, before the
  // embedded server connects and the app mounts.
  const second = await launchApp(userDataDir);
  const reopened = await second.firstWindow();
  await reopened.waitForLoadState('domcontentloaded');
  const pixel = await second.evaluate(async ({ BrowserWindow }) => {
    const [win] = BrowserWindow.getAllWindows();
    const { width, height } = win!.getContentBounds();
    const image = await win!.webContents.capturePage({
      x: Math.round(width * 0.75),
      y: Math.round(height * 0.6),
      width: 1,
      height: 1,
    });
    const [b, g, r] = image.toBitmap();
    return [r!, g!, b!];
  });
  const expected = oklchToHex(background)
    .slice(1)
    .match(/../g)!
    .map((hex) => parseInt(hex, 16));
  for (const [index, channel] of pixel.entries())
    expect(Math.abs(channel - expected[index]!)).toBeLessThanOrEqual(3);
  await second.close();
});

test('first-run setup opens on an empty install, can’t be skipped, and resumes after a relaunch', async () => {
  const userDataDir = newUserDataDir();
  const env = { COPHRASE_E2E_ONBOARDING: '1' };
  const first = await launchApp(userDataDir, env);
  const window = await first.firstWindow();
  await expect(window.getByRole('heading', { name: 'Link your email' })).toBeVisible();
  await expect(window.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
  // No way past the first step without an account.
  await expect(window.getByTestId('onboarding-skip-all')).toHaveCount(0);
  await expect(window.getByTestId('onboarding-continue')).toHaveCount(0);
  await first.close();

  const second = await launchApp(userDataDir, env);
  const reopened = await second.firstWindow();
  await expect(reopened.getByRole('heading', { name: 'Link your email' })).toBeVisible();
  await expect(reopened.getByTestId('onboarding')).toHaveCount(1);
  await second.close();
});

test('the Settings… menu item opens settings from first-run setup', async () => {
  const userDataDir = newUserDataDir();
  const app = await launchApp(userDataDir, { COPHRASE_E2E_ONBOARDING: '1' });
  const window = await app.firstWindow();
  await expect(window.getByRole('heading', { name: 'Link your email' })).toBeVisible();
  await app.evaluate(({ Menu }) => {
    Menu.getApplicationMenu()?.getMenuItemById('settings')?.click();
  });
  await expect(window).toHaveURL(/\/settings\//);
  await app.close();
});
