// SPDX-License-Identifier: AGPL-3.0-only

import { newId } from '@cophrase/ids';
import type { CapabilitiesResponse } from '@cophrase/contracts';
import { describe, expect, it } from 'vitest';
import {
  NO_GOOGLE_APP_MESSAGE,
  googleApps,
  googleClientFor,
  googleClientIdProblem,
  mailLinkingOf,
} from './google-app.ts';

function capabilities(
  deployment: CapabilitiesResponse['deployment'],
  mailLinking?: unknown,
): CapabilitiesResponse {
  return {
    apiVersion: 1,
    minClientVersion: 1,
    deployment,
    capabilities: { mail: { version: 1 }, ...(mailLinking ? { mailLinking } : {}) } as never,
    features: {},
  };
}

const linking = (gmail: boolean, ownClients = true, microsoft = true) => ({
  version: 1,
  builtIn: { gmail, microsoft },
  ownClients,
});

describe('mailLinkingOf', () => {
  it('offers own apps on an embedded server that reports them', () => {
    expect(mailLinkingOf(capabilities('embedded', linking(false)))).toEqual({
      ownClients: true,
      builtInGoogle: false,
      builtInMicrosoft: true,
    });
    expect(mailLinkingOf(capabilities('embedded', linking(true)))).toEqual({
      ownClients: true,
      builtInGoogle: true,
      builtInMicrosoft: true,
    });
  });

  it('says when the server has no Microsoft client, on either kind of server', () => {
    expect(
      mailLinkingOf(capabilities('embedded', linking(true, true, false))).builtInMicrosoft,
    ).toBe(false);
    expect(
      mailLinkingOf(capabilities('remote', linking(true, false, false))).builtInMicrosoft,
    ).toBe(false);
  });

  it('offers them only from the server built into the app', () => {
    expect(mailLinkingOf(capabilities('remote', linking(false, true))).ownClients).toBe(false);
    expect(mailLinkingOf(capabilities('remote', linking(true, false))).ownClients).toBe(false);
  });

  it('changes nothing while capabilities load or where linking is not reported', () => {
    const unchanged = { ownClients: false, builtInGoogle: true, builtInMicrosoft: true };
    expect(mailLinkingOf(undefined)).toEqual(unchanged);
    expect(mailLinkingOf(capabilities('embedded'))).toEqual(unchanged);
    expect(mailLinkingOf(capabilities('embedded', { version: 1 }))).toEqual(unchanged);
  });
});

describe('googleClientIdProblem', () => {
  it('accepts a Google client ID and trims it', () => {
    expect(googleClientIdProblem(' 1234-abc.apps.googleusercontent.com ')).toBeNull();
  });

  it('says what is wrong', () => {
    expect(googleClientIdProblem('  ')).toBe('Enter the client ID.');
    // A client secret pasted into the wrong field.
    expect(googleClientIdProblem('GOCSPX-abcdef')).toMatch(/ends with/);
    expect(googleClientIdProblem('.apps.googleusercontent.com')).toMatch(/ends with/);
    expect(googleClientIdProblem('12 34.apps.googleusercontent.com')).toBe(
      'A client ID has no spaces.',
    );
    expect(
      googleClientIdProblem('1234-abc.apps.googleusercontent.com', [
        { clientId: '1234-abc.apps.googleusercontent.com' },
      ]),
    ).toBe('This app is already saved.');
  });
});

describe('googleApps', () => {
  it('keeps Google desktop clients only', () => {
    const client = (provider: 'gmail' | 'microsoft', kind: 'desktop' | 'web') => ({
      id: newId('oac'),
      provider,
      kind,
      clientId: `${provider}-${kind}`,
      createdAt: '2026-01-01T00:00:00.000Z',
      mailboxIds: [],
    });
    const clients = [
      client('gmail', 'desktop'),
      client('gmail', 'web'),
      client('microsoft', 'desktop'),
    ];
    expect(googleApps(clients).map((app) => app.clientId)).toEqual(['gmail-desktop']);
  });
});

describe('googleClientFor', () => {
  const mailbox = newId('mbx');
  const newest = { id: newId('oac'), mailboxIds: [] };
  const older = { id: newId('oac'), mailboxIds: [mailbox] };
  const own = { ownClients: true, builtInGoogle: false };
  const both = { ownClients: true, builtInGoogle: true };

  it('uses the server’s own client where own apps are not offered', () => {
    expect(
      googleClientFor({ ownClients: false, builtInGoogle: true }, [older], mailbox),
    ).toBeUndefined();
  });

  it('reconnects an account through the app it was linked with', () => {
    expect(googleClientFor(own, [newest, older], mailbox)).toBe(older.id);
    expect(googleClientFor(both, [newest, older], mailbox)).toBe(older.id);
  });

  it('prefers the built-in client for any other account', () => {
    expect(googleClientFor(both, [newest, older])).toBeUndefined();
    expect(googleClientFor(both, [newest, older], newId('mbx'))).toBeUndefined();
  });

  it('falls back to the newest saved app without a built-in client', () => {
    expect(googleClientFor(own, [newest, older])).toBe(newest.id);
    expect(googleClientFor(own, [newest, older], newId('mbx'))).toBe(newest.id);
  });

  it('says to add an app when there is nothing to sign in with', () => {
    expect(() => googleClientFor(own, [])).toThrow(NO_GOOGLE_APP_MESSAGE);
  });
});
