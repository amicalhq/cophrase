// SPDX-License-Identifier: AGPL-3.0-only

// Tells the user that the local database was found damaged and rebuilt at this start, and
// offers to remove the damaged copy that was kept aside (it is never removed automatically).
import { dialog } from 'electron';
import { rm } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import type { RecoveryNotice } from '../shared/control.ts';

/**
 * Removes a damaged copy, but only a `data-corrupt-*` directory directly inside `userData`
 * (the path comes from the utility process; it is checked, not trusted).
 */
export async function removeCorruptCopy(userData: string, path: string): Promise<boolean> {
  const target = resolve(path);
  if (dirname(target) !== resolve(userData) || !basename(target).startsWith('data-corrupt-')) {
    return false;
  }
  await rm(target, { recursive: true, force: true });
  return true;
}

export async function showRecoveryNotice(notice: RecoveryNotice, userData: string) {
  const { response } = await dialog.showMessageBox({
    type: 'warning',
    title: 'CoPhrase',
    message: 'CoPhrase repaired its local database',
    detail: [
      'The local database was damaged (for example by a power loss) and was rebuilt.',
      notice.backupRestored
        ? 'Your settings were restored from the latest local backup; mail downloads again from your accounts.'
        : 'No local backup was available; mail downloads again from your accounts.',
      `The damaged copy was kept at:\n${notice.corruptDataDir}`,
    ].join('\n\n'),
    buttons: ['Keep old copy', 'Remove old copy'],
    defaultId: 0,
    cancelId: 0,
  });
  if (response === 1) await removeCorruptCopy(userData, notice.corruptDataDir);
}
