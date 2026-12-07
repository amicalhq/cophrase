// SPDX-License-Identifier: AGPL-3.0-only

// What running one planned action of an automation comes to, and the error triage shared by
// `execute.ts` and the step kinds in `steps/`.
import type { AiErrorCode } from '../runtime/errors.ts';
import { AiRuntimeError } from '../runtime/errors.ts';
import { DEFERRED_CODES } from '../labeling/ask.ts';

export type ActionOutcome =
  | { kind: 'ok' }
  | { kind: 'failed'; code: string }
  /** AI cannot run now (paused, ceiling, providers down): the whole run waits and resumes. */
  | { kind: 'deferred'; code: AiErrorCode };

/** AI not set up is not waited for: the step fails (`not_configured`) and the rest runs. */
export const deferrable = (error: unknown): error is AiRuntimeError =>
  error instanceof AiRuntimeError &&
  DEFERRED_CODES.has(error.code) &&
  error.code !== 'not_configured';

/** A foreign-key violation (the automation was deleted while its run was writing rows). */
export function foreignKeyViolation(error: unknown): boolean {
  for (let e: unknown = error; e && typeof e === 'object'; e = (e as { cause?: unknown }).cause) {
    if ((e as { code?: unknown }).code === '23503') return true;
  }
  return false;
}

/** The safe code a failed step records: the AI error code, another error's code, or `internal`. */
export function failureCode(error: unknown): string {
  if (error instanceof AiRuntimeError) return error.code;
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return 'internal';
}
