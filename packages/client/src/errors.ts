// SPDX-License-Identifier: AGPL-3.0-only

import { ApiError, type ErrorCode } from '@cophrase/contracts';

/** The server could not be reached (network failure, closed port, timeout). */
export class TransportError extends Error {
  override readonly name = 'TransportError';
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
  }
}

/** Error codes from the API, plus two client-side codes. */
export type ApiClientErrorCode = ErrorCode | 'network' | 'invalid_response';

/** A typed API failure: an error body from the server, a network failure or a malformed response. */
export class ApiClientError extends Error {
  override readonly name = 'ApiClientError';
  readonly status: number;
  readonly code: ApiClientErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(init: {
    status: number;
    code: ApiClientErrorCode;
    message: string;
    details?: Record<string, unknown> | undefined;
    cause?: unknown;
  }) {
    super(init.message, { cause: init.cause });
    this.status = init.status;
    this.code = init.code;
    this.details = init.details;
  }

  /** Build from a non-2xx response. Bodies that are not an `ApiError` become `invalid_response`. */
  static fromResponse(status: number, body: unknown): ApiClientError {
    const parsed = ApiError.safeParse(body);
    if (parsed.success) {
      return new ApiClientError({ status, ...parsed.data });
    }
    return new ApiClientError({
      status,
      code: 'invalid_response',
      message: `Unexpected ${status} response`,
      details: { body },
    });
  }
}

export function isApiClientError(
  error: unknown,
  code?: ApiClientErrorCode,
): error is ApiClientError {
  return error instanceof ApiClientError && (code === undefined || error.code === code);
}
