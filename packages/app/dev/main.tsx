// SPDX-License-Identifier: AGPL-3.0-only

import { mountApp } from '@cophrase/app/mount';
import { fakeSignIn, fakeSignInOverServer, fakeTransport } from '@cophrase/app/testing';
import './styles.css';

const root = document.getElementById('root')!;

if (window.__cophraseFakeSignIn) {
  // Tests that bring their own server: the page keeps its HTTP transport and only the stand-in
  // for the desktop sign-in is installed.
  mountApp(root, { oauth: fakeSignInOverServer() });
} else {
  // The built-in server, faked in the page, with the stand-in for the desktop sign-in.
  const transport = fakeTransport({ threads: 2000 });
  mountApp(root, {
    transport,
    serverLabel: 'the in-page fake server',
    oauth: fakeSignIn(() => transport),
  });
}
