// SPDX-License-Identifier: AGPL-3.0-only

// PKCE (RFC 7636, S256 only) and the `state` value of an authorization request.
import { createHash, randomBytes } from 'node:crypto';

/** 32 random bytes as base64url: a 43-character verifier, the RFC 7636 minimum length. */
export function createCodeVerifier(): string {
  return randomBytes(32).toString('base64url');
}

/** `BASE64URL(SHA256(ASCII(code_verifier)))`. */
export function codeChallengeS256(verifier: string): string {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
    throw new Error('A PKCE verifier is 43-128 unreserved characters');
  }
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

/** An unguessable, single-use `state` (256 bits). */
export function createState(): string {
  return randomBytes(32).toString('base64url');
}

/** The form a flow's `state` is stored and looked up in. */
export function hashState(state: string): string {
  return createHash('sha256').update(state, 'utf8').digest('hex');
}
