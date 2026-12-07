// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The page's desktop flags for `<html>`: `data-desktop` names the platform, and
 * `data-titlebar="integrated"` says the page draws the title bar (drag regions, space for the
 * macOS traffic lights). `@cophrase/ui` keys its `desktop:` and `titlebar:` variants on them.
 */
export function desktopRootFlags(platform: string): {
  desktop: 'macos' | 'windows' | 'linux';
  titlebar: 'integrated' | 'native';
} {
  if (platform === 'darwin') return { desktop: 'macos', titlebar: 'integrated' };
  return { desktop: platform === 'win32' ? 'windows' : 'linux', titlebar: 'native' };
}

/** Sets the flags on the root element before the app mounts. */
export function applyDesktopRootFlags(root: HTMLElement, platform: string): void {
  const flags = desktopRootFlags(platform);
  root.dataset.desktop = flags.desktop;
  root.dataset.titlebar = flags.titlebar;
}
