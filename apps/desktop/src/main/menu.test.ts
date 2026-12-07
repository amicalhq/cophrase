// SPDX-License-Identifier: AGPL-3.0-only

// The app menu has Settings… (⌘,) on every platform, so a fresh install reaches settings
// before setup.
import type { MenuItemConstructorOptions } from 'electron';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { name: 'CoPhrase' }, Menu: {} }));

const { applicationMenuTemplate } = await import('./menu.ts');

function find(
  items: MenuItemConstructorOptions[],
  label: string,
): MenuItemConstructorOptions | undefined {
  for (const item of items) {
    if (item.label === label) return item;
    const inner: MenuItemConstructorOptions | undefined = Array.isArray(item.submenu)
      ? find(item.submenu, label)
      : undefined;
    if (inner) return inner;
  }
  return undefined;
}

describe('application menu', () => {
  it('opens settings with Cmd+, in the app menu on macOS, and in File elsewhere', () => {
    const openSettings = vi.fn();
    const options = { developer: false, newWindow: () => {}, openSettings };
    const mac = applicationMenuTemplate(options, 'darwin', 'CoPhrase');
    const appMenu = mac[0]!;
    expect(appMenu.label).toBe('CoPhrase');
    const item = find(appMenu.submenu as MenuItemConstructorOptions[], 'Settings…');
    expect(item?.accelerator).toBe('CmdOrCtrl+,');
    (item!.click as () => void)();
    expect(openSettings).toHaveBeenCalledTimes(1);

    const windows = applicationMenuTemplate(options, 'win32', 'CoPhrase');
    const file = windows.find((entry) => entry.label === 'File')!;
    expect(find(file.submenu as MenuItemConstructorOptions[], 'Settings…')?.accelerator).toBe(
      'CmdOrCtrl+,',
    );
  });
});
