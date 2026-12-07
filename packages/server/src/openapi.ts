// SPDX-License-Identifier: AGPL-3.0-only

// The API reference: an OpenAPI 3.1 document built from the
// route and command declarations and the contracts' Zod schemas, served at `/docs/openapi.json`
// and rendered by Scalar at `/docs` (its own bundle, no CDN, no telemetry). It describes what a
// token caller can reach: routes and commands declaring a scope, never `person` ones, public
// routes (provider callbacks, push endpoints, an identity provider's own pages) or anything in a
// family tokens are refused. No secrets: the document is static apart from the server's URL.
import type { ApiScope } from '@cophrase/contracts';
import {
  API_SCOPES,
  API_SCOPE_DESCRIPTIONS,
  API_VERSION,
  CapabilitiesResponse,
  ChangesQuery,
  ChangesResponse,
  CommandResponse,
  SessionResponse,
  SnapshotBatchResponse,
  SnapshotQuery,
  SnapshotResponse,
} from '@cophrase/contracts';
import scalar from '@scalar/fastify-api-reference';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { isTokenRefusedCommand, isTokenRefusedRoute } from './api-scopes.ts';
import type { RegisteredRoute } from './server.ts';
import type { CommandDefinition } from './module.ts';

export const API_DOCS_PATH = '/docs';
export const OPENAPI_PATH = '/docs/openapi.json';

type JsonSchema = Record<string, unknown>;

/** A Zod schema as JSON Schema (draft 2020-12, what OpenAPI 3.1 uses); never throws. */
function jsonSchema(schema: z.ZodType, io: 'input' | 'output'): JsonSchema {
  try {
    const { $schema: _ignored, ...rest } = z.toJSONSchema(schema, {
      io,
      unrepresentable: 'any',
      target: 'draft-2020-12',
    }) as JsonSchema;
    return rest;
  } catch {
    return {};
  }
}

/** Contracts for the core routes (module routes are described by their declaration only). */
const CORE_ROUTE_SCHEMAS: Record<string, { query?: z.ZodType; response?: z.ZodType }> = {
  'GET /v1/capabilities': { response: CapabilitiesResponse },
  'GET /v1/session': { response: SessionResponse },
  'GET /v1/changes': { query: ChangesQuery, response: ChangesResponse },
  'GET /v1/snapshot': { query: SnapshotQuery, response: SnapshotResponse },
  'POST /v1/snapshot/batch': { response: SnapshotBatchResponse },
};

const CORE_SUMMARIES: Record<string, string> = {
  'GET /v1/capabilities': 'What this server offers',
  'GET /v1/session': 'The caller, their workspace and readable scopes',
  'GET /v1/changes': 'Changes after a cursor (the sync feed)',
  'GET /v1/snapshot': 'A page of current rows of one entity in one scope',
  'POST /v1/snapshot/batch': 'Up to 20 snapshot pages in one request',
  'GET /v1/events': 'Server-sent events: change signals and notifications',
  'POST /v1/commands': 'Run a command (each command needs its own scope)',
};

function openApiPath(pattern: string): string {
  return pattern.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

function pathParameters(pattern: string): JsonSchema[] {
  return [...pattern.matchAll(/:([A-Za-z0-9_]+)/g)].map((match) => ({
    name: match[1],
    in: 'path',
    required: true,
    schema: { type: 'string' },
  }));
}

function queryParameters(schema: z.ZodType | undefined): JsonSchema[] {
  if (!schema) return [];
  const json = jsonSchema(schema, 'input');
  const properties = (json.properties ?? {}) as Record<string, JsonSchema>;
  const required = new Set((json.required as string[] | undefined) ?? []);
  return Object.entries(properties).map(([name, property]) => ({
    name,
    in: 'query',
    required: required.has(name),
    schema: property,
  }));
}

const ERROR_RESPONSES = {
  '401': { description: 'No valid token (unknown, revoked or expired)' },
  '403': { description: 'The token lacks the scope this needs, or tokens can’t be used here' },
  '429': { description: 'Too many requests for this token' },
};

/** A declaration as the list of scopes a token needs (all of them). */
function scopesOf(declared: z.infer<typeof ApiScope> | readonly z.infer<typeof ApiScope>[]) {
  return typeof declared === 'string' ? [declared] : [...declared];
}

function scopeNote(
  declared: z.infer<typeof ApiScope> | readonly z.infer<typeof ApiScope>[],
): string {
  const scopes = scopesOf(declared).map((scope) => `\`${scope}\``);
  return scopes.length === 1
    ? `Needs a token with the ${scopes[0]} scope.`
    : `Needs a token with all of these scopes: ${scopes.join(', ')}.`;
}

/** True when a token may reach the route at all (it declares a scope, outside refused families). */
function documentedRoute(route: RegisteredRoute): route is RegisteredRoute & {
  apiScope: z.infer<typeof ApiScope> | readonly z.infer<typeof ApiScope>[] | 'command' | 'any';
} {
  if (route.public || route.apiScope === undefined || route.apiScope === 'person') return false;
  if (!route.url.startsWith('/v1/')) return false;
  return !isTokenRefusedRoute(route.url);
}

/** A documented command's declaration (never `person` or missing: filtered before). */
function declaredScope(command: CommandDefinition) {
  return command.apiScope as z.infer<typeof ApiScope> | readonly z.infer<typeof ApiScope>[];
}

function documentedCommand(command: CommandDefinition): boolean {
  if (command.internalOnly) return false;
  if (command.apiScope === undefined || command.apiScope === 'person') return false;
  return !isTokenRefusedCommand(command.type);
}

export interface OpenApiInput {
  publicUrl: string;
  routes: readonly RegisteredRoute[];
  commands: ReadonlyMap<string, CommandDefinition>;
}

/** The OpenAPI document for what token callers can reach on this server. */
export function buildOpenApiDocument(input: OpenApiInput): JsonSchema {
  const paths: Record<string, Record<string, JsonSchema>> = {};
  const routes = [...input.routes]
    .filter(documentedRoute)
    .sort((a, b) => a.url.localeCompare(b.url) || a.method.localeCompare(b.method));
  const commands = [...input.commands.values()]
    .filter(documentedCommand)
    .sort((a, b) => a.type.localeCompare(b.type));

  for (const route of routes) {
    const key = `${route.method} ${route.url}`;
    const method = route.method.toLowerCase();
    const core = CORE_ROUTE_SCHEMAS[key];
    const tag = route.module ?? 'core';
    const operation: JsonSchema = {
      tags: [tag],
      summary: route.summary ?? CORE_SUMMARIES[key] ?? key,
      operationId: `${method}${route.url.replace(/[^A-Za-z0-9]+(.)?/g, (_match, next?: string) => (next ? next.toUpperCase() : ''))}`,
      parameters: [...pathParameters(route.url), ...queryParameters(core?.query)],
      responses: {
        '200': {
          description: 'OK',
          ...(core?.response
            ? { content: { 'application/json': { schema: jsonSchema(core.response, 'output') } } }
            : {}),
        },
        ...ERROR_RESPONSES,
      },
    };
    if (route.apiScope === 'command') {
      operation.description =
        'Commands change data. Each command type needs its own scope, listed with it below; ' +
        'retrying with the same `id` replays the first answer.';
      operation.requestBody = {
        required: true,
        content: {
          'application/json': {
            schema: { oneOf: commands.map((command) => ({ $ref: commandRef(command.type) })) },
          },
        },
      };
      (operation.responses as Record<string, unknown>)['200'] = {
        description: 'Applied or rejected (a rejection is stored and replayed)',
        content: { 'application/json': { schema: jsonSchema(CommandResponse, 'output') } },
      };
      operation['x-command-scopes'] = Object.fromEntries(
        commands.map((command) => [command.type, scopesOf(declaredScope(command))]),
      );
    } else if (route.apiScope === 'any') {
      operation.description = 'Any valid token, whatever its scopes.';
      operation['x-required-scopes'] = [];
    } else {
      operation.description = scopeNote(route.apiScope);
      operation['x-required-scopes'] = scopesOf(route.apiScope);
    }
    (paths[openApiPath(route.url)] ??= {})[method] = operation;
  }

  const schemas: Record<string, JsonSchema> = {};
  for (const command of commands) {
    schemas[commandSchemaName(command.type)] = {
      type: 'object',
      title: command.type,
      description: `${command.summary ? `${command.summary}. ` : ''}${scopeNote(declaredScope(command))}`,
      'x-required-scopes': scopesOf(declaredScope(command)),
      required: ['id', 'type', 'payload'],
      properties: {
        id: {
          type: 'string',
          description: 'A new `cmd_` TypeID per command (UUIDv7); a retry reuses it',
        },
        type: { const: command.type },
        payload: jsonSchema(command.payload, 'input'),
        ...(command.supportsExpectedRevision ? { expectedRevision: { type: 'integer' } } : {}),
      },
    };
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'CoPhrase API',
      version: String(API_VERSION),
      description:
        'The API a token reaches. A token comes from the server’s identity provider and has ' +
        'scopes; every operation says the scope it needs. A token acts as its owner, never ' +
        'above their role, and can’t manage the account or the workspace.\n\n' +
        API_SCOPES.map((scope) => `- \`${scope}\`: ${API_SCOPE_DESCRIPTIONS[scope]}`).join('\n'),
    },
    servers: [{ url: input.publicUrl.replace(/\/+$/, '') }],
    security: [{ bearerToken: [] }],
    components: {
      securitySchemes: {
        bearerToken: {
          type: 'http',
          scheme: 'bearer',
          description: 'A token: `Authorization: Bearer <token>`.',
        },
      },
      schemas,
    },
    paths,
  };
}

function commandSchemaName(type: string): string {
  return `command.${type}`;
}

function commandRef(type: string): string {
  return `#/components/schemas/${commandSchemaName(type)}`;
}

/**
 * Serves the document and the Scalar reference (public: they describe the API, never any data).
 * The document is built on first request, once every route has registered.
 */
export async function registerApiDocs(
  app: FastifyInstance,
  options: { publicUrl: string },
): Promise<void> {
  let document: JsonSchema | undefined;
  const current = () =>
    (document ??= buildOpenApiDocument({
      publicUrl: options.publicUrl,
      routes: app.cophrase.routes,
      commands: app.cophrase.commands,
    }));
  app.get(OPENAPI_PATH, () => current());
  await app.register(scalar, {
    routePrefix: API_DOCS_PATH,
    // The JSON is served above; the reference reads it from there.
    configuration: {
      url: OPENAPI_PATH,
      title: 'CoPhrase API',
      telemetry: false,
      withDefaultFonts: false,
      hideClientButton: true,
      persistAuth: false,
      mcp: { disabled: true },
    },
  });
}
