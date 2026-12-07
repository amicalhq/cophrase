// SPDX-License-Identifier: AGPL-3.0-only

// Desktop performance on a 100k-message embedded database. Heavy: runs only with PERF=1
// (`PERF=1 pnpm --filter @cophrase/desktop test:e2e perf`). Seeds once through the e2e
// diagnostics, quits, then measures a cold start of the packaged app on that data: launch to the
// first inbox rows (embedded server up, migrations checked, first rows), scroll frame time,
// process memory after scrolling, and a light/dark theme switch, each against `BUDGET` below.
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import {
  launchApp,
  newUserDataDir,
  removeUserDataDirs,
  serverCall,
  type ServerStatus,
} from './app.ts';

test.skip(!process.env.PERF, 'set PERF=1 to run the 100k desktop benchmark');
test.setTimeout(900_000);

const MESSAGES = 100_000;
const CHUNK = 5_000;

// About 1.5–2× the worst value measured on a 2026 Apple silicon laptop, so a real regression
// fails and run-to-run noise doesn't. Scroll allows no dropped frame at p95 on a 60 Hz display.
// Server memory stays under 2 GB, the memory limit for large benchmarks.
const BUDGET = {
  coldStartMs: 5_000,
  scrollP95Ms: 16.8,
  mainMb: 350,
  rendererMb: 550,
  serverMb: 1_000,
  themeSwitchMs: 250,
};

interface TestHooks {
  serverReady(): Promise<unknown>;
}

function p95(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!;
}

/** Resident memory of a process in MB (`ps`, the same on both builds). */
function rssMb(pid: number): number {
  return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' })) / 1024;
}

/**
 * Physical footprint in MB (macOS `footprint`, what Activity Monitor shows as Memory). Unlike RSS
 * it leaves out pages the allocators freed but the OS hasn't reclaimed yet, which after a long
 * scroll are most of the renderer's RSS growth.
 */
function footprintMb(pid: number): number {
  const out = execFileSync('footprint', [String(pid)], { encoding: 'utf8' });
  const [, value, unit] = /phys_footprint: ([\d.]+) (KB|MB|GB)/.exec(out)!;
  return Number(value) * { KB: 1 / 1024, MB: 1, GB: 1024 }[unit as 'KB' | 'MB' | 'GB'];
}

/** Clicks the Dark or Light control and times it until the class flips and two frames painted. */
function switchTheme(page: Page, name: 'Dark' | 'Light'): Promise<number> {
  const control = page
    .getByRole('radio', { name, exact: true })
    .or(page.getByRole('button', { name, exact: true }))
    .first();
  return control.evaluate(async (el, dark) => {
    const html = document.documentElement;
    const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
    const t0 = performance.now();
    (el as HTMLElement).click();
    const deadline = t0 + 5_000;
    while (html.classList.contains('dark') !== dark && performance.now() < deadline) await frame();
    await frame();
    await frame();
    return performance.now() - t0;
  }, name === 'Dark');
}

let app: ElectronApplication | undefined;

test.afterEach(async () => {
  await app?.close();
  app = undefined;
  removeUserDataDirs();
});

test('cold start, scroll, memory and theme switch on a 100k-message inbox', async () => {
  const userDataDir = newUserDataDir();

  // Seed: first run creates the database; the mailbox is written in chunks.
  app = await launchApp(userDataDir);
  let mailboxId: string | undefined;
  for (let from = 0; from < MESSAGES; from += CHUNK) {
    mailboxId = await serverCall<string>(app, 'seedPerfMailbox', {
      ...(mailboxId ? { mailboxId } : {}),
      from,
      count: CHUNK,
    });
  }
  await app.close();
  app = undefined;

  // Cold start on the seeded data, in a shown window (hidden test windows don't paint, so their
  // frame times mean nothing); it shows without taking focus.
  const t0 = Date.now();
  app = await launchApp(userDataDir, { COPHRASE_E2E_HEADED: '1' });
  await app.evaluate(() => {
    const hooks = (globalThis as unknown as { __cophraseTest: TestHooks }).__cophraseTest;
    void hooks.serverReady().then(() => {
      (globalThis as unknown as { perfServerReady: number }).perfServerReady = performance.now();
    });
  });
  const page = await app.firstWindow();
  await expect(page.getByTestId('thread-row').first()).toBeVisible({ timeout: 60_000 });
  const coldStartMs = Date.now() - t0;
  const serverReadyMs = await app.evaluate(
    () => (globalThis as unknown as { perfServerReady?: number }).perfServerReady ?? -1,
  );
  const status = await serverCall<ServerStatus>(app, 'status');
  expect(status.firstRun).toBe(false);

  // Scroll: the web benchmark's pattern, in the app window.
  const scroll = await page.getByTestId('thread-list-scroll').evaluate(async (el) => {
    const frames: number[] = [];
    let maxRows = 0;
    let last = performance.now();
    const step = (px: number) =>
      new Promise<void>((resolve) =>
        requestAnimationFrame((now) => {
          frames.push(now - last);
          last = now;
          el.scrollTop += px;
          maxRows = Math.max(maxRows, el.querySelectorAll('[data-testid="thread-row"]').length);
          resolve();
        }),
      );
    for (let i = 0; i < 300; i++) await step(48);
    for (const fraction of [0.25, 0.5, 0.75, 0.99]) {
      el.scrollTop = el.scrollHeight * fraction;
      for (let i = 0; i < 75; i++) await step(i % 2 ? 60 : -30);
    }
    return {
      frames: frames.slice(5),
      maxRows,
      height: el.scrollHeight,
      visibility: document.visibilityState,
      frameRateHint: Math.round(
        1000 / (frames.slice(5).reduce((a, b) => a + b, 0) / (frames.length - 5)),
      ),
    };
  });
  await expect(page.getByTestId('thread-row-pending')).toHaveCount(0, { timeout: 30_000 });

  // Memory after scrolling: main (browser), the window's renderer and the embedded server.
  const metrics = await app.evaluate(({ app }) =>
    app.getAppMetrics().map((m) => ({ pid: m.pid, type: m.type })),
  );
  const rendererPid = metrics.find((m) => m.type === 'Tab')!.pid;
  const rendererHeapMb = await page.evaluate(
    () =>
      (performance as unknown as { memory: { usedJSHeapSize: number } }).memory.usedJSHeapSize /
      1_048_576,
  );
  const domNodes = await page.evaluate(() => document.getElementsByTagName('*').length);
  const memory = {
    mainMb: rssMb(app.process().pid!),
    rendererMb: rssMb(rendererPid),
    rendererFootprintMb: footprintMb(rendererPid),
    serverMb: rssMb(status.pid),
  };

  // Theme switch, light to dark and back, on the Appearance page.
  await page.evaluate(() => {
    history.pushState({}, '', '/settings/appearance');
    dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(
    page
      .getByRole('radio', { name: 'Dark', exact: true })
      .or(page.getByRole('button', { name: 'Dark', exact: true }))
      .first(),
  ).toBeVisible();
  await switchTheme(page, 'Light');
  const toDark = await switchTheme(page, 'Dark');
  await expect(page.locator('html')).toHaveClass(/dark/);
  const toLight = await switchTheme(page, 'Light');
  await expect(page.locator('html')).not.toHaveClass(/dark/);
  const themeSwitchMs = Math.max(toDark, toLight);

  const scrollP95Ms = p95(scroll.frames);
  const result = {
    coldStartMs,
    serverReadyMs: Math.round(serverReadyMs),
    scrollP95Ms: Number(scrollP95Ms.toFixed(1)),
    scrollMaxMs: Number(Math.max(...scroll.frames).toFixed(1)),
    maxRows: scroll.maxRows,
    visibility: scroll.visibility,
    meanFps: scroll.frameRateHint,
    mainMb: Math.round(memory.mainMb),
    rendererMb: Math.round(memory.rendererMb),
    rendererFootprintMb: Math.round(memory.rendererFootprintMb),
    rendererHeapMb: Math.round(rendererHeapMb),
    domNodes,
    serverMb: Math.round(memory.serverMb),
    toDarkMs: Math.round(toDark),
    toLightMs: Math.round(toLight),
  };
  console.log(`DESKTOP PERF ${JSON.stringify(result)}`);

  expect(scroll.visibility).toBe('visible');
  expect(scroll.maxRows).toBeGreaterThan(0);
  expect(scroll.maxRows).toBeLessThan(150);
  expect(coldStartMs).toBeLessThanOrEqual(BUDGET.coldStartMs);
  expect(scrollP95Ms).toBeLessThanOrEqual(BUDGET.scrollP95Ms);
  expect(memory.mainMb).toBeLessThanOrEqual(BUDGET.mainMb);
  expect(memory.rendererMb).toBeLessThanOrEqual(BUDGET.rendererMb);
  expect(memory.serverMb).toBeLessThanOrEqual(BUDGET.serverMb);
  expect(themeSwitchMs).toBeLessThanOrEqual(BUDGET.themeSwitchMs);
});
