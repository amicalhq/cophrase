// SPDX-License-Identifier: AGPL-3.0-only

import type { Transport } from '@cophrase/contracts';
import type { OAuthHost } from '../api.ts';
import { refusalError } from '../errors.ts';

/**
 * Development only: stands in for the desktop shell's mailbox sign-in against a fake server.
 * It starts a desktop sign-in and hands it straight back, as if the person had consented in the
 * browser, so screens that link accounts in the desktop app can be tried in a page.
 */
export function fakeSignIn(transport: () => Transport): OAuthHost {
  const post = async (path: string, body: unknown): Promise<Record<string, unknown>> => {
    const response = await transport().request({ method: 'POST', path, body });
    const result = (response.body ?? {}) as Record<string, unknown>;
    if (response.status !== 200) {
      throw refusalError({
        code: typeof result.code === 'string' ? result.code : 'internal',
        message: typeof result.message === 'string' ? result.message : 'Sign-in failed',
        details: result.details as Record<string, unknown> | undefined,
      });
    }
    return result;
  };
  return {
    async link(provider, options) {
      const started = await post(
        options?.calendarFor
          ? `/v1/mail/mailboxes/${options.calendarFor}/oauth/calendar/start`
          : `/v1/mail/oauth/${provider}/start`,
        {
          client: 'desktop',
          redirectUri: 'http://127.0.0.1:53682/callback',
          ...(options?.calendarFor
            ? {}
            : {
                ...(options?.loginHint ? { loginHint: options.loginHint } : {}),
                ...(options?.oauthClientId ? { oauthClientId: options.oauthClientId } : {}),
              }),
        },
      );
      const completed = await post('/v1/mail/oauth/complete', {
        flowId: started.flowId,
        state: 'fake-state',
        code: 'fake-code',
      });
      return { status: 'linked', mailboxId: String(completed.mailboxId) };
    },
  };
}
