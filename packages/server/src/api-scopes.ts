// SPDX-License-Identifier: AGPL-3.0-only

// The one place token callers are checked.
// Every API route (`config.apiScope`) and every command (`CommandDefinition.apiScope`) declares
// the scope a token caller needs, reads included, or `person` when no token may use it.
// A caller limited to scopes passes only with the declared scope (or every declared scope);
// anything undeclared is refused (deny by default), and the families below are refused whatever
// their declaration says. Other callers (the local identity, sessions) are not checked here:
// their role checks apply as before. Such callers exist only when the identity provider
// resolves them (`authMethod: 'token'`).
import {
  ARCHIVE_SECRET_COMMANDS,
  PERSON_ONLY,
  type ApiScope,
  type RequiredScope,
} from '@cophrase/contracts';
import { ServerError } from './errors.ts';
import type { RequestContext } from './module.ts';

/**
 * A route's declaration: a scope, `person`, `command` (the command decides: `/v1/commands`), or
 * `any` (any valid token, whatever its scopes: who the caller is and what the server offers).
 */
export type RouteScope = RequiredScope | 'command' | 'any';

/**
 * Route families no token reaches, whatever a route declares: workspace administration
 * (`/v1/workspace`). An identity provider or module refuses tokens on its own routes by declaring
 * them `person` (an identity provider can do so for a whole family with an `onRoute` hook in
 * `prepare`).
 */
export const TOKEN_REFUSED_ROUTE_PREFIXES: readonly string[] = ['/v1/workspace'];

/**
 * Command families no token runs, whatever a command declares: workspace administration
 * (`workspace.`, organization settings and the organization AI provider), and reading secrets
 * for an archive. An entry ending in `.` is a prefix; any other is one command type.
 */
export const TOKEN_REFUSED_COMMAND_PREFIXES: readonly string[] = [
  'workspace.',
  'settings.organization.',
  'ai.organization_provider.',
  ARCHIVE_SECRET_COMMANDS.transferMailboxPassword,
  ARCHIVE_SECRET_COMMANDS.transferProviderKey,
];

/** `/v1/workspace` matches itself and anything under `/v1/workspace`. */
function inRouteFamily(value: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => value === prefix || value.startsWith(`${prefix}/`));
}

/** `workspace.` matches `workspace.x`; an entry without the dot matches only itself. */
function inCommandFamily(value: string, entries: readonly string[]): boolean {
  return entries.some((entry) => (entry.endsWith('.') ? value.startsWith(entry) : value === entry));
}

/** True when the route pattern is in a family tokens never reach. */
export function isTokenRefusedRoute(pattern: string): boolean {
  return inRouteFamily(pattern, TOKEN_REFUSED_ROUTE_PREFIXES);
}

/** True when the command type is in a family tokens never run. */
export function isTokenRefusedCommand(type: string): boolean {
  return inCommandFamily(type, TOKEN_REFUSED_COMMAND_PREFIXES);
}

/** The token's scopes, or undefined for a caller that isn't a token. */
export function tokenScopes(ctx: Pick<RequestContext, 'token'>): readonly ApiScope[] | undefined {
  return ctx.token?.scopes;
}

/**
 * Refuses (`forbidden`, reason `token_scope`) a token without every one of `scopes`; other
 * callers pass. For what depends on a payload (a reply reads the message it answers).
 */
export function assertTokenScopes(
  ctx: Pick<RequestContext, 'authMethod' | 'token'>,
  scopes: readonly ApiScope[],
  what: string,
): void {
  if (scopes.every((scope) => tokenAllows(ctx, scope))) return;
  throw new ServerError('forbidden', `${what} needs a token with the ${scopes.join(', ')} scope`, {
    reason: 'token_scope',
    required: scopes,
  });
}

/** True unless `ctx` is a token without `scope` (other callers are not scope-limited). */
export function tokenAllows(
  ctx: Pick<RequestContext, 'authMethod' | 'token'>,
  scope: ApiScope,
): boolean {
  if (ctx.authMethod !== 'token') return true;
  return ctx.token?.scopes.includes(scope) ?? false;
}

function refuse(message: string, details: Record<string, unknown>): never {
  throw new ServerError('forbidden', message, { reason: 'token_scope', ...details });
}

function check(
  ctx: Pick<RequestContext, 'authMethod' | 'token'>,
  declared: RequiredScope | undefined,
  refusedFamily: boolean,
  what: Record<string, unknown>,
): void {
  if (ctx.authMethod !== 'token') return;
  if (refusedFamily || declared === PERSON_ONLY) {
    refuse('Tokens can’t be used here', what);
  }
  if (declared === undefined) refuse('Not available to tokens', what);
  const required: readonly ApiScope[] = typeof declared === 'string' ? [declared] : declared;
  if (!required.every((scope) => tokenAllows(ctx, scope))) {
    refuse(
      `This needs a token with the ${required.join(', ')} scope${required.length > 1 ? 's' : ''}`,
      {
        ...what,
        required,
      },
    );
  }
}

/** Refuses a token caller on a route it may not use (`forbidden`, reason `token_scope`). */
export function assertTokenRoute(
  ctx: Pick<RequestContext, 'authMethod' | 'token'>,
  pattern: string,
  declared: RouteScope | undefined,
): void {
  if ((declared === 'command' || declared === 'any') && !isTokenRefusedRoute(pattern)) return;
  const scope = declared === 'command' || declared === 'any' ? undefined : declared;
  check(ctx, scope, isTokenRefusedRoute(pattern), {
    route: pattern,
  });
}

/** Refuses a token caller a command it may not run (`forbidden`, reason `token_scope`). */
export function assertTokenCommand(
  ctx: Pick<RequestContext, 'authMethod' | 'token'>,
  type: string,
  declared: RequiredScope | undefined,
): void {
  check(ctx, declared, isTokenRefusedCommand(type), { type });
}

/** True for a person (the local identity or a session), false for a caller limited to scopes. */
export function isPersonCaller(ctx: Pick<RequestContext, 'authMethod'>): boolean {
  return ctx.authMethod !== 'token';
}

/**
 * Refuses (`forbidden`) unless a person is calling: the local identity or a session, never a
 * caller limited to scopes. For handlers that must hold whatever a declaration says.
 */
export function requirePersonCaller(ctx: Pick<RequestContext, 'authMethod'>): void {
  if (!isPersonCaller(ctx)) {
    throw new ServerError('forbidden', 'Tokens can’t be used here', {
      reason: 'token_scope',
    });
  }
}
