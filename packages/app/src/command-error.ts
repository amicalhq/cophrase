// SPDX-License-Identifier: AGPL-3.0-only

// A command the server refused, as an error, and the code and reason of any refusal (a refused
// command or a failed request).
import { ApiClientError } from '@cophrase/client';
import type { ApiError, ErrorCode } from '@cophrase/contracts';

/** A command the server refused, with its code and the extra reason some refusals carry. */
export class CommandError extends Error {
  override readonly name = 'CommandError';
  readonly code: ErrorCode;
  /** The refusal's reason: `ai_label_limit`, `classify_request_too_large`, `too_frequent`, ... */
  readonly reason: string | undefined;

  constructor(error: ApiError) {
    super(error.message);
    this.code = error.code;
    this.reason = refusalReason(error.details);
  }
}

/**
 * The extra code a refusal carries: `details.code` (most), `details.problem` (memory extraction)
 * or `details.reason` (webhook URL checks and most others).
 */
function refusalReason(details: Record<string, unknown> | undefined): string | undefined {
  for (const key of ['code', 'problem', 'reason']) {
    const value = details?.[key];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

/** The refusal code and reason of an error: none for anything but a refusal. */
export function refusalInfo(error: unknown): {
  code: string | undefined;
  reason: string | undefined;
} {
  if (error instanceof CommandError) return { code: error.code, reason: error.reason };
  if (error instanceof ApiClientError) {
    return { code: error.code, reason: refusalReason(error.details) };
  }
  return { code: undefined, reason: undefined };
}
