// SPDX-License-Identifier: Apache-2.0

import { newId } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import {
  defaultOrganizationSetting,
  formatImageProxyToken,
  OrganizationAiInstructionsSetting,
  ImageProxyQuery,
  imageProxyMacInput,
  imageProxyPath,
  parseImageProxyToken,
  roleAtLeast,
} from './index.ts';

const MAC = 'A'.repeat(43);
const USER = newId('usr');

describe('roles', () => {
  it('orders owner above admin above member', () => {
    expect(roleAtLeast('owner', 'admin')).toBe(true);
    expect(roleAtLeast('admin', 'owner')).toBe(false);
    expect(roleAtLeast('member', 'member')).toBe(true);
  });
});

describe('organization settings', () => {
  it('defaults and caps the AI instructions', () => {
    expect(defaultOrganizationSetting('ai.instructions')).toEqual({ text: null });
    expect(OrganizationAiInstructionsSetting.safeParse({ text: 'x'.repeat(2001) }).success).toBe(
      false,
    );
  });
});

describe('image proxy', () => {
  it('formats and parses tokens', () => {
    const token = formatImageProxyToken(USER, 1_800_000_000, MAC);
    expect(token).toBe(`v1.${USER}.1800000000.${MAC}`);
    expect(parseImageProxyToken(token)).toEqual({
      userId: USER,
      expiresAt: 1_800_000_000,
      mac: MAC,
    });
    expect(parseImageProxyToken(`v2.${USER}.1.${MAC}`)).toBeNull();
    expect(parseImageProxyToken(`v1.1.${MAC}`), 'no user').toBeNull();
    expect(parseImageProxyToken(`v1.org_${USER.slice(4)}.1.${MAC}`), 'not a user').toBeNull();
    expect(() => formatImageProxyToken(USER, 1_800_000_000, 'short')).toThrow();
    expect(() => formatImageProxyToken(USER, 1, MAC), 'implausible expiry').toThrow();
    expect(parseImageProxyToken(`v1.${USER}.01800000000.${MAC}`), 'leading zero').toBeNull();
  });

  it('binds the user, expiry and URL in the MAC input', () => {
    expect(imageProxyMacInput({ userId: USER, expiresAt: 5, url: 'https://a.example/i.png' })).toBe(
      `cophrase-image-proxy:v1\n${USER}\n5\nhttps://a.example/i.png`,
    );
  });

  it('accepts only http(s) on default ports', () => {
    const t = formatImageProxyToken(USER, 1_800_000_000, MAC);
    const parse = (u: string) => ImageProxyQuery.safeParse({ u, t }).success;
    expect(parse('https://images.example.com/a.png')).toBe(true);
    expect(parse('http://images.example.com/a.png')).toBe(true);
    expect(parse('https://images.example.com:8443/a.png')).toBe(false);
    expect(parse('http://images.example.com:443/a.png')).toBe(false);
    expect(parse('https://user:pw@images.example.com/a.png')).toBe(false);
    expect(parse('ftp://images.example.com/a.png')).toBe(false);
    expect(parse('not a url')).toBe(false);
    expect(parse('')).toBe(false);
    const path = imageProxyPath('https://a.example/x.png?y=1&z=2', t);
    expect(new URLSearchParams(path.split('?')[1]).get('u')).toBe(
      'https://a.example/x.png?y=1&z=2',
    );
  });
});
