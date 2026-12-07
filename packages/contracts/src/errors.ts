// SPDX-License-Identifier: Apache-2.0

import { z } from 'zod';

/** Closed list of error codes returned by every API. */
export const ERROR_CODES = [
  'bad_request',
  'unauthenticated',
  'forbidden',
  'not_found',
  'conflict',
  'revision_mismatch',
  'idempotency_mismatch',
  'cursor_expired',
  'capability_unavailable',
  'rate_limited',
  'provider_error',
  'internal',
] as const;

export const ErrorCode = z.enum(ERROR_CODES);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const ApiError = z.object({
  code: ErrorCode,
  message: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type ApiError = z.infer<typeof ApiError>;

export const HTTP_STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  revision_mismatch: 409,
  idempotency_mismatch: 409,
  cursor_expired: 410,
  capability_unavailable: 422,
  rate_limited: 429,
  provider_error: 502,
  internal: 500,
};
