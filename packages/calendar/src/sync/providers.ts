// SPDX-License-Identifier: AGPL-3.0-only

// Which mailboxes have a calendar: Gmail and Outlook through their APIs, an IMAP mailbox through
// CalDAV when one was set up with it (iCloud). Everything else about a calendar's provider is
// decided by `provider === 'microsoft'` (Graph's windowed, occurrence-storing model) or not
// (Google's and CalDAV's: masters stored and expanded here).
import type { MailboxRow } from '@cophrase/mail';
import { googleEventIdForClientId } from '@cophrase/mail-providers/google-calendar';
import { sql } from 'drizzle-orm';

export type CalendarMailboxProvider = MailboxRow['provider'];

export function hasCalendarProvider(
  mailbox: Pick<MailboxRow, 'provider'> & { providerConfig?: MailboxRow['providerConfig'] },
): boolean {
  return mailbox.provider !== 'imap' || mailbox.providerConfig?.caldav !== undefined;
}

/** `hasCalendarProvider` for a `mail.mailboxes m` row in raw SQL. */
export const CALENDAR_CAPABLE_SQL = sql.raw(
  `(m.provider in ('gmail', 'microsoft') or (m.provider = 'imap' and m.provider_config ? 'caldav'))`,
);

/**
 * The provider id our create gets, chosen before it is sent so its echo links to the local row:
 * Google's event id from the client id, the CalDAV resource name (`<that id>.ics`); null for
 * Graph, which assigns its own (the echo links by the client id).
 */
export function ownProviderEventId(
  provider: CalendarMailboxProvider,
  clientId: string,
): string | null {
  if (provider === 'microsoft') return null;
  const id = googleEventIdForClientId(clientId);
  return id && provider === 'imap' ? `${id}.ics` : id;
}
