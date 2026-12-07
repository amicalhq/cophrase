// SPDX-License-Identifier: AGPL-3.0-only

// Connection security without a server: STARTTLS policy, XOAUTH2 login, and the host policy that
// keeps a server with `allowPrivate: false` from connecting to internal addresses.
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { ImapFlow, ImapFlowOptions } from 'imapflow';
import { ProviderError } from '../adapter.ts';
import type { CredentialSource } from '../adapter.ts';
import { ImapConnection } from './connection.ts';
import type { ImapConnectionOptions } from './connection.ts';
import { isBlockedAddress, resolveImapHost } from './host-policy.ts';
import type { HostResolver, ResolvedAddress } from './host-policy.ts';

class StubClient extends EventEmitter {
  usable = false;
  capabilities = new Map<string, boolean>();
  enabled = new Set<string>();
  readonly secureConnection: boolean;
  constructor(secure: boolean) {
    super();
    this.secureConnection = secure;
  }
  connect(): Promise<void> {
    this.usable = true;
    return Promise.resolve();
  }
  close(): void {
    this.usable = false;
  }
  logout(): Promise<void> {
    this.usable = false;
    return Promise.resolve();
  }
}

function password(
  host: string,
  port = 993,
  security: 'tls' | 'starttls' = 'tls',
): CredentialSource {
  return {
    kind: 'password',
    username: 'user@example.test',
    getPassword: () => Promise.resolve('secret-password'),
    imap: { host, port, security },
  };
}

/** Connects with a stub client and returns the options ImapFlow would have been given. */
async function connectWith(
  credentials: CredentialSource,
  options: ImapConnectionOptions = {},
  secure = true,
): Promise<ImapFlowOptions> {
  const seen: ImapFlowOptions[] = [];
  const connection = new ImapConnection(credentials, {
    ...options,
    createClient: (o) => {
      seen.push(o);
      return new StubClient(secure) as unknown as ImapFlow;
    },
  });
  try {
    await connection.client();
  } finally {
    await connection.close();
  }
  expect(seen).toHaveLength(1);
  return seen[0]!;
}

async function refusal(promise: Promise<unknown>): Promise<ProviderError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ProviderError);
  return error as ProviderError;
}

const resolverOf = (...answers: ResolvedAddress[][]): HostResolver & { calls: number } => {
  const resolver = Object.assign(
    (_host: string) => {
      const answer = answers[Math.min(resolver.calls, answers.length - 1)]!;
      resolver.calls += 1;
      return Promise.resolve(answer);
    },
    { calls: 0 },
  );
  return resolver;
};

const v4 = (address: string): ResolvedAddress => ({ address, family: 4 });
const v6 = (address: string): ResolvedAddress => ({ address, family: 6 });

describe('IMAP transport security', () => {
  it('requires the STARTTLS upgrade before authenticating', async () => {
    const options = await connectWith(password('imap.example.test', 143, 'starttls'));
    expect(options).toMatchObject({ secure: false, doSTARTTLS: true });
  });

  it('uses implicit TLS without a STARTTLS setting', async () => {
    const options = await connectWith(password('imap.example.test', 993, 'tls'));
    expect(options.secure).toBe(true);
    expect(options.doSTARTTLS).toBeUndefined();
  });

  it('drops a session that ended up unencrypted', async () => {
    const error = await refusal(
      connectWith(password('imap.example.test', 143, 'starttls'), {}, false),
    );
    expect(error.code).toBe('provider');
  });

  it('maps a refused STARTTLS onto a generic error', async () => {
    const connection = new ImapConnection(password('imap.example.test', 143, 'starttls'), {
      createClient: () => {
        const client = new StubClient(false);
        client.connect = () =>
          Promise.reject(
            Object.assign(new Error('Server does not support STARTTLS'), { tlsFailed: true }),
          );
        return client as unknown as ImapFlow;
      },
    });
    const error = await refusal(connection.client());
    expect(error.code).toBe('provider');
    expect(error.message).not.toContain('STARTTLS');
  });

  it('tells an untrusted certificate apart from an unreachable server', async () => {
    const failing = (error: Error) =>
      new ImapConnection(password('imap.example.test', 993, 'tls'), {
        createClient: () => {
          const client = new StubClient(true);
          client.connect = () => Promise.reject(error);
          return client as unknown as ImapFlow;
        },
      });
    const untrusted = await refusal(
      failing(
        Object.assign(new Error('self-signed certificate'), {
          code: 'DEPTH_ZERO_SELF_SIGNED_CERT',
        }),
      ).client(),
    );
    expect(untrusted.code).toBe('provider');
    expect(untrusted.message).toMatch(/certificate/);
    const refused = await refusal(
      failing(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })).client(),
    );
    expect(refused.code).toBe('network');
    expect(refused.message).not.toMatch(/certificate/);
  });

  it('logs in over XOAUTH2 with an OAuth credential that names the server', async () => {
    const options = await connectWith({
      kind: 'oauth',
      getAccessToken: () => Promise.resolve('oauth-access-token'),
      username: 'user@example.test',
      imap: { host: 'imap.example.test', port: 993, security: 'tls' },
    });
    expect(options.auth).toEqual({ user: 'user@example.test', accessToken: 'oauth-access-token' });
    expect(options.host).toBe('imap.example.test');
  });

  it('refuses an OAuth credential without an IMAP username or server', async () => {
    const connection = new ImapConnection({
      kind: 'oauth',
      getAccessToken: () => Promise.resolve('oauth-access-token'),
    });
    const error = await refusal(connection.client());
    expect(error.message).not.toContain('oauth-access-token');
  });
});

describe('IMAP host policy', () => {
  const blocked = [
    '127.0.0.1',
    '127.8.9.10',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '169.254.0.5',
    '100.64.0.1',
    '100.100.100.200',
    '0.0.0.0',
    '224.0.0.1',
    '239.255.255.250',
    '255.255.255.255',
    '::',
    '::1',
    'fd00:ec2::254',
    'fc00::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:a9fe:a9fe',
  ];

  it.each(blocked)('classifies %s as blocked', (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it.each(['93.184.216.34', '1.1.1.1', '2606:4700:4700::1111', '172.32.0.1', '100.128.0.1'])(
    'classifies %s as public',
    (address) => {
      expect(isBlockedAddress(address)).toBe(false);
    },
  );

  it.each(blocked)('refuses a host resolving to %s without connecting', async (address) => {
    const resolve = resolverOf([address.includes(':') ? v6(address) : v4(address)]);
    const seen: ImapFlowOptions[] = [];
    const connection = new ImapConnection(password('mail.example.test'), {
      hostPolicy: { allowPrivate: false },
      resolveHost: resolve,
      createClient: (o) => {
        seen.push(o);
        return new StubClient(true) as unknown as ImapFlow;
      },
    });
    const error = await refusal(connection.client());
    expect(error.code).toBe('provider');
    expect(error.message).not.toContain(address);
    expect(seen).toEqual([]);
  });

  it('checks the host before fetching the password', async () => {
    let fetched = 0;
    const connection = new ImapConnection(
      {
        kind: 'password',
        username: 'user@example.test',
        getPassword: () => {
          fetched += 1;
          return Promise.resolve('secret-password');
        },
        imap: { host: '169.254.169.254', port: 993, security: 'tls' },
      },
      { hostPolicy: { allowPrivate: false } },
    );
    await refusal(connection.client());
    expect(fetched).toBe(0);
  });

  it('refuses private IP literals, also in brackets', async () => {
    for (const host of ['127.0.0.1', '[::1]', '169.254.169.254']) {
      const error = await refusal(
        resolveImapHost(host, 993, { allowPrivate: false }, resolverOf([v4('1.1.1.1')])),
      );
      expect(error.message).toBe('IMAP server address is not allowed');
    }
  });

  it('pins the first validated address and checks TLS against the hostname', async () => {
    // A rebinding resolver: public on the first lookup, private afterwards.
    const resolve = resolverOf([v4('93.184.216.34')], [v4('127.0.0.1')]);
    const options = await connectWith(password('Mail.Example.Test.'), {
      hostPolicy: { allowPrivate: false },
      resolveHost: resolve,
    });
    expect(resolve.calls).toBe(1);
    expect(options.host).toBe('93.184.216.34');
    expect(options.servername).toBe('mail.example.test');
  });

  it('skips blocked answers and pins the first acceptable one', async () => {
    const resolved = await resolveImapHost(
      'mail.example.test',
      993,
      { allowPrivate: false },
      resolverOf([v4('10.0.0.5'), v6('2606:4700:4700::1111'), v4('93.184.216.34')]),
    );
    expect(resolved).toEqual({
      connectHost: '2606:4700:4700::1111',
      servername: 'mail.example.test',
    });
  });

  it('allows private addresses by default and for exempted hosts', async () => {
    const local = await connectWith(password('127.0.0.1', 1143));
    expect(local.host).toBe('127.0.0.1');
    const exempt = await resolveImapHost(
      'bridge.internal.test',
      993,
      { allowPrivate: false, allowHosts: ['bridge.internal.test'] },
      resolverOf([v4('10.0.0.5')]),
    );
    expect(exempt.connectHost).toBe('bridge.internal.test');
    const desktop = await resolveImapHost('127.0.0.1', 993, { allowPrivate: true });
    expect(desktop.connectHost).toBe('127.0.0.1');
  });

  it('allows 993 and 143 plus listed ports only', async () => {
    const resolve = resolverOf([v4('93.184.216.34')]);
    const policy = { allowPrivate: false, allowedPorts: [1993] };
    await expect(resolveImapHost('mail.example.test', 993, policy, resolve)).resolves.toBeTruthy();
    await expect(resolveImapHost('mail.example.test', 143, policy, resolve)).resolves.toBeTruthy();
    await expect(resolveImapHost('mail.example.test', 1993, policy, resolve)).resolves.toBeTruthy();
    const error = await refusal(resolveImapHost('mail.example.test', 22, policy, resolve));
    expect(error.message).toBe('IMAP server port is not allowed');
  });

  it('reports a failed lookup as a network error without the name', async () => {
    const error = await refusal(
      resolveImapHost('missing.example.test', 993, { allowPrivate: false }, () =>
        Promise.reject(new Error('getaddrinfo ENOTFOUND missing.example.test')),
      ),
    );
    expect(error.code).toBe('network');
    expect(error.message).not.toContain('missing.example.test');
  });
});
