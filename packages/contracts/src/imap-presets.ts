// SPDX-License-Identifier: Apache-2.0

// Known IMAP providers whose server settings the add-account forms fill in, so
// the person enters only an address and an app password.

export type ImapPresetKey = 'icloud';

export interface ImapPreset {
  key: ImapPresetKey;
  /** The provider's name, as on the button and in the form title. */
  name: string;
  /** Address domains that belong to the provider (lowercase). */
  domains: readonly string[];
  imap: { host: string; port: number; security: 'tls' | 'starttls' };
  smtp: { host: string; port: 465 | 587; security: 'tls' | 'starttls' };
  /** Label of the password field: the provider's own name for the password it wants. */
  passwordLabel: string;
  /** One sentence above the form on which password to use. */
  passwordHint: string;
  /** The provider's page on creating that password. */
  passwordHelpUrl: string;
  /** How to create that password, a few short steps. */
  passwordSteps: readonly string[];
  /** What to check when the server refuses the login, one short line each. */
  loginChecks: readonly string[];
  /** The provider's CalDAV calendar, offered with the same password. */
  calendar?: { name: string; url: string };
}

/** iCloud Mail: Apple's published settings; it accepts only app-specific passwords over IMAP. */
export const ICLOUD_PRESET: ImapPreset = {
  key: 'icloud',
  name: 'iCloud Mail',
  domains: ['icloud.com', 'me.com', 'mac.com'],
  imap: { host: 'imap.mail.me.com', port: 993, security: 'tls' },
  smtp: { host: 'smtp.mail.me.com', port: 587, security: 'starttls' },
  passwordLabel: 'App-specific password',
  passwordHint: 'Use an app-specific password, not your Apple Account password.',
  passwordHelpUrl: 'https://support.apple.com/en-us/102654',
  passwordSteps: [
    'Sign in at account.apple.com.',
    'In Sign-In and Security, choose App-Specific Passwords.',
    'Create one (name it CoPhrase) and copy it.',
    'Paste it here. You can revoke it there at any time.',
  ],
  loginChecks: [
    'Use your iCloud Mail address (such as name@icloud.com), not your Apple Account email.',
    'Use an app-specific password. Your Apple Account password doesn’t work here.',
    'Make sure iCloud Mail is turned on for this Apple Account.',
  ],
  calendar: { name: 'iCloud Calendar', url: 'https://caldav.icloud.com/' },
};

export const IMAP_PRESETS: Readonly<Record<ImapPresetKey, ImapPreset>> = {
  icloud: ICLOUD_PRESET,
};

/** The preset for an address's domain, or undefined when the provider isn't a known one. */
export function presetForAddress(address: string): ImapPreset | undefined {
  const at = address.lastIndexOf('@');
  if (at < 0) return undefined;
  const domain = address
    .slice(at + 1)
    .trim()
    .toLowerCase();
  return Object.values(IMAP_PRESETS).find((preset) => preset.domains.includes(domain));
}

/** Well-known mail domains that belong to other providers, by the provider's name. */
const OTHER_PROVIDERS: Readonly<Record<string, string>> = {
  'gmail.com': 'Gmail',
  'googlemail.com': 'Gmail',
  'outlook.com': 'Outlook',
  'hotmail.com': 'Outlook',
  'live.com': 'Outlook',
  'msn.com': 'Outlook',
  'yahoo.com': 'Yahoo',
  'aol.com': 'AOL',
  'proton.me': 'Proton',
  'protonmail.com': 'Proton',
};

/**
 * The other provider an address plainly belongs to, when it was typed into a preset's form (an
 * Apple Account email such as a Gmail address is the usual mix-up). Custom domains return
 * undefined: iCloud+ serves those too.
 */
export function otherProviderFor(preset: ImapPreset, address: string): string | undefined {
  const at = address.lastIndexOf('@');
  if (at < 0) return undefined;
  const domain = address
    .slice(at + 1)
    .trim()
    .toLowerCase();
  if (preset.domains.includes(domain)) return undefined;
  return OTHER_PROVIDERS[domain];
}
