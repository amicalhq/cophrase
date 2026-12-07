// SPDX-License-Identifier: AGPL-3.0-only

// The message a draft sends: drafts' `outgoingDraft` (the outgoing HTML profile, signature and
// quote, attachments read through the blob service on demand, headers checked by the MIME
// builder), plus what only a send checks: at least one sendable recipient and the mailbox's
// per-message attachment limit. Problems that retrying cannot fix map to a `DraftFailureCode`
// (`permanentCode`): the draft fails and stays editable.
import {
  DEFAULT_MAX_MESSAGE_ATTACHMENT_BYTES,
  DRAFT_FAILURE_CODES,
  unsendableRecipients,
  type Address,
  type DraftFailureCode,
} from '@cophrase/contracts';
import type { Database } from '@cophrase/db';
import {
  HeaderValidationError,
  SendRefusedError,
  type OutgoingMessage,
} from '@cophrase/mail-providers';
import { DraftSaveRefused, MissingBlobError, outgoingDraft } from '../drafts/index.ts';
import type { MailboxRow } from '../mappers.ts';
import type { MailModuleOptions } from '../options.ts';
import type { DraftRow } from '../quote/load.ts';
import { OutgoingHtmlError } from '../quote/outgoing.ts';

/** A send that cannot succeed as the draft stands; `code` is what the user is told. */
export class DraftUnsendable extends Error {
  readonly code: DraftFailureCode;

  constructor(code: DraftFailureCode, message: string) {
    super(message);
    this.name = 'DraftUnsendable';
    this.code = code;
  }
}

/** Every recipient of the draft (To, Cc and Bcc). */
export function recipientsOf(draft: Pick<DraftRow, 'addresses'>): Address[] {
  const { to = [], cc = [], bcc = [] } = draft.addresses;
  return [...to, ...cc, ...bcc];
}

/**
 * Why the draft's recipients cannot be sent to, or null: none at all, or one that does not
 * parse (`unsendableRecipients`). Checked by `mail.draft.send` and again before every send.
 */
export function recipientProblem(draft: Pick<DraftRow, 'addresses'>): string | null {
  const all = recipientsOf(draft);
  if (all.length === 0) return 'No recipients';
  if (unsendableRecipients(all).length > 0) return 'A recipient address is not valid';
  return null;
}

export interface BuildDeps {
  options: MailModuleOptions;
  signal?: AbortSignal;
}

/**
 * The draft as an `OutgoingMessage` for `mailbox`'s adapter (structured for Graph, both raw
 * MIME forms otherwise). Throws `DraftUnsendable` when the draft cannot go out as it stands, and
 * drafts' build errors (`permanentCode` maps them).
 */
export async function buildDraftMessage(
  db: Database,
  deps: BuildDeps,
  draft: DraftRow,
  mailbox: Pick<MailboxRow, 'provider' | 'capabilities'>,
): Promise<OutgoingMessage> {
  const problem = recipientProblem(draft);
  if (problem) throw new DraftUnsendable('invalid_recipient', problem);
  // An iMIP part goes only in raw MIME (Gmail, SMTP); Graph's send refuses it.
  if (draft.icalEvent && mailbox.provider === 'microsoft') {
    throw new DraftUnsendable('send_not_allowed', 'This account cannot send a calendar reply');
  }
  const built = await outgoingDraft(db, deps.options, draft, {
    structured: mailbox.provider === 'microsoft',
  });
  const total = built.message.attachments.reduce((sum, a) => sum + a.size, 0);
  const limit = mailbox.capabilities.maxAttachmentBytes ?? DEFAULT_MAX_MESSAGE_ATTACHMENT_BYTES;
  if (total > limit) throw new DraftUnsendable('too_large', 'Attachments exceed the limit');
  return built.message;
}

const isFailureCode = (code: string): code is DraftFailureCode =>
  (DRAFT_FAILURE_CODES as readonly string[]).includes(code);

/** The failure code for an error thrown while building, saving or sending, when it is permanent. */
export function permanentCode(error: unknown): DraftFailureCode | null {
  if (error instanceof DraftUnsendable) return error.code;
  if (error instanceof SendRefusedError) return error.reason;
  if (error instanceof DraftSaveRefused) return isFailureCode(error.code) ? error.code : 'provider';
  // The bytes are gone, or the HTML cannot be cleaned (no sanitizer, over its caps, no From).
  if (error instanceof MissingBlobError || error instanceof OutgoingHtmlError) return 'provider';
  // A header (or an iMIP part) the MIME builder refuses: retrying the same draft cannot fix it,
  // so it fails at once and can be discarded instead of staying in Outbox as `sending`.
  if (error instanceof HeaderValidationError) {
    return /^(to|cc|bcc)\b/.test(error.field) ? 'invalid_recipient' : 'provider';
  }
  return null;
}
