// SPDX-License-Identifier: AGPL-3.0-only

import { ApiClientError, TransportError } from '@cophrase/client';
import { describe, expect, it } from 'vitest';
import {
  ERROR_MESSAGES,
  REASON_MESSAGES,
  FALLBACK_MESSAGE,
  ICLOUD_AUTH_FAILED_MESSAGE,
  imapLinkMessage,
  isPlainSentence,
  refusalError,
  refusalMessage,
  userMessage,
  UserFacingError,
} from './errors.ts';

const api = (code: ApiClientError['code'], message: string) =>
  new ApiClientError({ status: 400, code, message });

describe('userMessage', () => {
  it('reads codes from the table and never a provider or internal message', () => {
    expect(userMessage(api('provider_error', 'IMAP NO [AUTHENTICATIONFAILED]'))).toBe(
      ERROR_MESSAGES.provider_error,
    );
    expect(userMessage(api('internal', 'TypeError: x is undefined'))).toBe(ERROR_MESSAGES.internal);
    expect(userMessage(api('not_found', 'Row lbl_1 not found'))).toBe(ERROR_MESSAGES.not_found);
  });

  it('keeps a plain refusal sentence for codes written for people', () => {
    expect(userMessage(api('bad_request', 'That address is already linked.'))).toBe(
      'That address is already linked.',
    );
    expect(userMessage(api('bad_request', 'Error: zod issue at payload.name'))).toBe(
      ERROR_MESSAGES.bad_request,
    );
  });

  it('turns network failures into the offline sentence', () => {
    expect(userMessage(new TransportError('connect ECONNREFUSED'))).toBe(ERROR_MESSAGES.network);
    expect(userMessage(new TypeError('Failed to fetch'))).toBe(ERROR_MESSAGES.network);
  });

  it('falls back for exceptions and non-errors', () => {
    expect(userMessage(new Error('Cannot read properties of undefined (reading "id")'))).toBe(
      FALLBACK_MESSAGE,
    );
    expect(userMessage('boom')).toBe(FALLBACK_MESSAGE);
    // Plain-looking exception text is still exception text.
    expect(userMessage(new Error('Rendered more hooks than during the previous render.'))).toBe(
      FALLBACK_MESSAGE,
    );
    expect(userMessage(new UserFacingError('The file is larger than 25 MB.'))).toBe(
      'The file is larger than 25 MB.',
    );
  });

  it('reads command refusals', () => {
    expect(refusalMessage({ code: 'provider_error', message: 'Refused by the provider' })).toBe(
      ERROR_MESSAGES.provider_error,
    );
    expect(refusalMessage(undefined)).toBe(FALLBACK_MESSAGE);
  });

  it('no table entry looks like an exception', () => {
    for (const text of Object.values(ERROR_MESSAGES)) expect(isPlainSentence(text)).toBe(true);
  });
});

describe('refusal reasons', () => {
  it('reads a linking reason before its code', () => {
    expect(
      refusalMessage({ code: 'provider_error', message: 'x', details: { reason: 'unreachable' } }),
    ).toBe('Couldn’t connect to the mail server. Check the host and port.');
    // A certificate the app doesn't trust is not an address problem.
    expect(
      refusalMessage({
        code: 'bad_request',
        message: 'x',
        details: { reason: 'certificate_invalid' },
      }),
    ).toBe(REASON_MESSAGES.certificate_invalid);
    expect(REASON_MESSAGES.certificate_invalid).not.toContain('host and port');
  });
});

describe('a refused mail login', () => {
  const refused = { code: 'bad_request', message: 'x', details: { reason: 'auth_failed' } };

  it('reads plainly on the IMAP form', () => {
    expect(refusalMessage(refused)).toBe('Incorrect username or password.');
    expect(imapLinkMessage(refusalError(refused), undefined)).toBe(
      'Incorrect username or password.',
    );
  });

  it('asks for an app-specific password on the iCloud Mail form', () => {
    expect(imapLinkMessage(refusalError(refused), 'icloud')).toBe(ICLOUD_AUTH_FAILED_MESSAGE);
    expect(ICLOUD_AUTH_FAILED_MESSAGE).toBe(
      'Incorrect email or app password. Check the address and use an app-specific password, not your Apple Account password.',
    );
  });

  it('leaves other iCloud failures as they read elsewhere', () => {
    const unreachable = refusalError({
      code: 'provider_error',
      message: 'x',
      details: { reason: 'unreachable' },
    });
    expect(imapLinkMessage(unreachable, 'icloud')).toBe(REASON_MESSAGES.unreachable);
  });
});
