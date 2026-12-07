// SPDX-License-Identifier: AGPL-3.0-only

// A data folder held by an unfinished operation (main/data-hold.ts): the app says so and quits
// without starting the built-in server, leaving the folder as it was.
import { expect, test } from '@playwright/test';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appCommand, newUserDataDir, removeUserDataDirs } from './app.ts';

test.afterEach(removeUserDataDirs);

/** Runs the app to its exit; its exit code and stderr. */
function runToExit(userDataDir: string): Promise<{ code: number | null; stderr: string }> {
  const { command, args, env } = appCommand(userDataDir);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`The app did not quit:\n${stderr}`));
    }, 60_000);
    child.on('error', reject);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stderr });
    });
  });
}

test('a held data folder keeps the built-in server from starting', async () => {
  const userDataDir = newUserDataDir();
  const marker = join(userDataDir, 'data-hold.json');
  const body = JSON.stringify({
    reason: 'A restore is still copying files.',
    since: '2026-12-01T10:00:00.000Z',
  });
  writeFileSync(marker, body);

  const { code, stderr } = await runToExit(userDataDir);
  expect(code).toBe(0);
  expect(stderr).toContain('CoPhrase can’t open its data yet');
  expect(stderr).toContain('A restore is still copying files.');
  expect(stderr).toContain(marker);
  // Nothing was created or changed on the held data.
  expect(existsSync(join(userDataDir, 'pglite'))).toBe(false);
  expect(readFileSync(marker, 'utf8')).toBe(body);
});
