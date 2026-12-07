// SPDX-License-Identifier: AGPL-3.0-only

// `@cophrase/app/testing`: helpers for running the screens without a real server or provider,
// for development pages and tests of a shell or an extension: an in-memory fake server as a
// transport, and a stand-in for the desktop shell's mailbox sign-in.
import type { OAuthHost } from '../api.ts';
import { serverConnection } from '../api.ts';
import { fakeSignIn } from './fake-sign-in.ts';

export { fakeTransport, type FakeTransportOptions } from './fake-transport.ts';
export { fakeSignIn };

/** The stand-in for the desktop sign-in, over whatever server the page is connected to. */
export function fakeSignInOverServer(): OAuthHost {
  return fakeSignIn(() => serverConnection().transport);
}
