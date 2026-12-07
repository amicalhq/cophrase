// SPDX-License-Identifier: AGPL-3.0-only

// Whether an invitation may drive anything beyond a warning card: an unverified invite never
// drives destructive UI. An invite is verified only when all hold:
//
// - the message's From authenticated at the receiving server (`from_authenticated`, the mail
//   pipeline's judgement of DMARC-aligned SPF/DKIM from `Authentication-Results`);
// - the ICS ORGANIZER is the message's From (RFC 6047 section 3); for a REPLY, the one replying
//   ATTENDEE is. Sender is not compared: it is not captured, and DMARC authenticates From only,
//   so an organizer equal to an unauthenticated Sender proves nothing;
// - when the invite is linked, the linked event's organizer (provider data) is the ICS
//   ORGANIZER.
//
// A failed check is recorded as a reason; any reason makes the invite unverified.
import type { CalendarMethod, EventPerson } from '@cophrase/contracts';

export type UnverifiedReason =
  'unauthenticated_from' | 'organizer_not_sender' | 'organizer_mismatch';

export interface VerifyInput {
  method: CalendarMethod;
  /** `messages.from_authenticated`: true only when the receiving server authenticated From. */
  fromAuthenticated: boolean | null;
  /** The message's From address. */
  from: string | null;
  /** The ICS (or Graph event) ORGANIZER address. */
  organizer: string | null;
  /** A REPLY's attendees (exactly one is expected: the one answering). */
  attendees?: readonly { email: string }[];
  /** Whether an event is linked; its organizer must then be the ICS ORGANIZER. */
  linked?: boolean;
  linkedOrganizer?: Pick<EventPerson, 'email'> | null;
}

export interface Verification {
  verified: boolean;
  reasons: UnverifiedReason[];
}

/** Lowercased and trimmed; null for an empty value. */
export function normalizeAddress(value: string | null | undefined): string | null {
  const trimmed = value?.trim().toLowerCase();
  return trimmed ? trimmed : null;
}

export function verifyInvite(input: VerifyInput): Verification {
  const reasons: UnverifiedReason[] = [];
  if (input.fromAuthenticated !== true) reasons.push('unauthenticated_from');
  const from = normalizeAddress(input.from);
  const organizer = normalizeAddress(input.organizer);
  const sender =
    input.method === 'REPLY'
      ? input.attendees?.length === 1
        ? normalizeAddress(input.attendees[0]!.email)
        : null
      : organizer;
  if (!from || !sender || from !== sender) reasons.push('organizer_not_sender');
  if (input.linked) {
    const linked = normalizeAddress(input.linkedOrganizer?.email);
    if (!linked || !organizer || linked !== organizer) reasons.push('organizer_mismatch');
  }
  return { verified: reasons.length === 0, reasons };
}
