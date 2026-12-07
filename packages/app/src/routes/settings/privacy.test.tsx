// SPDX-License-Identifier: AGPL-3.0-only

// Settings → Privacy: "Where lookups go" is offered only by the built-in server, and only when it
// reports a lookup endpoint; its words name that endpoint, or an extension's words stand in.
import { defaultUserSetting } from '@cophrase/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installExtensions, uninstallExtensions } from '../../extension/install.ts';

let capabilities: { deployment: string; capabilities: Record<string, unknown> } | undefined;
vi.mock('../../data.ts', () => ({ useCapabilities: () => ({ data: capabilities }) }));
vi.mock('../../settings.ts', () => ({
  useUserSetting: () => ({ value: defaultUserSetting('privacy'), patch: vi.fn() }),
}));
vi.mock('../../mail/hooks.ts', () => ({ useMailboxes: () => ({ entries: [], ready: true }) }));

const { PrivacySettingsPage } = await import('./privacy.tsx');

afterEach(() => uninstallExtensions());

const avatars = (lookupUpstream?: string) => ({
  avatars: {
    version: 1,
    publicImageBase: '/v1/public/avatars/i/',
    ...(lookupUpstream ? { lookupUpstream } : {}),
  },
});

const render = () => renderToStaticMarkup(<PrivacySettingsPage />);

describe('privacy settings', () => {
  it('offers no lookup choice when the built-in server reports no lookup endpoint', () => {
    capabilities = { deployment: 'embedded', capabilities: avatars() };
    const html = render();
    expect(html).not.toContain('privacy-upstream');
    expect(html).toContain('This computer sends Gravatar a hash');
  });

  it('names the reported endpoint and what it is sent', () => {
    capabilities = {
      deployment: 'embedded',
      capabilities: avatars('https://lookup.example.org'),
    };
    const html = render();
    expect(html).toContain('privacy-upstream');
    expect(html).toContain('Through lookup.example.org');
    expect(html).toContain('The lookup service at lookup.example.org sends Gravatar a hash');
    expect(html).toContain(
      'This computer sends lookup.example.org the sender’s domain or a hash of the sender’s address',
    );
  });

  it('uses an extension’s words for the endpoint', () => {
    installExtensions([
      {
        id: 'sample',
        texts: {
          avatarLookup: {
            name: 'The review proxy',
            choice: 'Through the review proxy',
            description: 'The review proxy asks for this app.',
          },
        },
      },
    ]);
    capabilities = {
      deployment: 'embedded',
      capabilities: avatars('https://lookup.example.org'),
    };
    const html = render();
    expect(html).toContain('Through the review proxy');
    expect(html).toContain('The review proxy sends Gravatar a hash');
    expect(html).toContain('The review proxy asks for this app.');
  });

  it('offers no lookup choice on a server that is not built in', () => {
    capabilities = { deployment: 'remote', capabilities: avatars('https://lookup.example.org') };
    const html = render();
    expect(html).not.toContain('privacy-upstream');
    expect(html).toContain('The server sends Gravatar a hash');
  });
});
