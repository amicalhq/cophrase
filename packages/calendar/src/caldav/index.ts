// SPDX-License-Identifier: AGPL-3.0-only

// CalDAV calendars (iCloud and other CalDAV servers) for password mailboxes.
import type { LinkingOptions } from '@cophrase/mail';
import { ProviderError } from '@cophrase/mail-providers';
import { createCalDavAdapter, ICLOUD_CALDAV_URL } from './adapter.ts';
import { CalDavLoginRefused, publicOnlyFetch } from './http.ts';

export { createCalDavAdapter, ICLOUD_CALDAV_URL, MULTIGET_BATCH } from './adapter.ts';
export type { CalDavAccount, CalDavAdapter, CalDavAdapterOptions } from './adapter.ts';
export { CalDavLoginRefused, publicOnlyFetch } from './http.ts';

export type CalDavLoginCheck =
  | { status: 'ok'; calendars: number }
  /** Wrong login name or password. */
  | { status: 'auth_failed' }
  /** No CalDAV account at the address, or the address is not allowed. */
  | { status: 'not_found' }
  | { status: 'unreachable' };

export interface CalDavLoginInput {
  url: string;
  username: string;
  password: string;
  /** The mailbox address. */
  address: string;
  /** Only public addresses (see `publicOnlyFetch`). */
  publicOnly?: boolean;
  fetch?: typeof globalThis.fetch;
  allowHttp?: boolean;
  signal?: AbortSignal;
}

/** Logs in and lists the calendars: whether the CalDAV login works (nothing is written). */
export async function verifyCalDavLogin(input: CalDavLoginInput): Promise<CalDavLoginCheck> {
  const adapter = createCalDavAdapter({
    url: input.url,
    address: input.address,
    username: input.username,
    getPassword: () => Promise.resolve(input.password),
    // With `publicOnly`, the public-only guard wins over an injected fetch.
    ...(input.publicOnly
      ? { fetch: publicOnlyFetch() }
      : input.fetch
        ? { fetch: input.fetch }
        : {}),
    ...(input.allowHttp ? { allowHttp: true } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    timeoutMs: 20_000,
  });
  try {
    const calendars = await adapter.listCalendars();
    return { status: 'ok', calendars: calendars.length };
  } catch (error) {
    if (error instanceof CalDavLoginRefused) return { status: 'auth_failed' };
    if (error instanceof ProviderError) {
      return error.code === 'network' ? { status: 'unreachable' } : { status: 'not_found' };
    }
    if (error instanceof TypeError) return { status: 'not_found' }; // An unusable URL.
    throw error;
  }
}

/**
 * Linking's `caldav` option (`LinkingOptions.caldav`): the login check `link_imap` runs when an
 * IMAP link asks for the calendar too.
 */
export function caldavLinking(
  options: { allowHttp?: boolean; fetch?: typeof globalThis.fetch; publicOnly?: boolean } = {},
): NonNullable<LinkingOptions['caldav']> {
  return {
    verify: async (input) =>
      (
        await verifyCalDavLogin({
          ...input,
          // Either the request or the host's setting turns the guard on.
          publicOnly: input.publicOnly || options.publicOnly === true,
          ...(options.fetch ? { fetch: options.fetch } : {}),
          ...(options.allowHttp ? { allowHttp: true } : {}),
        })
      ).status,
    ...(options.allowHttp ? { allowHttp: true } : {}),
  };
}

/** The CalDAV address of a known mail host (iCloud), or null. */
export function caldavUrlForImapHost(host: string): string | null {
  return /(^|\.)mail\.me\.com$/i.test(host.trim()) ? ICLOUD_CALDAV_URL : null;
}
