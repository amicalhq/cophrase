// SPDX-License-Identifier: AGPL-3.0-only

// Every API error is `{ code, message, details? }` with the HTTP status from contracts.
import { HTTP_STATUS, type ApiError, type ErrorCode } from '@cophrase/contracts';
import { InvalidCursorError } from '@cophrase/db';
import type { FastifyError, FastifyInstance } from 'fastify';
import { ZodError } from 'zod';

/**
 * An expected failure with an API error code. Thrown by routes and command handlers; a
 * command handler throwing it rejects the command (the rejection is stored for idempotency).
 */
export class ServerError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ServerError';
    this.code = code;
    this.details = details;
  }

  get status(): number {
    return HTTP_STATUS[this.code];
  }

  toJSON(): ApiError {
    return {
      code: this.code,
      message: this.message,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export function badRequestFromZod(error: ZodError, message = 'Invalid request'): ServerError {
  return new ServerError('bad_request', message, {
    issues: error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
  });
}

function codeForStatus(status: number): ErrorCode {
  if (status === 401) return 'unauthenticated';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limited';
  if (status >= 400 && status < 500) return 'bad_request';
  return 'internal';
}

/** Maps any thrown value to an API error and its status. Unexpected errors never leak details. */
export function toApiError(error: unknown): { status: number; body: ApiError } {
  if (error instanceof ServerError) return { status: error.status, body: error.toJSON() };
  if (error instanceof InvalidCursorError) {
    return { status: 400, body: { code: 'bad_request', message: 'Invalid cursor' } };
  }
  if (error instanceof ZodError) {
    const mapped = badRequestFromZod(error);
    return { status: mapped.status, body: mapped.toJSON() };
  }
  const statusCode = (error as FastifyError | undefined)?.statusCode;
  if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) {
    const code = codeForStatus(statusCode);
    return {
      status: HTTP_STATUS[code],
      body: { code, message: (error as Error).message || code },
    };
  }
  return { status: 500, body: { code: 'internal', message: 'Internal server error' } };
}

export function installErrorHandlers(app: FastifyInstance): void {
  app.setErrorHandler((error, request, reply) => {
    const { status, body } = toApiError(error);
    if (status >= 500) request.log.error({ err: error }, 'request failed');
    return reply.status(status).send(body);
  });
  app.setNotFoundHandler((request, reply) =>
    reply
      .status(404)
      .send({ code: 'not_found', message: `No route ${request.method} ${request.url}` }),
  );
}
