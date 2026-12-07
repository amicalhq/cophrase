// SPDX-License-Identifier: Apache-2.0

// Account features the provider holds: automatic replies (vacation responder) and the user's own
// provider contacts. The provider is the source of truth for both; the app reads them on demand
// and writes them through commands that call the provider before they answer.
import { idSchema } from '@cophrase/ids';
import { z } from 'zod';

// ---------------------------------------------------------------------------------------------
// Automatic replies

export const AUTO_REPLY_SUBJECT_MAX = 250;
export const AUTO_REPLY_MESSAGE_MAX = 10_000;

/**
 * A mailbox's automatic replies as the provider holds them. `message` is plain text (HTML the
 * provider holds is read as text). `subject` is Gmail's (Graph has none: null). `startAt` and
 * `endAt` bound when replies go out (null: open-ended); Graph needs both or neither.
 * `contactsOnly`: reply only to people in the user's contacts (Gmail `restrictToContacts`, Graph
 * `externalAudience: contactsOnly`).
 */
export const AutoReply = z.object({
  enabled: z.boolean(),
  subject: z.string().max(AUTO_REPLY_SUBJECT_MAX).nullable(),
  message: z.string().max(AUTO_REPLY_MESSAGE_MAX),
  startAt: z.iso.datetime({ offset: true }).nullable(),
  endAt: z.iso.datetime({ offset: true }).nullable(),
  contactsOnly: z.boolean(),
});
export type AutoReply = z.infer<typeof AutoReply>;

/** What the provider's automatic replies support, so the screen shows only those fields. */
export const AutoReplySupport = z.object({
  subject: z.boolean(),
  contactsOnly: z.boolean(),
  /** A start without an end (or an end without a start). False on Graph. */
  openSchedule: z.boolean(),
});
export type AutoReplySupport = z.infer<typeof AutoReplySupport>;

/** `GET /v1/mail/mailboxes/:id/auto-reply`. */
export const AutoReplyResponse = z.object({ autoReply: AutoReply, supports: AutoReplySupport });
export type AutoReplyResponse = z.infer<typeof AutoReplyResponse>;

/** `mail.auto_reply.set`: replaces the mailbox's automatic replies; answers the provider's state. */
export const SetAutoReplyPayload = z
  .strictObject({ mailboxId: idSchema('mbx'), autoReply: AutoReply })
  .refine(
    ({ autoReply: { startAt, endAt } }) =>
      !startAt || !endAt || Date.parse(endAt) > Date.parse(startAt),
    { message: 'The end must be after the start', path: ['autoReply', 'endAt'] },
  );
export type SetAutoReplyPayload = z.infer<typeof SetAutoReplyPayload>;

// ---------------------------------------------------------------------------------------------
// Provider contacts

export const CONTACT_PHONE_TYPES = ['mobile', 'work', 'home', 'other'] as const;
export const ContactPhoneType = z.enum(CONTACT_PHONE_TYPES);
export type ContactPhoneType = z.infer<typeof ContactPhoneType>;

export const ContactPhone = z.object({
  number: z.string().trim().min(1).max(64),
  type: ContactPhoneType,
});
export type ContactPhone = z.infer<typeof ContactPhone>;

/** The editable fields of a provider contact. */
export const ContactFields = z.object({
  name: z.string().trim().max(200).nullable(),
  emails: z.array(z.email().max(320)).min(1).max(20),
  phones: z.array(ContactPhone).max(20),
  company: z.string().trim().max(200).nullable(),
  note: z.string().max(2000).nullable(),
});
export type ContactFields = z.infer<typeof ContactFields>;

/**
 * A contact in the user's own provider contacts (Google People `contacts`, Graph `/me/contacts`).
 * `id` is the provider's (a People resource name, a Graph contact id).
 */
export const ProviderContact = ContactFields.extend({ id: z.string().min(1).max(512) });
export type ProviderContact = z.infer<typeof ProviderContact>;

/** `GET /v1/mail/mailboxes/:id/contacts/lookup?address=`. */
export const ContactLookupQuery = z.object({ address: z.email().max(320).toLowerCase() });
export const ContactLookupResponse = z.object({ contact: ProviderContact.nullable() });
export type ContactLookupResponse = z.infer<typeof ContactLookupResponse>;

/**
 * `mail.contact.save`: creates a contact (`contactId` null) or updates one in the mailbox's
 * account. Answers the contact as the provider stored it.
 */
export const SaveContactPayload = z.strictObject({
  mailboxId: idSchema('mbx'),
  contactId: z.string().min(1).max(512).nullable(),
  contact: ContactFields,
});
export type SaveContactPayload = z.infer<typeof SaveContactPayload>;
export const SaveContactResult = z.object({ contact: ProviderContact });
export type SaveContactResult = z.infer<typeof SaveContactResult>;
