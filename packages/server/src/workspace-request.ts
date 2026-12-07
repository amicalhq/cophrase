// SPDX-License-Identifier: AGPL-3.0-only

// The workspace a request names (`X-CoPhrase-Workspace`, see `WORKSPACE_HEADER` in contracts)
// and the errors of resolving it. Identity resolution (`context.ts`) checks the named workspace
// against the caller's memberships; these helpers only read the header and build the errors, so
// every caller answers the same way.
import {
  WORKSPACE_HEADER,
  WORKSPACE_RESOLUTION_ERRORS,
  WorkspaceHeaderValue,
  type WorkspaceResolutionError,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { FastifyRequest } from 'fastify';
import { ServerError } from './errors.ts';

/** The query parameter URL-loaded `GET` routes (`workspaceQuery`) accept in place of the header. */
export const WORKSPACE_QUERY_PARAMETER = 'workspace';

type NamingRequest = Pick<FastifyRequest, 'headers'> &
  Partial<Pick<FastifyRequest, 'query' | 'method' | 'routeOptions'>>;

function parseWorkspace(value: unknown, source: Record<string, string>): Id<'org'> {
  const parsed = WorkspaceHeaderValue.safeParse(
    typeof value === 'string' ? value.trim() : undefined,
  );
  if (!parsed.success) {
    throw new ServerError('bad_request', 'The request must name one workspace id', source);
  }
  return parsed.data;
}

/**
 * The organization id the request names, or undefined when it names none: the header, or on a
 * URL-loaded `GET` route (`workspaceQuery`) `?workspace=<organization id>`, checked the same way.
 * A malformed or repeated value, or a header and parameter naming different workspaces, answers
 * `bad_request` (never guessed).
 */
export function requestedWorkspace(request: NamingRequest): Id<'org'> | undefined {
  const value = request.headers[WORKSPACE_HEADER];
  const header =
    value === undefined
      ? undefined
      : parseWorkspace(Array.isArray(value) ? undefined : value, { header: WORKSPACE_HEADER });
  const method = request.method;
  if (
    request.routeOptions?.config?.workspaceQuery === true &&
    (method === 'GET' || method === 'HEAD')
  ) {
    const named = (request.query as Record<string, unknown> | null | undefined)?.[
      WORKSPACE_QUERY_PARAMETER
    ];
    if (named !== undefined) {
      const fromQuery = parseWorkspace(named, { parameter: WORKSPACE_QUERY_PARAMETER });
      if (header !== undefined && header !== fromQuery) {
        throw new ServerError(
          'bad_request',
          'The header and ?workspace= name different workspaces',
          {
            parameter: WORKSPACE_QUERY_PARAMETER,
          },
        );
      }
      return fromQuery;
    }
  }
  return header;
}

const MESSAGES: Record<WorkspaceResolutionError, string> = {
  workspace_required: 'Name the workspace of this request (the X-CoPhrase-Workspace header)',
  not_a_member: 'You are not a member of this workspace',
};

/**
 * The error for a request whose workspace can't be resolved: `workspace_required` as
 * `bad_request`, `not_a_member` as `forbidden`, each with `details.reason`. Never says whether
 * the workspace exists.
 */
export function workspaceResolutionError(reason: WorkspaceResolutionError): ServerError {
  return new ServerError(WORKSPACE_RESOLUTION_ERRORS[reason], MESSAGES[reason], { reason });
}
