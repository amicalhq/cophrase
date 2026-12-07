// SPDX-License-Identifier: AGPL-3.0-only

// How a model call failed, and the errors the runtime reports. Vendor errors are sorted into
// kinds once: the fallback order is tried on `unreachable`, `server_error` (5xx) and
// `rate_limited` (429), never on `bad_request` (4xx) or `auth` (401/403). Messages are safe
// codes: a vendor's message or the prompt never reaches a log or a client.
import type { AiPauseReason } from '@cophrase/contracts';
import { APICallError } from 'ai';
import { MissingKeyError } from '../providers/vendors.ts';

export type VendorErrorKind =
  'rate_limited' | 'server_error' | 'unreachable' | 'auth' | 'bad_request' | 'aborted' | 'other';

/** Kinds after which the next model in the fallback order is tried. */
export const FALLBACK_KINDS: ReadonlySet<VendorErrorKind> = new Set([
  'rate_limited',
  'server_error',
  'unreachable',
]);

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

export function vendorErrorKind(error: unknown): VendorErrorKind {
  if (error instanceof MissingKeyError) return 'auth';
  if (isAbort(error)) return 'aborted';
  if (APICallError.isInstance(error)) {
    const status = error.statusCode;
    if (status === undefined) return error.isRetryable ? 'unreachable' : 'other';
    if (status === 401 || status === 403) return 'auth';
    if (status === 429) return 'rate_limited';
    if (status === 408) return 'unreachable';
    if (status >= 500) return 'server_error';
    if (status >= 400) return 'bad_request';
    return 'other';
  }
  // A RetryError (retries are off, but be safe) carries the last attempt's error.
  const last = (error as { lastError?: unknown } | null)?.lastError;
  if (last !== undefined && last !== error) return vendorErrorKind(last);
  if (error instanceof TypeError && /fetch failed/i.test(error.message)) return 'unreachable';
  return 'other';
}

/**
 * A 403 that refuses the model rather than the key: OpenAI answers an embedding request for a
 * chat model with "You are not allowed to generate embeddings from this model". A 403 about
 * the key itself (scopes, permissions, the organization or project) is not one.
 */
export function vendorRefusedModel(error: unknown): boolean {
  if (!APICallError.isInstance(error) || error.statusCode !== 403) return false;
  const text = `${error.message} ${error.responseBody ?? ''}`;
  return (
    /\bmodels?\b/i.test(text) &&
    !/api[ _-]?key|scope|permission|organi[sz]ation|project|billing|quota/i.test(text)
  );
}

export type AiErrorCode =
  /** No `fast` tier or no adapters. */
  | 'not_configured'
  /**
   * The user has not agreed to send content to the AI provider (`dataSharingAcknowledgedAt`
   * unset): `AI_CONSENT_REQUIRED`, which clients answer with a consent screen.
   */
  | 'consent_required'
  /** AI is paused (`reason` says why). */
  | 'paused'
  /** This call would pass a daily safety ceiling; AI is now paused until local midnight. */
  | 'daily_ceiling'
  /** The request is over its input-token cap even after shrinking. */
  | 'request_too_large'
  /** The provider refused the key; AI is paused until Resume succeeds. */
  | 'provider_auth'
  /** No model in the fallback order could be reached; AI is paused until Resume succeeds. */
  | 'provider_unreachable'
  /** Every model in the fallback order was rate limited or failing (5xx); not paused. */
  | 'provider_unavailable'
  /**
   * A provider source failed on its side (its key refused, the vendor unreachable or busy) and
   * no other model answered; not paused, nothing for the member to fix.
   */
  | 'source_unavailable'
  /** The provider refused the request (4xx other than auth and 429). */
  | 'bad_request'
  /** The model's answer did not match the requested shape. */
  | 'invalid_output'
  | 'aborted'
  /** The agent's wall clock ran out. */
  | 'timeout'
  /**
   * The provider failed after part of the answer had streamed; no other model is tried (it
   * would contradict the text already shown) and AI is not paused.
   */
  | 'stream_interrupted'
  /** Our own code failed during the call (a step or delta callback), not the provider. */
  | 'internal'
  /** Any other failure of the model call (details kept to an error name and status). */
  | 'provider_error';

/** What may be kept of an underlying error: never its message, body or the error itself. */
export interface SafeCause {
  name: string;
  statusCode?: number;
}

/** The error's class name and HTTP status, nothing else. */
export function safeCause(error: unknown): SafeCause {
  const name =
    error instanceof Error && /^[A-Za-z_$][\w$]{0,63}$/.test(error.name) ? error.name : 'Error';
  const status = APICallError.isInstance(error) ? error.statusCode : undefined;
  return { name, ...(typeof status === 'number' ? { statusCode: status } : {}) };
}

export interface AgentToolCall {
  toolCallId: string;
  toolName: string;
  input: unknown;
}

export interface AgentStep {
  text: string;
  toolCalls: AgentToolCall[];
  toolResults: { toolCallId: string; toolName: string; output: unknown }[];
}

/** What an agent run did before it failed: the tool steps that ran (their effects are real). */
export interface AgentPartial {
  steps: AgentStep[];
  readUntrusted: boolean;
}

export class AiRuntimeError extends Error {
  readonly code: AiErrorCode;
  readonly reason: AiPauseReason | undefined;
  /** A sanitized summary of the underlying error (set as `cause` too); never the error. */
  readonly safeCause: SafeCause | undefined;
  /**
   * Agent calls: the steps that completed before the failure. Holds mail and prompt content, so
   * it is non-enumerable and left out of `toJSON`: logging or serializing the error never
   * carries it. `AgentPolicy.onStepFinish` is the primary channel for steps.
   */
  declare partial: AgentPartial | undefined;

  constructor(code: AiErrorCode, reason?: AiPauseReason, cause?: SafeCause) {
    super(reason ? `${code}: ${reason}` : code, cause ? { cause } : undefined);
    this.name = 'AiRuntimeError';
    this.code = code;
    this.reason = reason;
    this.safeCause = cause;
    Object.defineProperty(this, 'partial', {
      value: undefined,
      writable: true,
      enumerable: false,
      configurable: false,
    });
  }

  /** Only safe fields: never the partial steps or an underlying error. */
  toJSON(): { name: string; code: AiErrorCode; reason?: AiPauseReason; safeCause?: SafeCause } {
    return {
      name: this.name,
      code: this.code,
      ...(this.reason ? { reason: this.reason } : {}),
      ...(this.safeCause ? { safeCause: this.safeCause } : {}),
    };
  }
}
