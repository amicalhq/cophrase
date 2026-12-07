// SPDX-License-Identifier: AGPL-3.0-only

// Launching the desktop app under Playwright. By default the packaged app from
// `COPHRASE_E2E_PACKAGE=1 electron-forge package` (which keeps the inspector fuse on);
// `COPHRASE_E2E_TARGET=bundle` runs the `.vite` bundle on the development Electron instead.
import {
  _electron as electron,
  expect,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const appDir = join(import.meta.dirname, '..');
export const resultsDir = join(appDir, 'test-results');

const packaged: Record<string, string> = {
  darwin: 'CoPhrase.app/Contents/MacOS/CoPhrase',
  linux: 'cophrase',
  win32: 'cophrase.exe',
};

export function packagedExecutable(): string {
  const dir = join(appDir, 'out', `CoPhrase-${process.platform}-${process.arch}`);
  return join(dir, packaged[process.platform] ?? 'cophrase');
}

const useBundle = process.env.COPHRASE_E2E_TARGET === 'bundle';

const userDataDirs: string[] = [];

/** A fresh userData directory under $TMPDIR; `removeUserDataDirs` deletes it in teardown. */
export function newUserDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cophrase-e2e-'));
  userDataDirs.push(dir);
  return dir;
}

/** Deletes every userData directory created so far (call after the apps closed). */
export function removeUserDataDirs(): void {
  for (const dir of userDataDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/**
 * The command that starts the app under test outside Playwright (the same executable, or the
 * development Electron with the bundle) on a test userData directory, with `args` after it.
 */
export function appCommand(
  userDataDir: string,
  args: string[] = [],
): { command: string; args: string[]; env: Record<string, string> } {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined) env[name] = value;
  }
  Object.assign(env, { COPHRASE_E2E: '1', COPHRASE_USER_DATA_DIR: userDataDir });
  return useBundle
    ? {
        command: createRequire(import.meta.url)('electron') as string,
        args: [appDir, ...args],
        env,
      }
    : { command: packagedExecutable(), args, env };
}

/** How an MCP client starts `CoPhrase --mcp` for the app under test (see `appCommand`). */
export function mcpLauncher(
  userDataDir: string,
  args: string[],
): { command: string; args: string[]; env: Record<string, string> } {
  return appCommand(userDataDir, ['--mcp', ...args]);
}

export async function launchApp(
  userDataDir: string,
  env: Record<string, string> = {},
): Promise<ElectronApplication> {
  const executablePath = useBundle ? undefined : packagedExecutable();
  return electron.launch({
    ...(executablePath ? { executablePath, args: [] } : { args: [appDir] }),
    env: { ...process.env, COPHRASE_E2E: '1', COPHRASE_USER_DATA_DIR: userDataDir, ...env },
  });
}

export interface ServerStatus {
  firstRun: boolean;
  dataDir: string;
  pid: number;
  migrations: Record<string, number>;
}

interface TestHooks {
  server(method: string, params?: unknown): Promise<unknown>;
  serverReady(): Promise<unknown>;
  openWindow(): number;
}

/** Calls a test diagnostic on the embedded server (through the main process). */
export function serverCall<T>(
  app: ElectronApplication,
  method: string,
  params?: unknown,
): Promise<T> {
  return app.evaluate(
    async (_electron, [name, args]) => {
      const hooks = (globalThis as unknown as { __cophraseTest: TestHooks }).__cophraseTest;
      await hooks.serverReady();
      return hooks.server(name, args);
    },
    [method, params] as const,
  ) as Promise<T>;
}

export async function openSecondWindow(app: ElectronApplication) {
  const opened = app.waitForEvent('window');
  await app.evaluate(() =>
    (globalThis as unknown as { __cophraseTest: TestHooks }).__cophraseTest.openWindow(),
  );
  return opened;
}

export interface Listener {
  pid: number;
  port: number;
  name: string;
}

/** `lsof -F pn` output: `p<pid>` lines, then `n<address>:<port>` lines for that process. */
function parseLsof(output: string): Listener[] {
  const listeners: Listener[] = [];
  let pid = 0;
  for (const line of output.split('\n')) {
    const field = line[0];
    const value = line.slice(1);
    pid = field === 'p' ? Number(value) : pid;
    const port = field === 'n' ? Number(value.split(':').at(-1)) : NaN;
    listeners.push(...(Number.isFinite(port) ? [{ pid, port, name: value }] : []));
  }
  return listeners;
}

/** `netstat -ano -p TCP` rows: `TCP  0.0.0.0:135  0.0.0.0:0  LISTENING  1234`. */
function parseNetstat(output: string, pids: readonly number[]): Listener[] {
  return output
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(
      (cols) => cols[0] === 'TCP' && cols[3] === 'LISTENING' && pids.includes(Number(cols[4])),
    )
    .map((cols) => ({
      pid: Number(cols[4]),
      port: Number(cols[1]!.split(':').at(-1)),
      name: cols[1]!,
    }));
}

const socketListers: Record<string, (pids: readonly number[]) => Listener[]> = {
  win32: (pids) =>
    parseNetstat(spawnSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8' }).stdout, pids),
  // macOS and Linux (CI images need `lsof` installed; ubuntu-latest has it). lsof exits 1
  // when nothing matches, so only stdout is read.
  default: (pids) =>
    parseLsof(
      spawnSync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-a', '-p', pids.join(','), '-F', 'pn'], {
        encoding: 'utf8',
      }).stdout,
    ),
};

/** TCP sockets in LISTEN state owned by `pids`. */
export function listeningSockets(pids: readonly number[]): Listener[] {
  return (socketListers[process.platform] ?? socketListers.default!)(pids);
}

/** Every process of the app (main, renderers, GPU, network service, the embedded server). */
export function appProcessIds(app: ElectronApplication): Promise<number[]> {
  return app.evaluate(({ app }) => app.getAppMetrics().map((metric) => metric.pid));
}

/**
 * Ports Playwright itself makes the main process open to drive it: the Node inspector and
 * the DevTools endpoint (`DevToolsActivePort` in userData). A normal launch has neither.
 */
export async function harnessPorts(
  app: ElectronApplication,
  userDataDir: string,
): Promise<number[]> {
  const inspectorUrl = await app.evaluate(() => process.debugPort);
  const devtools = readFileSync(join(userDataDir, 'DevToolsActivePort'), 'utf8').split('\n')[0];
  return [inspectorUrl, Number(devtools)];
}

/**
 * Opens the notes example by its path (the app starts on the mail inbox, and the sidebar does
 * not list the example).
 */
export async function showNotes(page: Page): Promise<Page> {
  await page.goto('cophrase://app/notes');
  await expect(page.getByLabel('Note text')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Home' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Notes' })).toHaveCount(0);
  return page;
}
