// SPDX-License-Identifier: AGPL-3.0-only

// Routes for the pages of the installed extensions, added to the router beside the built-in
// tree. They are untyped for the router (`AnyRoute`): public code never links to them, and
// extension code uses `ExtensionLink`.
import { createRoute, type AnyRoute, type RouteComponent } from '@tanstack/react-router';
import { ExtensionError, sameShape } from './define.ts';
import type { AppExtension } from './types.ts';

/** The routes the extension routes hang under. */
export interface ExtensionRouteParents {
  /** The root: `page` routes, outside the frame and its gates. */
  root: AnyRoute;
  /** The frame: `frame` routes, behind the gates and inside the shell layout. */
  frame: AnyRoute;
  /** The settings layout: one `/settings/<id>` route per settings entry. */
  settings: AnyRoute;
}

export interface ExtensionRoutes {
  page: AnyRoute[];
  frame: AnyRoute[];
  settings: AnyRoute[];
}

/** Builds the routes of every extension under the given parents, in list order. */
export function extensionRoutes(
  extensions: readonly AppExtension[],
  parents: ExtensionRouteParents,
): ExtensionRoutes {
  const routes: ExtensionRoutes = { page: [], frame: [], settings: [] };
  for (const extension of extensions) {
    for (const route of extension.routes ?? []) {
      const parent = route.placement === 'frame' ? parents.frame : parents.root;
      const created = createRoute({
        getParentRoute: () => parent,
        path: route.path,
        // A class component renders as well; the router types only function components.
        component: route.component as RouteComponent,
        ...(route.validateSearch ? { validateSearch: route.validateSearch } : {}),
      }) as unknown as AnyRoute;
      routes[route.placement].push(created);
    }
    for (const entry of extension.settings ?? []) {
      routes.settings.push(
        createRoute({
          getParentRoute: () => parents.settings,
          path: `/${entry.id}`,
          component: entry.component as RouteComponent,
        }),
      );
    }
  }
  return routes;
}

/** Joins path pieces the way the router does: one slash between pieces, none at the end. */
function joinPath(base: string, path: string | undefined): string {
  if (!path) return base;
  const joined = `${base}/${path}`.replace(/\/+/g, '/');
  return joined.length > 1 ? joined.replace(/\/$/, '') : joined;
}

/** The full paths of a route tree that has not been given to a router yet. */
export function treePaths(route: AnyRoute, base = ''): string[] {
  const options = route.options as { path?: string } | undefined;
  const own = route.isRoot ? '' : joinPath(base, options?.path);
  const children = (route.children ?? []) as AnyRoute[];
  return [own || '/', ...children.flatMap((child) => treePaths(child, own))];
}

/**
 * Throws when an extension page has the shape of a built-in page (`builtIn`, full paths;
 * `sameShape`), so an extension can neither replace one nor be hidden behind one.
 */
export function checkExtensionPaths(
  extensions: readonly AppExtension[],
  builtIn: readonly string[],
): void {
  for (const extension of extensions) {
    const paths = [
      ...(extension.routes ?? []).map((route) => route.path),
      ...(extension.settings ?? []).map((entry) => `/settings/${entry.id}`),
    ];
    for (const path of paths) {
      const taken = builtIn.find((other) => sameShape(other, path));
      if (taken !== undefined)
        throw new ExtensionError(
          `Extension "${extension.id}": "${path}" has the shape of the app's page "${taken}"`,
        );
    }
  }
}

/**
 * Throws when an extension's per-workspace page has the name of a built-in one (`builtIn`), so
 * an extension can neither replace one nor be hidden behind one.
 */
export function checkExtensionWorkspacePages(
  extensions: readonly AppExtension[],
  builtIn: readonly string[],
): void {
  for (const extension of extensions) {
    for (const entry of extension.settings ?? []) {
      if (!entry.perWorkspace) continue;
      const page = entry.perWorkspace.page ?? entry.id;
      if (builtIn.includes(page))
        throw new ExtensionError(
          `Extension "${extension.id}": per-workspace page "${page}" is a per-workspace page of the app`,
        );
    }
  }
}
