// SPDX-License-Identifier: AGPL-3.0-only

// Shape checks for extensions: one extension on its own (`defineExtension`) and a whole list at
// mount (`validateExtensions`). A broken extension fails at mount with a message naming it,
// instead of a page that renders wrongly later.
import type { AppExtension, ExtensionTexts, SettingsEntry } from './types.ts';

const KEBAB = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
/** A path segment, or a router parameter (`$name`). */
const SEGMENT = /^(?:[A-Za-z0-9_.~-]+|\$[A-Za-z_][A-Za-z0-9_]*)$/;
const TEXT_TABLES = [
  'errors',
  'capabilityReasons',
  'aiPauseReasons',
  'notifications',
] as const satisfies readonly (keyof ExtensionTexts)[];

/** A problem with an extension's shape, found when it is defined or mounted. */
export class ExtensionError extends Error {
  override readonly name = 'ExtensionError';
}

function fail(id: string, problem: string): never {
  throw new ExtensionError(`Extension "${id}": ${problem}`);
}

/** Under `/settings`: settings pages come with their entry (`settings`), not as routes. */
function underSettings(path: string): boolean {
  const lower = path.toLowerCase();
  return lower === '/settings' || lower.startsWith('/settings/');
}

/**
 * Whether two route paths match the same URLs as far as the router can tell them apart: the
 * same number of segments, and each pair of segments equal (ignoring case) or one of them a
 * parameter (`$name`). `/mail/starred` has the shape of `/mail/$view`, and `/reports/$id` that
 * of `/reports/$reportId`.
 */
export function sameShape(a: string, b: string): boolean {
  const left = a.toLowerCase().split('/').filter(Boolean);
  const right = b.toLowerCase().split('/').filter(Boolean);
  return (
    left.length === right.length &&
    left.every(
      (segment, index) =>
        segment === right[index] || segment.startsWith('$') || right[index]!.startsWith('$'),
    )
  );
}

/** The path segment of a settings entry's page in each workspace. */
function workspacePage(entry: SettingsEntry): string {
  return entry.perWorkspace?.page ?? entry.id;
}

/**
 * Checks an extension's shape (ids, paths, duplicate settings ids and per-workspace pages) and
 * returns it. A route starts with a fixed segment, is not under `/settings`, and has a shape no
 * other route of the extension has.
 */
export function defineExtension(extension: AppExtension): AppExtension {
  const { id } = extension;
  if (typeof id !== 'string' || !KEBAB.test(id))
    fail(String(id), 'the id must be lowercase kebab-case, such as "sample-reports"');

  const paths: string[] = [];
  for (const route of extension.routes ?? []) {
    const { path } = route;
    const segments = path.split('/').slice(1);
    if (!path.startsWith('/') || path === '/' || !segments.every((s) => SEGMENT.test(s)))
      fail(id, `route "${path}" must be a full path such as "/reports/$reportId"`);
    if (segments[0]!.startsWith('$'))
      fail(id, `route "${path}" must start with a fixed segment, not a parameter`);
    if (underSettings(path))
      fail(id, `route "${path}" is under /settings; add a settings entry instead`);
    if (route.placement !== 'frame' && route.placement !== 'page')
      fail(id, `route "${path}" needs a placement of "frame" or "page"`);
    const twin = paths.find((other) => sameShape(other, path));
    if (twin !== undefined) fail(id, `route "${path}" has the shape of its route "${twin}"`);
    paths.push(path);
  }

  const settings = new Set<string>();
  const pages = new Set<string>();
  for (const entry of extension.settings ?? []) {
    if (!KEBAB.test(entry.id))
      fail(id, `settings entry "${entry.id}" must have a lowercase kebab-case id`);
    if (settings.has(entry.id)) fail(id, `settings entry "${entry.id}" is listed twice`);
    settings.add(entry.id);
    const page = entry.perWorkspace?.page;
    if (page !== undefined && !KEBAB.test(page))
      fail(id, `settings entry "${entry.id}" has a per-workspace page that is not kebab-case`);
    if (entry.perWorkspace) {
      if (pages.has(workspacePage(entry)))
        fail(id, `per-workspace page "${workspacePage(entry)}" is listed twice`);
      pages.add(workspacePage(entry));
    }
  }
  return extension;
}

/**
 * Checks a whole list: each extension's shape, and that no two extensions share an id, a route
 * shape (`sameShape`), a settings id, a per-workspace page or a text key. Throws an `ExtensionError` naming the first problem.
 */
export function validateExtensions(extensions: readonly AppExtension[]): void {
  const ids = new Map<string, true>();
  const paths: { path: string; owner: string }[] = [];
  const settings = new Map<string, string>();
  const pages = new Map<string, string>();
  const texts = new Map<string, string>();
  for (const extension of extensions) {
    defineExtension(extension);
    const { id } = extension;
    if (ids.has(id)) fail(id, 'the id is used by another extension');
    ids.set(id, true);
    for (const { path } of extension.routes ?? []) {
      const twin = paths.find((other) => sameShape(other.path, path));
      if (twin)
        fail(id, `route "${path}" has the shape of route "${twin.path}" of "${twin.owner}"`);
      paths.push({ path, owner: id });
    }
    for (const entry of extension.settings ?? []) {
      const owner = settings.get(entry.id);
      if (owner) fail(id, `settings entry "${entry.id}" is also an entry of "${owner}"`);
      settings.set(entry.id, id);
      if (!entry.perWorkspace) continue;
      const page = workspacePage(entry);
      const pageOwner = pages.get(page);
      if (pageOwner) fail(id, `per-workspace page "${page}" is also a page of "${pageOwner}"`);
      pages.set(page, id);
    }
    for (const table of TEXT_TABLES) {
      for (const key of Object.keys(extension.texts?.[table] ?? {})) {
        const owner = texts.get(`${table}.${key}`);
        if (owner) fail(id, `text "${table}.${key}" is also a text of "${owner}"`);
        texts.set(`${table}.${key}`, id);
      }
    }
  }
}
