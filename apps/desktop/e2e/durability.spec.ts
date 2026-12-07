// SPDX-License-Identifier: AGPL-3.0-only

// Durability of the embedded database in the packaged app: a kill -9
// of the utility process loses nothing committed, and a data directory with a truncated
// pg_control and relation file is detected at startup, rebuilt, and restored from the latest
// local-data backup.
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { existsSync, readdirSync, truncateSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  launchApp,
  newUserDataDir,
  removeUserDataDirs,
  serverCall,
  showNotes,
  type ServerStatus,
} from './app.ts';

test.afterEach(removeUserDataDirs);

interface RuntimeStatus {
  created: boolean;
  recovery: { corruptDataDir: string; backup: { path: string } | null } | null;
  backupsDir: string;
}

async function addNote(page: Page, text: string) {
  await page.getByLabel('Note text').fill(text);
  await page.getByRole('button', { name: 'Add note' }).click();
}

const noteRow = (page: Page, text: string) =>
  page.getByTestId('note-row').filter({ hasText: text });

interface RecoveryHooks {
  recoveryNotices(): { corruptDataDir: string; backupRestored: boolean }[];
  removeCorruptCopy(path: string): Promise<boolean>;
}

const recoveryNotices = (app: ElectronApplication) =>
  app.evaluate(() =>
    (globalThis as unknown as { __cophraseTest: RecoveryHooks }).__cophraseTest.recoveryNotices(),
  );

const removeCorruptCopy = (app: ElectronApplication, path: string) =>
  app.evaluate(
    (_electron, target) =>
      (globalThis as unknown as { __cophraseTest: RecoveryHooks }).__cophraseTest.removeCorruptCopy(
        target,
      ),
    path,
  );

/** The main process shows a modal error box when the server dies; tests replace it. */
async function silenceErrorBoxes(app: ElectronApplication) {
  await app.evaluate(({ dialog }) => {
    dialog.showErrorBox = () => {};
  });
}

test('kill -9 of the embedded server loses nothing that was committed', async () => {
  const userDataDir = newUserDataDir();
  const first = await launchApp(userDataDir);
  const window = await showNotes(await first.firstWindow());
  for (const text of ['Committed one', 'Committed two', 'Committed three']) {
    await addNote(window, text);
    await expect(noteRow(window, text)).toBeVisible();
  }
  const status = await serverCall<ServerStatus>(first, 'status');
  await silenceErrorBoxes(first);
  const closed = first.waitForEvent('close');
  process.kill(status.pid, 'SIGKILL');
  // The main process quits when its server dies.
  await closed;

  const second = await launchApp(userDataDir);
  const reopened = await showNotes(await second.firstWindow());
  for (const text of ['Committed one', 'Committed two', 'Committed three']) {
    await expect(noteRow(reopened, text)).toBeVisible();
  }
  const runtime = await serverCall<RuntimeStatus>(second, 'runtime');
  // Crash recovery is Postgres's WAL replay, not a rebuild.
  expect(runtime.recovery).toBeNull();
  await second.close();
});

test('a damaged data directory is rebuilt at startup and the latest backup restored', async () => {
  const userDataDir = newUserDataDir();
  const first = await launchApp(userDataDir);
  const window = await showNotes(await first.firstWindow());
  await addNote(window, 'Kept by the local backup');
  await expect(noteRow(window, 'Kept by the local backup')).toBeVisible();
  const heap = await serverCall<string>(first, 'relationPath', { table: 'notes_demo.notes' });
  // Quitting writes the final local-data backup.
  await first.close();
  expect(readdirSync(join(userDataDir, 'backups'))).toHaveLength(1);

  const dataDir = join(userDataDir, 'pglite');
  truncateSync(join(dataDir, 'global', 'pg_control'), 100);
  truncateSync(join(dataDir, heap), 0);

  const second = await launchApp(userDataDir);
  const reopened = await showNotes(await second.firstWindow());
  await expect(noteRow(reopened, 'Kept by the local backup')).toBeVisible();
  const runtime = await serverCall<RuntimeStatus>(second, 'runtime');
  expect(runtime.recovery).not.toBeNull();
  expect(runtime.recovery!.backup).not.toBeNull();
  // The damaged directory is kept aside, never deleted.
  expect(readdirSync(userDataDir)).toContain(basename(runtime.recovery!.corruptDataDir));
  const status = await serverCall<ServerStatus>(second, 'status');
  expect(status.firstRun).toBe(false);
  // The user is told, with the kept copy's path and the option to remove it.
  const corruptDataDir = runtime.recovery!.corruptDataDir;
  await expect
    .poll(() => recoveryNotices(second))
    .toEqual([
      { recoveredAt: expect.any(String) as unknown, corruptDataDir, backupRestored: true },
    ]);
  expect(await removeCorruptCopy(second, dataDir)).toBe(false);
  expect(await removeCorruptCopy(second, corruptDataDir)).toBe(true);
  expect(existsSync(corruptDataDir)).toBe(false);
  await second.close();

  // The next start is a normal one: no notice, no recovery.
  const third = await launchApp(userDataDir);
  await expect(
    noteRow(await showNotes(await third.firstWindow()), 'Kept by the local backup'),
  ).toBeVisible();
  expect((await serverCall<RuntimeStatus>(third, 'runtime')).recovery).toBeNull();
  expect(await recoveryNotices(third)).toEqual([]);
  await third.close();
});
