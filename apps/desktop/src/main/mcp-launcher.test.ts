// SPDX-License-Identifier: AGPL-3.0-only

// `CoPhrase --mcp` argument parsing and the default token file.
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { clientSlug, defaultTokenFile, isMcpLaunch, parseMcpArgs } from './mcp-launcher.ts';

describe('isMcpLaunch', () => {
  it('finds the flag in a packaged or development argv', () => {
    expect(isMcpLaunch(['/Applications/CoPhrase.app/Contents/MacOS/CoPhrase', '--mcp'])).toBe(true);
    expect(isMcpLaunch(['/path/electron', '/path/app', '--mcp', '--client-name', 'x'])).toBe(true);
    expect(isMcpLaunch(['/path/electron', '/path/app'])).toBe(false);
    expect(isMcpLaunch(['/path/electron', '--mcp-other'])).toBe(false);
  });
});

describe('parseMcpArgs', () => {
  it('reads both spellings, the last one winning', () => {
    expect(
      parseMcpArgs(['exe', '--mcp', '--token-file', '/a/t.token', '--client-name=Editor']),
    ).toEqual({ tokenFile: '/a/t.token', clientName: 'Editor' });
    expect(parseMcpArgs(['exe', '--token-file=/a', '--token-file', '/b'])).toEqual({
      tokenFile: '/b',
      clientName: null,
    });
  });

  it('ignores missing or empty values', () => {
    expect(parseMcpArgs(['exe', '--mcp'])).toEqual({ tokenFile: null, clientName: null });
    expect(parseMcpArgs(['exe', '--token-file'])).toEqual({ tokenFile: null, clientName: null });
    expect(parseMcpArgs(['exe', '--token-file', '--mcp'])).toEqual({
      tokenFile: null,
      clientName: null,
    });
    expect(parseMcpArgs(['exe', '--client-name=  '])).toEqual({
      tokenFile: null,
      clientName: null,
    });
  });

  it('caps the client name', () => {
    expect(parseMcpArgs(['exe', '--client-name', 'x'.repeat(500)]).clientName).toHaveLength(200);
  });
});

describe('the default token file', () => {
  it('is a per-client file under ~/.config/cophrase/mcp', () => {
    expect(defaultTokenFile('/home/me', 'My Editor (beta)')).toBe(
      join('/home/me', '.config', 'cophrase', 'mcp', 'my-editor-beta.token'),
    );
    // Never one shared file: a name with nothing usable left gets a digest of itself.
    expect(defaultTokenFile('/home/me', '!!!')).not.toBe(defaultTokenFile('/home/me', '???'));
    expect(defaultTokenFile('/home/me', '!!!')).toMatch(/client-[0-9a-f]{16}\.token$/);
  });

  it('slugs names to safe file names', () => {
    expect(clientSlug('../../etc/passwd')).toBe('etc-passwd');
    expect(clientSlug('!!!')).toMatch(/^client-[0-9a-f]{16}$/);
    expect(clientSlug('a'.repeat(100))).toHaveLength(64);
  });
});
