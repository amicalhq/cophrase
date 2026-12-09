// SPDX-License-Identifier: AGPL-3.0-only

// Electron Forge and Vite configuration of the desktop app, as factories. This package's own
// `forge.config.ts` and `vite.*.config.ts` call them; an app that embeds this desktop shell (its
// own Electron Forge project) calls them from its own config files the same way. Every such
// project compiles the same main, preload and utility code (`@cophrase/desktop/main`,
// `/preload`, `/utility`) into the same output layout: `.vite/build/{main,preload,utility}.cjs`
// and `.vite/renderer/main_window/`, which the main process loads by relative path. It starts the
// app with options (`startDesktop`, `startUtility`, `startRenderer`) and may also use the
// `./channels`, `./loopback` and `./ports` exports and `createMainViteConfig({ define,
// external })`.
import { MakerDeb } from '@electron-forge/maker-deb';
import { MakerDMG } from '@electron-forge/maker-dmg';
import { MakerRpm } from '@electron-forge/maker-rpm';
import { MakerSquirrel, type MakerSquirrelConfig } from '@electron-forge/maker-squirrel';
import { MakerZIP } from '@electron-forge/maker-zip';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { VitePlugin } from '@electron-forge/plugin-vite';
import type { ForgeConfig } from '@electron-forge/shared-types';
import { FuseV1Options, FuseVersion } from '@electron/fuses';
import { colorSchemeScript } from '@cophrase/theme';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { defineConfig, type Plugin, type UserConfig } from 'vite';
import { rendererPolicy } from '../src/shared/csp.ts';
import { ensureDmgNatives } from './dmg-natives.ts';
import { oauthClientDefines } from './oauth-defines.ts';
import { utilityPlugins } from './utility-plugins.ts';

/** This package's directory: the app assets live here, whichever project builds the app. */
const desktopDir = resolve(import.meta.dirname, '..');
/** App icons (light tile): `.icns` (macOS), `.ico`, `.png`. */
const iconsDir = join(desktopDir, 'assets', 'icons');
const icon = join(iconsDir, 'cophrase');

/** `COPHRASE_E2E_PACKAGE=1`: a build made for end-to-end tests. */
const e2eBuild = () => process.env.COPHRASE_E2E_PACKAGE === '1';

/**
 * Packages that stay in node_modules instead of the utility bundle: PGlite loads its wasm, data
 * and extension files from its own directory. They are copied into the package and unpacked from
 * the asar archive (`createForgeConfig`). Externals must have no dependencies of their own; the
 * packaging hook checks this. The project that builds the app must depend on them.
 */
const UTILITY_EXTERNALS = ['@electric-sql/pglite', '@electric-sql/pglite-pgvector'];

export interface ForgeConfigOptions {
  /**
   * The directory of the project being built: it holds `index.html`, `src/{main,preload,utility}.ts`,
   * the four `vite.*.config.ts` files, and a node_modules with the utility externals.
   */
  projectDir: string;
}

export function createForgeConfig({ projectDir }: ForgeConfigOptions): ForgeConfig {
  /**
   * `COPHRASE_E2E_PACKAGE=1` builds a package Playwright can drive (it attaches through the
   * Node inspector, which release builds disable with a fuse).
   */
  const e2ePackage = e2eBuild();

  /**
   * Signing is off by default: local builds are unsigned. Release CI sets `COPHRASE_SIGN=1`
   * and provides, as secrets scoped to the release workflow (never committed):
   * - macOS: `APPLE_SIGNING_IDENTITY` (Developer ID Application), and for notarization
   *   `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`.
   * - Windows: `WINDOWS_SIGN_WITH_PARAMS` and `WINDOWS_SIGNTOOL_PATH` (Azure Trusted Signing).
   */
  const sign = process.env.COPHRASE_SIGN === '1';
  const env = (name: string) => process.env[name] ?? '';
  const run = promisify(execFile);

  type WindowsSignOptions = NonNullable<MakerSquirrelConfig['windowsSign']>;
  /** `HASHES.sha256` of @electron/windows-sign, a `const enum` that cannot be imported here. */
  const SHA256 = 'sha256' as NonNullable<WindowsSignOptions['hashes']>[number];

  return {
    packagerConfig: {
      name: 'CoPhrase',
      // On macOS the packager also uses this as CFBundleDisplayName, which launchers show.
      executableName: process.platform === 'darwin' ? 'CoPhrase' : 'cophrase',
      appBundleId: 'app.cophrase.desktop',
      appCategoryType: 'public.app-category.productivity',
      // The packager adds the platform's extension (.icns on macOS, .ico on Windows).
      icon,
      // PGlite reads its wasm, data and extension files from disk; keep them out of the archive.
      asar: { unpack: '**/node_modules/@electric-sql/**' },
      // Dependencies are bundled by Vite; the externals are copied in `packageAfterCopy`.
      prune: false,
      ...(sign
        ? {
            osxSign: { identity: env('APPLE_SIGNING_IDENTITY') },
            osxNotarize: {
              appleId: env('APPLE_ID'),
              appleIdPassword: env('APPLE_APP_SPECIFIC_PASSWORD'),
              teamId: env('APPLE_TEAM_ID'),
            },
          }
        : {}),
    },
    rebuildConfig: {},
    hooks: {
      // A development run shows the app icon from `<app path>/assets/icons` (the app path is
      // the project directory there); an app that embeds this shell gets a copy of these icons.
      generateAssets: async () => {
        if (realpathSync(projectDir) !== realpathSync(desktopDir)) {
          cpSync(iconsDir, join(projectDir, 'assets', 'icons'), { recursive: true });
        }
        return Promise.resolve();
      },
      // The DMG maker's native addons, compiled if the install left them uncompiled.
      preMake: async () => {
        await ensureDmgNatives(desktopDir);
      },
      // The Vite plugin packages only `.vite/`; add the packages the utility bundle requires at
      // runtime, dereferenced out of the pnpm store.
      packageAfterCopy: async (_config, buildPath) => {
        for (const name of UTILITY_EXTERNALS) {
          const source = realpathSync(join(projectDir, 'node_modules', name));
          // Only the package itself is copied, so an external must not have dependencies of
          // its own (peer dependencies on other externals are fine).
          const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')) as {
            dependencies?: Record<string, string>;
          };
          const dependencies = Object.keys(manifest.dependencies ?? {});
          if (dependencies.length > 0) {
            throw new Error(
              `Utility external ${name} has dependencies (${dependencies.join(', ')}); copy them too`,
            );
          }
          cpSync(source, join(buildPath, 'node_modules', name), {
            recursive: true,
            dereference: true,
            filter: (path) => !path.endsWith('.map'),
          });
        }
        return Promise.resolve();
      },
      // Unsigned macOS builds still need a valid (ad-hoc) signature: packaging edits Info.plist
      // and the fuses after Electron was signed, and macOS refuses keychain access (so
      // safeStorage) to an app whose signature does not verify.
      postPackage: async (_config, { platform, outputPaths }) => {
        if (platform !== 'darwin' || sign) return;
        for (const outputPath of outputPaths) {
          for (const entry of readdirSync(outputPath).filter((name) => name.endsWith('.app'))) {
            await run('codesign', ['--force', '--deep', '--sign', '-', join(outputPath, entry)]);
          }
        }
      },
    },
    makers: [
      new MakerZIP({}, ['darwin', 'linux', 'win32']),
      new MakerDMG({ format: 'ULFO' }, ['darwin']),
      new MakerSquirrel({
        name: 'CoPhrase',
        // The installer's NuGet package requires authors; the app's package.json has no author.
        authors: 'CoPhrase',
        setupIcon: `${icon}.ico`,
        ...(sign
          ? {
              windowsSign: {
                signToolPath: env('WINDOWS_SIGNTOOL_PATH'),
                signWithParams: env('WINDOWS_SIGN_WITH_PARAMS'),
                timestampServer: 'http://timestamp.acs.microsoft.com',
                // Trusted Signing is SHA-256 only; the default would also attempt SHA-1.
                hashes: [SHA256],
              },
            }
          : {}),
      }),
      new MakerDeb({ options: { name: 'cophrase', productName: 'CoPhrase', icon: `${icon}.png` } }),
      new MakerRpm({ options: { name: 'cophrase', productName: 'CoPhrase', icon: `${icon}.png` } }),
    ],
    plugins: [
      // Entries and configs are relative to `projectDir`. The entry names give the output
      // names (`main.cjs`, `preload.cjs`, `utility.cjs`) the main process loads.
      new VitePlugin({
        build: [
          { entry: 'src/main.ts', config: 'vite.main.config.ts', target: 'main' },
          { entry: 'src/preload.ts', config: 'vite.preload.config.ts', target: 'preload' },
          // The embedded server's utility process. Forge's targets are `main` and `preload`; a
          // `main` target is a Node (CommonJS) bundle with Node built-ins and electron external.
          { entry: 'src/utility.ts', config: 'vite.utility.config.ts', target: 'main' },
        ],
        renderer: [{ name: 'main_window', config: 'vite.renderer.config.ts' }],
      }),
      // Fuses flip Electron features off at package time, before signing.
      new FusesPlugin({
        version: FuseVersion.V1,
        [FuseV1Options.RunAsNode]: false,
        [FuseV1Options.EnableCookieEncryption]: true,
        [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
        [FuseV1Options.EnableNodeCliInspectArguments]: e2ePackage,
        [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
        [FuseV1Options.OnlyLoadAppFromAsar]: true,
        [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
      }),
    ],
  };
}

export interface MainViteConfigOptions {
  /**
   * Compile-time constants of the project's own main-process code (values are JSON-encoded
   * here), beside the ones every build defines.
   */
  define?: Readonly<Record<string, unknown>>;
  /** Modules the main bundle leaves to the runtime, beside Forge's Node built-ins. */
  external?: readonly string[];
}

/** Main process. Forge's base config (CommonJS, Node built-ins and electron external) applies. */
export function createMainViteConfig(options: MainViteConfigOptions = {}): UserConfig {
  const define = Object.fromEntries(
    Object.entries(options.define ?? {}).map(([name, value]) => [name, JSON.stringify(value)]),
  );
  return defineConfig({
    define: {
      ...define,
      // Test mode can only be entered in builds made for end-to-end tests (src/main/start.ts).
      COPHRASE_E2E_BUILD: JSON.stringify(e2eBuild()),
    },
    ...(options.external?.length
      ? { build: { rollupOptions: { external: [...options.external] } } }
      : {}),
  });
}

/**
 * Sandboxed preload: one CommonJS file, only `electron` external. Forge's Vite plugin builds it
 * that way already; the factory is here so every target has one.
 */
export function createPreloadViteConfig(): UserConfig {
  return {};
}

/** The embedded server's utility process: a Node bundle of @cophrase/server and its modules. */
export function createUtilityViteConfig(): UserConfig {
  return defineConfig({
    define: {
      // Builds made for end-to-end tests answer AI calls with the scripted fake provider (only
      // while serving test diagnostics); release builds drop that branch.
      COPHRASE_E2E_BUILD: JSON.stringify(e2eBuild()),
      // The public avatar lookup service this build's embedded server asks (an origin). A build
      // without it resolves public avatars on the computer itself.
      COPHRASE_AVATAR_UPSTREAM: JSON.stringify(process.env.COPHRASE_AVATAR_UPSTREAM ?? ''),
      COPHRASE_AVATAR_UPSTREAM_IMAGE_BASE: JSON.stringify(
        process.env.COPHRASE_AVATAR_UPSTREAM_IMAGE_BASE ?? '',
      ),
      // The built-in Google and Microsoft sign-in clients named by the build environment
      // (`GOOGLE_DESKTOP_CLIENT_ID`, `GOOGLE_DESKTOP_CLIENT_SECRET`, `MICROSOFT_DEFAULT_CLIENT_ID`).
      // Only this bundle holds them; a variable set when the app starts takes precedence.
      ...oauthClientDefines(process.env, { e2e: e2eBuild() }),
    },
    plugins: utilityPlugins(),
    build: {
      rollupOptions: {
        external: [
          ...UTILITY_EXTERNALS,
          /^@electric-sql\/pglite\//,
          // Optional native driver that `pg` tries to load.
          'pg-native',
        ],
      },
    },
  });
}

/**
 * The no-flash color scheme script and a strict Content Security Policy.
 * The inline script is allowed by its hash; see `src/shared/csp.ts` for the policy.
 */
function desktopHtml(): Plugin {
  const script = colorSchemeScript();
  const scriptHash = `'sha256-${createHash('sha256').update(script).digest('base64')}'`;
  return {
    name: 'cophrase:desktop-html',
    transformIndexHtml(_html, context) {
      const dev = Boolean(context.server);
      const policy = rendererPolicy({ dev, scriptHash });
      return [
        {
          tag: 'meta',
          attrs: { 'http-equiv': 'Content-Security-Policy', content: policy },
          injectTo: 'head-prepend',
        },
        { tag: 'script', children: script, injectTo: 'head' },
      ];
    },
  };
}

/**
 * The renderer: the project's `index.html`, whose script calls `startRenderer` from
 * `@cophrase/desktop/renderer` (the shared web UI over a MessagePort transport).
 */
export function createRendererViteConfig(): UserConfig {
  return defineConfig({
    plugins: [desktopHtml(), react(), tailwindcss()],
    // Served from the root of `cophrase://app/`, so client-side routes resolve assets.
    base: '/',
    resolve: {
      // Resolve workspace packages through their real paths, so their own dependencies resolve.
      preserveSymlinks: false,
    },
  });
}
