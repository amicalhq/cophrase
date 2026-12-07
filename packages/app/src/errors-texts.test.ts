// SPDX-License-Identifier: AGPL-3.0-only

import { afterEach, describe, expect, it } from 'vitest';
import {
  aiErrorMessage,
  capabilityReasonText,
  OAUTH_ERRORS,
  oauthErrorText,
  refusalMessage,
  REASON_MESSAGES,
  userMessage,
} from './errors.ts';
import { installExtensions, uninstallExtensions } from './extension/install.ts';

const refusal = (reason: string) => ({
  code: 'bad_request',
  message: 'x',
  details: { reason },
});

afterEach(() => uninstallExtensions());

describe('refusal reasons from extensions', () => {
  it('reads a reason the app does not know from the installed texts', () => {
    installExtensions([
      { id: 'reports', texts: { errors: { report_limit: 'The report limit was reached.' } } },
    ]);
    expect(refusalMessage(refusal('report_limit'))).toBe('The report limit was reached.');
  });

  it('takes an extension’s text over the built-in one for the same reason', () => {
    expect(refusalMessage(refusal('limit_reached'))).toBe(REASON_MESSAGES.limit_reached);
    installExtensions([
      { id: 'reports', texts: { errors: { limit_reached: 'Reports use up the limit.' } } },
    ]);
    expect(refusalMessage(refusal('limit_reached'))).toBe('Reports use up the limit.');
    expect(refusalMessage(refusal('auth_failed'))).toBe(REASON_MESSAGES.auth_failed);
  });

  it('says a workspace’s limit is reached in its own words without extensions', () => {
    expect(refusalMessage(refusal('limit_reached'))).toBe('This workspace’s limit is reached.');
  });

  it('keeps today’s fallback for an unknown reason, with or without extensions', () => {
    const unknown = { code: 'internal', message: 'x', details: { reason: 'report_limit' } };
    const before = refusalMessage(unknown);
    installExtensions([{ id: 'reports', texts: { errors: { other: 'Other.' } } }]);
    expect(refusalMessage(unknown)).toBe(before);
    expect(userMessage(new Error('boom'))).toBe('Something went wrong. Try again.');
  });

  it('does not read inherited object keys as reasons', () => {
    expect(refusalMessage(refusal('constructor'))).not.toContain('function');
    expect(refusalMessage(refusal('toString'))).toBe(
      refusalMessage({ code: 'bad_request', message: 'x' }),
    );
  });
});

describe('oauthErrorText', () => {
  it('reads an extension’s text for the code first, then the app’s, else a generic line', () => {
    expect(oauthErrorText('limit_reached')).toBe(OAUTH_ERRORS.get('limit_reached'));
    expect(oauthErrorText('report_limit')).toBe('The provider returned an error.');
    expect(oauthErrorText('constructor')).toBe('The provider returned an error.');
    installExtensions([
      {
        id: 'reports',
        texts: {
          errors: { limit_reached: 'Reports use up the limit.', report_limit: 'Too many reports.' },
        },
      },
    ]);
    expect(oauthErrorText('limit_reached')).toBe('Reports use up the limit.');
    expect(oauthErrorText('report_limit')).toBe('Too many reports.');
    expect(oauthErrorText('cancelled')).toBe('Sign-in was cancelled.');
  });
});

describe('aiErrorMessage', () => {
  it('reads an extension’s text first, then the built-in text, else the generic line', () => {
    const generic = aiErrorMessage('report_limit');
    expect(generic).toBe('AI couldn’t finish. Try again.');
    installExtensions([
      {
        id: 'reports',
        texts: {
          errors: { report_limit: 'The report limit was reached.', timeout: 'Overridden.' },
        },
      },
    ]);
    expect(aiErrorMessage('report_limit')).toBe('The report limit was reached.');
    expect(aiErrorMessage('timeout')).toBe('Overridden.');
    expect(aiErrorMessage('other')).toBe(generic);
  });
});

describe('capabilityReasonText', () => {
  it('reads an extension’s text for a reason, else the generic line', () => {
    expect(capabilityReasonText('workspace')).toBe('Not available here.');
    expect(capabilityReasonText(undefined)).toBe('Not available here.');
    installExtensions([
      { id: 'reports', texts: { capabilityReasons: { workspace: 'Needs a shared workspace.' } } },
    ]);
    expect(capabilityReasonText('workspace')).toBe('Needs a shared workspace.');
    expect(capabilityReasonText('other')).toBe('Not available here.');
    expect(capabilityReasonText('constructor')).toBe('Not available here.');
  });
});
