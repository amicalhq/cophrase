// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { ICLOUD_PRESET, otherProviderFor, presetForAddress } from './imap-presets.ts';

describe('presetForAddress', () => {
  it('finds iCloud for its three domains, in any case and with spaces', () => {
    expect(presetForAddress('user@icloud.com')).toBe(ICLOUD_PRESET);
    expect(presetForAddress('user@me.com')).toBe(ICLOUD_PRESET);
    expect(presetForAddress(' user@Mac.COM ')).toBe(ICLOUD_PRESET);
  });

  it('finds nothing for other domains, subdomains or a missing domain', () => {
    expect(presetForAddress('ada@fastmail.example')).toBeUndefined();
    expect(presetForAddress('user@mail.icloud.com')).toBeUndefined();
    expect(presetForAddress('ada@icloud.com.example')).toBeUndefined();
    expect(presetForAddress('ada')).toBeUndefined();
    expect(presetForAddress('')).toBeUndefined();
  });
});

describe('ICLOUD_PRESET', () => {
  it("matches Apple's published server settings", () => {
    expect(ICLOUD_PRESET.imap).toEqual({ host: 'imap.mail.me.com', port: 993, security: 'tls' });
    expect(ICLOUD_PRESET.smtp).toEqual({
      host: 'smtp.mail.me.com',
      port: 587,
      security: 'starttls',
    });
  });
});

describe('otherProviderFor', () => {
  it('names the provider of a well-known address typed into the iCloud form', () => {
    expect(otherProviderFor(ICLOUD_PRESET, 'user@gmail.com')).toBe('Gmail');
    expect(otherProviderFor(ICLOUD_PRESET, 'user@Hotmail.com')).toBe('Outlook');
  });

  it('says nothing for iCloud addresses, custom domains or a missing domain', () => {
    expect(otherProviderFor(ICLOUD_PRESET, 'user@icloud.com')).toBeUndefined();
    expect(otherProviderFor(ICLOUD_PRESET, 'ada@lovelace.example')).toBeUndefined();
    expect(otherProviderFor(ICLOUD_PRESET, 'ada')).toBeUndefined();
  });
});
