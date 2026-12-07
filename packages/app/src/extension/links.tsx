// SPDX-License-Identifier: AGPL-3.0-only

// Links to extension pages. Extension pages are added to the router at mount and are not in the
// app's typed route tree, so these take the route's path pattern as a string and fill in its
// parameters themselves.
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import {
  useCallback,
  type AnchorHTMLAttributes,
  type ReactElement,
  type ReactNode,
  type Ref,
} from 'react';

/** Where a link or a navigation to an extension page goes. */
export interface ExtensionTarget {
  /**
   * The page's route path, as the extension declared it (`/reports/$reportId`). A query string
   * in it (`/reports?tab=week`) is read as search parameters.
   */
  to: string;
  /** A value for each `$parameter` of `to`. */
  params?: Record<string, string>;
  /** Search parameters, over any in `to`. */
  search?: Record<string, unknown>;
}

/**
 * The pathname and search of a target: parameters filled in (encoded), the query string of `to`
 * moved into the search. Throws when `to` has a parameter that `params` leaves out.
 */
export function resolveExtensionTarget({ to, params, search }: ExtensionTarget): {
  pathname: string;
  search: Record<string, unknown>;
} {
  const [beforeHash = ''] = to.split('#');
  const queryAt = beforeHash.indexOf('?');
  const pattern = queryAt === -1 ? beforeHash : beforeHash.slice(0, queryAt);
  const query = queryAt === -1 ? '' : beforeHash.slice(queryAt + 1);
  const pathname = pattern
    .split('/')
    .map((segment) => {
      if (!segment.startsWith('$')) return segment;
      const name = segment.slice(1);
      const value = params?.[name];
      if (value === undefined)
        throw new Error(`The link to "${pattern}" needs a value for the parameter "${name}".`);
      return encodeURIComponent(value);
    })
    .join('/');
  return {
    pathname,
    search: { ...Object.fromEntries(new URLSearchParams(query)), ...search },
  };
}

/**
 * A link to an extension's page. Extension pages are not in the app's typed route tree. Other
 * anchor props (a class, data attributes, handlers, a ref) pass through, so it also serves as a
 * sidebar item's `render` element.
 */
export function ExtensionLink(
  props: ExtensionTarget &
    Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> & {
      ref?: Ref<HTMLAnchorElement>;
      children?: ReactNode;
    },
): ReactElement {
  const { to, params, search, ...rest } = props;
  const target = resolveExtensionTarget({
    to,
    ...(params ? { params } : {}),
    ...(search ? { search } : {}),
  });
  return (
    <Link
      {...rest}
      to={target.pathname as '/'}
      {...(Object.keys(target.search).length > 0 ? { search: target.search as never } : {})}
    />
  );
}

/**
 * Navigates to an extension's page: `to` is the route path pattern, as `ExtensionLink` takes it,
 * with `params` for its parameters and `search` for its query.
 */
export function useExtensionNavigate(): (
  to: string,
  options?: {
    params?: Record<string, string>;
    search?: Record<string, unknown>;
    replace?: boolean;
  },
) => void {
  const navigate = useNavigate();
  return useCallback(
    (to, options) => {
      const target = resolveExtensionTarget({
        to,
        ...(options?.params ? { params: options.params } : {}),
        ...(options?.search ? { search: options.search } : {}),
      });
      void navigate({
        to: target.pathname as '/',
        ...(Object.keys(target.search).length > 0 ? { search: target.search as never } : {}),
        ...(options?.replace ? { replace: true } : {}),
      });
    },
    [navigate],
  );
}

/**
 * The router parameters of the page showing, by name (`reportId` for `/reports/$reportId`). The
 * app's typed `useParams` knows only the built-in pages.
 */
export function useExtensionParams(): Readonly<Record<string, string | undefined>> {
  const params: Readonly<Record<string, string | undefined>> = useParams({ strict: false });
  return params;
}
