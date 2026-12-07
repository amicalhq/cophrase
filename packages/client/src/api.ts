// SPDX-License-Identifier: AGPL-3.0-only

import {
  CapabilitiesResponse,
  SessionResponse,
  CommandResponse,
  ChangesResponse,
  SnapshotResponse,
  type ChangesQuery,
  type CommandRequest,
  type HttpMethod,
  type SnapshotQuery,
  type Transport,
  type TransportResponse,
} from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import type { z } from 'zod';
import { ApiClientError, TransportError } from './errors.ts';

/** A command to send. `id` is generated (`cmd_…`) when omitted; reuse it to retry idempotently. */
export type CommandInput = Omit<CommandRequest, 'id'> & { id?: CommandRequest['id'] };

export interface ApiClient {
  readonly transport: Transport;
  commands: {
    /**
     * `POST /v1/commands`. Resolves with the server's verdict, including `rejected`
     * (which is a domain outcome, not a transport failure). Throws `ApiClientError`
     * for error bodies, malformed responses and network failures.
     */
    send(command: CommandInput): Promise<CommandResponse>;
  };
  changes: {
    /** `GET /v1/changes`. Throws `ApiClientError` with code `cursor_expired` on 410. */
    read(query?: Partial<ChangesQuery>): Promise<ChangesResponse>;
  };
  snapshot: {
    /** `GET /v1/snapshot`, one page. */
    read(query: Omit<SnapshotQuery, 'limit'> & { limit?: number }): Promise<SnapshotResponse>;
  };
  capabilities: {
    get(): Promise<CapabilitiesResponse>;
  };
  session: {
    /** `GET /v1/session`: the caller, the active organization and the readable scopes. */
    get(): Promise<SessionResponse>;
  };
  /**
   * A typed request to any endpoint: the body of a 2xx response is parsed with `schema`;
   * other statuses throw `ApiClientError`. Module clients (mail, ...) build on this.
   */
  request<S extends z.ZodType>(
    schema: S,
    method: HttpMethod,
    path: string,
    body?: unknown,
  ): Promise<z.infer<S>>;
}

function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

function parse<S extends z.ZodType>(
  schema: S,
  response: TransportResponse,
  path: string,
): z.infer<S> {
  const parsed = schema.safeParse(response.body);
  if (!parsed.success) {
    throw new ApiClientError({
      status: response.status,
      code: 'invalid_response',
      message: `Malformed response from ${path}`,
      details: { issues: parsed.error.issues },
    });
  }
  return parsed.data;
}

export function createApiClient(transport: Transport): ApiClient {
  async function call(
    method: HttpMethod,
    path: string,
    body?: unknown,
  ): Promise<TransportResponse> {
    try {
      return await transport.request(
        body === undefined ? { method, path } : { method, path, body },
      );
    } catch (error) {
      if (error instanceof ApiClientError) throw error;
      throw new ApiClientError({
        status: 0,
        code: 'network',
        message: error instanceof TransportError ? error.message : `Request to ${path} failed`,
        cause: error,
      });
    }
  }

  async function get<S extends z.ZodType>(schema: S, path: string): Promise<z.infer<S>> {
    const response = await call('GET', path);
    if (response.status < 200 || response.status >= 300)
      throw ApiClientError.fromResponse(response.status, response.body);
    return parse(schema, response, path);
  }

  return {
    transport,
    commands: {
      async send(command) {
        const request: CommandRequest = { ...command, id: command.id ?? newId('cmd') };
        const response = await call('POST', '/v1/commands', request);
        // A rejection may arrive as 2xx or 4xx; either way it carries a CommandResponse body.
        const verdict = CommandResponse.safeParse(response.body);
        if (verdict.success && verdict.data.id === request.id) return verdict.data;
        if (response.status < 200 || response.status >= 300)
          throw ApiClientError.fromResponse(response.status, response.body);
        return parse(CommandResponse, response, '/v1/commands');
      },
    },
    changes: {
      read(params = {}) {
        return get(
          ChangesResponse,
          `/v1/changes${query({ cursor: params.cursor, entity: params.entity, limit: params.limit })}`,
        );
      },
    },
    snapshot: {
      read(params) {
        return get(
          SnapshotResponse,
          `/v1/snapshot${query({
            entity: params.entity,
            scopeType: params.scopeType,
            scopeId: params.scopeId,
            cursor: params.cursor,
            limit: params.limit,
          })}`,
        );
      },
    },
    capabilities: {
      get() {
        return get(CapabilitiesResponse, '/v1/capabilities');
      },
    },
    session: {
      get() {
        return get(SessionResponse, '/v1/session');
      },
    },
    async request(schema, method, path, body) {
      const response = await call(method, path, body);
      if (response.status < 200 || response.status >= 300)
        throw ApiClientError.fromResponse(response.status, response.body);
      return parse(schema, response, path);
    },
  };
}

/** Build a query string from defined values (`?a=1&b=2`, or `''`). */
export function queryString(params: Record<string, string | number | undefined>): string {
  return query(params);
}
