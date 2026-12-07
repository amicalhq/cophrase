// SPDX-License-Identifier: AGPL-3.0-only

// The line above a quoted reply ("On <date>, <name> wrote:") and the header block of a
// forwarded message. Names and subjects are sender-controlled: control characters and line
// breaks are removed, and the HTML form is escaped.
import type { Address } from '@cophrase/contracts';
import { escapeHtml } from './outgoing.ts';

export interface AttributionSource {
  from: Address | null;
  to: readonly Address[];
  cc: readonly Address[];
  subject: string;
  date: Date;
}

/** One line of sender-controlled text: no control characters, no line breaks, bounded. */
export function oneLine(value: string, max = 500): string {
  return (
    value
      // eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
      .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max)
  );
}

function person(address: Address | null): string {
  if (!address) return 'Unknown sender';
  const email = oneLine(address.email, 320);
  const name = oneLine(address.name ?? '', 200);
  return name && name !== email ? `${name} <${email}>` : email;
}

/** A valid IANA zone, or UTC. */
export function safeTimeZone(timeZone: string | null | undefined): string {
  if (!timeZone) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return timeZone;
  } catch {
    return 'UTC';
  }
}

/** `Mon, Nov 4, 2026 at 10:00 AM` in the given zone (a `UTC` suffix when the zone is UTC). */
export function formatQuoteDate(date: Date, timeZone: string): string {
  const zone = safeTimeZone(timeZone);
  const day = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    weekday: 'short',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  }).format(date);
  const time = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
  return `${day} at ${time}${zone === 'UTC' ? ' UTC' : ''}`.replace(/\u202f/g, ' ');
}

const lines = (rows: string[]) => ({
  text: rows.join('\n'),
  html: rows.map(escapeHtml).join('<br>'),
});

/** "On …, … wrote:" for a reply. */
export function replyAttribution(source: AttributionSource, timeZone: string) {
  return lines([`On ${formatQuoteDate(source.date, timeZone)}, ${person(source.from)} wrote:`]);
}

/** The forwarded-message header block. */
export function forwardAttribution(source: AttributionSource, timeZone: string) {
  const rows = [
    '---------- Forwarded message ---------',
    `From: ${person(source.from)}`,
    `Date: ${formatQuoteDate(source.date, timeZone)}`,
    `Subject: ${oneLine(source.subject, 1000)}`,
  ];
  if (source.to.length) rows.push(`To: ${source.to.map(person).join(', ')}`);
  if (source.cc.length) rows.push(`Cc: ${source.cc.map(person).join(', ')}`);
  return lines(rows);
}
