// SPDX-License-Identifier: Apache-2.0

// Compose contracts: drafts, sending, signatures, templates, send-as identities, contact
// suggestions and chunked uploads.
//
// Drafts are local rows synced outward. The `draft` feed row carries metadata only; the body
// comes from `GET /v1/mail/drafts/:id` and the quoted original from
// `GET /v1/mail/drafts/:id/quote`. Parent and quoted messages are referenced by provider
// identity (`ProviderMessageRef`), never by local ids, so a restored draft still resolves them.
import { idSchema } from '@cophrase/ids';
import { z } from 'zod';
import { Address } from './mail.ts';

export const COMPOSE_ENTITIES = {
  /** Scope `user`. */
  draft: 'draft',
  /** Scope `user`. */
  signature: 'signature',
  /** Scope `user` (private) or `organization` (shared, networked server). */
  template: 'template',
  /** Scope `mailbox`. */
  sendAsAlias: 'send_as_alias',
} as const;

export const COMPOSE_COMMANDS = {
  createDraft: 'mail.draft.create',
  /** Needs `expectedRevision`; a stale one is rejected `revision_mismatch` with the current row. */
  saveDraft: 'mail.draft.save',
  discardDraft: 'mail.draft.discard',
  sendDraft: 'mail.draft.send',
  unsendDraft: 'mail.draft.unsend',
  createSignature: 'mail.signature.create',
  updateSignature: 'mail.signature.update',
  deleteSignature: 'mail.signature.delete',
  createTemplate: 'mail.template.create',
  updateTemplate: 'mail.template.update',
  deleteTemplate: 'mail.template.delete',
  /** User-defined identities (IMAP); provider aliases are refreshed from the provider. */
  createAlias: 'mail.send_as_alias.create',
  updateAlias: 'mail.send_as_alias.update',
  deleteAlias: 'mail.send_as_alias.delete',
  /** "Remove from suggestions" (and its undo). */
  setContactHidden: 'mail.contact.set_hidden',
  /** Creates or edits a contact in the mailbox's provider contacts. */
  saveContact: 'mail.contact.save',
} as const;

// ---------------------------------------------------------------------------------------------
// Shared shapes

/** At most this many recipients (To, Cc and Bcc together) per message. */
export const MAX_RECIPIENTS = 500;
/** Per-file upload limit; per message the mailbox's `capabilities.maxAttachmentBytes` applies. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** Default per-message limit when a mailbox reports none. */
export const DEFAULT_MAX_MESSAGE_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/** No line breaks or other control characters (header injection). */
const HeaderText = (max: number, min = 0) =>
  z
    .string()
    .min(min)
    .max(max)
    // eslint-disable-next-line no-control-regex
    .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), 'Control characters are not allowed');

/**
 * A recipient or sender as the user enters it (command inputs): a parsed address and an optional
 * display name. Feed rows use the lenient `Address` instead: drafts adopted from a provider and
 * replies to odd headers may hold addresses that do not parse, and one such row must never break
 * a client's collection. The send pipeline checks recipients with `unsendableRecipients`.
 */
export const ComposeAddress = z.object({
  name: HeaderText(200).optional(),
  email: z.email().max(320),
});
export type ComposeAddress = z.infer<typeof ComposeAddress>;

const SendableAddress = z.object({
  name: HeaderText(Number.MAX_SAFE_INTEGER).optional(),
  email: ComposeAddress.shape.email,
});

/**
 * Recipients a send must refuse (`invalid_recipient`): an address that does not parse, or a
 * display name with control characters. Long names are fine (the MIME builder encodes them).
 */
export function unsendableRecipients(addresses: readonly Address[]): Address[] {
  return addresses.filter((address) => !SendableAddress.safeParse(address).success);
}

const Recipients = z.array(ComposeAddress).max(MAX_RECIPIENTS);

/**
 * A message identified the way the provider identifies it (stable across a local rebuild):
 * Gmail message and thread IDs, the Graph immutable ID and `conversationId`, or the IMAP
 * Message-ID and its thread root key.
 */
export const ProviderMessageRef = z.object({
  mailboxId: idSchema('mbx'),
  providerMessageId: z.string().min(1).max(1000),
  providerThreadId: z.string().min(1).max(1000),
});
export type ProviderMessageRef = z.infer<typeof ProviderMessageRef>;

/** Content-ID without angle brackets, as referenced by `cid:` in HTML. */
export const ContentId = z
  .string()
  .min(1)
  .max(250)
  .regex(/^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~.@]+$/, 'Invalid Content-ID');

/**
 * A file the user attaches to a draft, signature or template (command inputs): bytes in an owned
 * blob. Feed rows use the lenient `StoredAttachment`: a forwarded original may be unnamed, oddly
 * typed or larger than an upload may be.
 */
export const DraftAttachment = z.object({
  blobId: idSchema('blb'),
  filename: HeaderText(255, 1),
  mimeType: z
    .string()
    .max(255)
    .regex(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i, 'Invalid MIME type'),
  size: z.number().int().nonnegative().max(MAX_ATTACHMENT_BYTES),
  /** Shown in the body (referenced as `cid:<contentId>`); otherwise a regular attachment. */
  inline: z.boolean(),
  contentId: ContentId.nullable(),
});
export type DraftAttachment = z.infer<typeof DraftAttachment>;

/** An attachment as stored and served in feed rows and draft detail (lenient). */
export const StoredAttachment = z.object({
  blobId: idSchema('blb'),
  filename: z.string(),
  mimeType: z.string(),
  size: z.number().int().nonnegative(),
  inline: z.boolean(),
  contentId: z.string().nullable(),
});
export type StoredAttachment = z.infer<typeof StoredAttachment>;

/** Inline images must sniff as one of these (no SVG). */
export const INLINE_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

/**
 * Editor content: Tiptap JSON (for re-editing) plus the client's email-safe HTML and plain text.
 * The server never trusts `html`: every send and provider push re-sanitizes it with the outgoing
 * profile and derives `text/plain` itself.
 */
export const ComposeBody = z.object({
  /** Tiptap document JSON; null for adopted provider drafts never opened in the editor. */
  doc: z.record(z.string(), z.unknown()).nullable(),
  html: z.string().max(5_000_000),
  text: z.string().max(5_000_000),
});
export type ComposeBody = z.infer<typeof ComposeBody>;

// ---------------------------------------------------------------------------------------------
// Drafts

export const DRAFT_KINDS = ['new', 'reply', 'reply_all', 'forward'] as const;
export const DraftKind = z.enum(DRAFT_KINDS);
export type DraftKind = z.infer<typeof DraftKind>;

/**
 * `editing` → `queued` (send pressed: undo window or scheduled) → `sending` (claimed by the
 * send job, provider call in flight) → `sent`, or `failed` (kept for editing).
 */
export const DRAFT_STATES = ['editing', 'queued', 'sending', 'sent', 'failed'] as const;
export const DraftState = z.enum(DRAFT_STATES);
export type DraftState = z.infer<typeof DraftState>;

/**
 * Why a draft is `failed`. Safe to show; never a provider message.
 * - `outcome_unknown`: the provider may have sent it ("May have been sent: Send again / Discard").
 * - `overdue`: a scheduled send more than an hour late is held for the user (send now,
 *   reschedule or edit).
 */
export const DRAFT_FAILURE_CODES = [
  'outcome_unknown',
  'overdue',
  'invalid_recipient',
  'too_large',
  'sending_limit',
  'send_not_allowed',
  'identity_refused',
  'provider',
] as const;
export const DraftFailureCode = z.enum(DRAFT_FAILURE_CODES);
export type DraftFailureCode = z.infer<typeof DraftFailureCode>;

/**
 * Provider sync of the draft: `pending` until the latest revision is pushed, `synced` after,
 * `local_only` when the mailbox keeps no provider drafts or the provider copy was deleted while
 * the local row had unpushed edits.
 */
export const DraftProviderSync = z.enum(['pending', 'synced', 'local_only']);
export type DraftProviderSync = z.infer<typeof DraftProviderSync>;

/** Who produced a draft's content: the user, an AI run, a template, or a provider (adopted). */
export const DraftCreatedBy = z.enum(['user', 'ai', 'template', 'provider']);
export type DraftCreatedBy = z.infer<typeof DraftCreatedBy>;

export const QuoteMode = z.enum(['collapsed', 'omitted']);
export type QuoteMode = z.infer<typeof QuoteMode>;

/** The `draft` entity (feed row: metadata only, no body). */
export const Draft = z.object({
  id: idSchema('drf'),
  userId: idSchema('usr'),
  mailboxId: idSchema('mbx'),
  kind: DraftKind,
  createdBy: DraftCreatedBy,
  /** The send-as identity; null sends as the mailbox's primary address. */
  aliasId: idSchema('sas').nullable(),
  from: Address.nullable(),
  to: z.array(Address),
  cc: z.array(Address),
  bcc: z.array(Address),
  subject: z.string(),
  snippet: z.string(),
  /** Replies: the message replied to. Forwards: the message forwarded. */
  parent: ProviderMessageRef.nullable(),
  /** The quoted original (a reference, never editor content) and how it shows. */
  quote: z.object({ ref: ProviderMessageRef, mode: QuoteMode }).nullable(),
  /** The local thread the parent resolves to now; null for new mail or while unresolved. */
  threadId: idSchema('thr').nullable(),
  signatureId: idSchema('sig').nullable(),
  attachments: z.array(StoredAttachment),
  state: DraftState,
  /** When the queued send goes out (end of the undo window, or the scheduled time). */
  sendAt: z.string().nullable(),
  /** Queued by "Send later" (not the undo window). */
  scheduled: z.boolean(),
  /** Follow-up reminder to set on the thread once sent. */
  remindAt: z.string().nullable(),
  failure: z.object({ code: DraftFailureCode, at: z.string() }).nullable(),
  sentAt: z.string().nullable(),
  providerSync: DraftProviderSync,
  /**
   * Shown once on the draft: `provider_copy` (this is the provider's edited version, kept beside
   * the local one), `deleted_at_provider` (the provider copy is gone; this one stays local) or
   * `save_refused` (the provider refused the latest version, `noticeCode` says why; it stays
   * local until the next save). Cleared by the next save.
   */
  notice: z.enum(['provider_copy', 'deleted_at_provider', 'save_refused']).nullable(),
  /** With `save_refused`: `too_large`, `invalid_header`, `missing_blob`, ... (safe to show). */
  noticeCode: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  revision: z.number().int().nonnegative(),
  /**
   * The revision of the last content change. `mail.draft.save` is rejected as stale only when
   * its `expectedRevision` is below this (bookkeeping revisions never conflict).
   */
  editedRevision: z.number().int().nonnegative(),
});
export type Draft = z.infer<typeof Draft>;

/** A body as stored (adopted provider drafts are not bound by the editor's input limits). */
export const StoredBody = z.object({
  doc: z.record(z.string(), z.unknown()).nullable(),
  html: z.string(),
  text: z.string(),
});

/** `GET /v1/mail/drafts/:id`. */
export const DraftDetail = z.object({ draft: Draft, body: StoredBody });
export type DraftDetail = z.infer<typeof DraftDetail>;

/**
 * `GET /v1/mail/drafts/:id/quote`: the quoted original sanitized for display (remote images
 * blocked by the sender's policy), shown read-only; it is appended at send time.
 */
export const DraftQuote = z.object({
  /** "On <date>, <name> wrote:" (forwards: the forwarded-message header block). */
  attribution: z.string(),
  html: z.string().nullable(),
  text: z.string().nullable(),
  remoteImages: z.number().int().nonnegative(),
});
export type DraftQuote = z.infer<typeof DraftQuote>;

/**
 * `mail.draft.create`. The server computes recipients, subject, From, threading headers and the
 * quote for replies and forwards (and copies a forward's attachments into owned blobs).
 * Result: `DraftDetail`.
 */
export const CreateDraftPayload = z
  .strictObject({
    id: idSchema('drf'),
    kind: DraftKind,
    /**
     * The mailbox to send from. Default for new mail: the user's first. Replies and forwards:
     * the mailbox of the address the parent was sent to (`replyFromIdentity`), else the
     * parent's.
     */
    mailboxId: idSchema('mbx').optional(),
    /** Replies and forwards: the message replied to or forwarded. */
    parentMessageId: idSchema('msg').optional(),
    aliasId: idSchema('sas').optional(),
    templateId: idSchema('tpl').optional(),
    /** New mail: initial recipients ("Write to <contact>"). */
    to: Recipients.optional(),
  })
  .refine(
    (value) => (value.kind === 'new') === (value.parentMessageId === undefined),
    'Replies and forwards need parentMessageId; new mail takes none',
  );
export type CreateDraftPayload = z.infer<typeof CreateDraftPayload>;

/**
 * An address the user can send from: a mailbox's send-as identity, or (`aliasId` null) its
 * primary address when no identity row stands for it.
 */
export interface FromIdentity {
  mailboxId: string;
  aliasId: string | null;
  address: string;
  isPrimary: boolean;
}

/**
 * The default From of a reply or forward: the user's address the parent was sent to (To or Cc,
 * Bcc only when neither matches), else null (the parent's mailbox then picks its default). The
 * parent's own mailbox wins over another account's, and within a mailbox an alias wins over the
 * primary address (mail to `sales@` is answered as `sales@`). `identities` are in mailbox order: among other accounts,
 * the first mailbox the parent was sent to wins.
 */
export function replyFromIdentity<T extends FromIdentity>(
  parent: { to: readonly Address[]; cc: readonly Address[]; bcc?: readonly Address[] },
  parentMailboxId: string,
  identities: readonly T[],
): T | null {
  const pick = (list: readonly Address[]): T | null => {
    const addressed = new Set(list.map((a) => a.email.trim().toLowerCase()));
    const matches = identities.filter((identity) =>
      addressed.has(identity.address.trim().toLowerCase()),
    );
    const best = (mailboxId: string | undefined) => {
      const inMailbox = matches.filter((identity) => identity.mailboxId === mailboxId);
      return inMailbox.find((identity) => !identity.isPrimary) ?? inMailbox[0] ?? null;
    };
    return best(parentMailboxId) ?? best(matches[0]?.mailboxId);
  };
  // Bcc only as a fallback: an address in To or Cc is the one the sender wrote to openly.
  return pick([...parent.to, ...parent.cc]) ?? pick(parent.bcc ?? []);
}

/**
 * Fields a save may change; omitted fields keep their value. `mailboxId` moves the draft to
 * another of the user's mailboxes (From switched to another account's address); `aliasId` then
 * names an identity of that mailbox (null: its primary address; omitted: its default). The
 * draft keeps its id, content and attachments. Its provider copy in the old mailbox is deleted
 * only once the new mailbox holds the draft (or it was sent, discarded or kept local), so a
 * failed step never leaves two provider drafts behind for good.
 */
export const DraftPatch = z
  .strictObject({
    mailboxId: idSchema('mbx'),
    aliasId: idSchema('sas').nullable(),
    to: Recipients,
    cc: Recipients,
    bcc: Recipients,
    subject: HeaderText(1000),
    body: ComposeBody,
    attachments: z.array(DraftAttachment).max(100),
    signatureId: idSchema('sig').nullable(),
    quoteMode: QuoteMode,
  })
  .partial();
export type DraftPatch = z.infer<typeof DraftPatch>;

/**
 * `mail.draft.save` with `expectedRevision`. Saving a queued draft unsends it first; saving a
 * failed draft returns it to `editing` with its failure cleared. `push: 'now'` (the composer
 * closed) pushes to the provider at once in the priority lane instead of after the debounce.
 * Result: `Draft`.
 */
export const SaveDraftPayload = z.strictObject({
  id: idSchema('drf'),
  patch: DraftPatch,
  push: z.literal('now').optional(),
});
export type SaveDraftPayload = z.infer<typeof SaveDraftPayload>;

/** `mail.draft.discard`: deletes the draft locally and at the provider. Result: `{ id }`. */
export const DiscardDraftPayload = z.strictObject({ id: idSchema('drf') });

/**
 * `mail.draft.send`: queues the draft. Without `sendAt` it goes after the undo delay
 * (`compose.undoSendSeconds`); with it, at that time (scheduled send). Recipients that do not
 * parse (`unsendableRecipients`) or none at all refuse the send with `invalid_recipient`.
 */
/** At most this many keys in a send's `options`. */
export const SEND_OPTIONS_MAX_KEYS = 32;
/** At most this many bytes of a send's `options` as JSON (UTF-8). */
export const SEND_OPTIONS_MAX_BYTES = 4096;

const hasNul = (value: unknown): boolean =>
  typeof value === 'string'
    ? value.includes('\u0000')
    : Array.isArray(value)
      ? value.some(hasNul)
      : value !== null && typeof value === 'object'
        ? Object.entries(value).some(([key, inner]) => key.includes('\u0000') || hasNul(inner))
        : false;

/**
 * A send's `options`: JSON values by key, at most `SEND_OPTIONS_MAX_KEYS` keys and
 * `SEND_OPTIONS_MAX_BYTES` bytes as JSON, with no NUL character in any key or string.
 */
export const SendOptions = z
  .record(z.string().min(1).max(64), z.json())
  .refine((options) => Object.keys(options).length <= SEND_OPTIONS_MAX_KEYS, {
    message: `At most ${SEND_OPTIONS_MAX_KEYS} options`,
  })
  .refine(
    (options) => new TextEncoder().encode(JSON.stringify(options)).length <= SEND_OPTIONS_MAX_BYTES,
    { message: `Options over ${SEND_OPTIONS_MAX_BYTES} bytes` },
  )
  .refine((options) => !hasNul(options), { message: 'Options must not contain NUL characters' });
export type SendOptions = z.infer<typeof SendOptions>;

export const SendDraftPayload = z.strictObject({
  id: idSchema('drf'),
  sendAt: z.iso.datetime({ offset: true }).optional(),
  /** Return the thread to the Inbox at this time unless someone replies first. */
  remind: z.strictObject({ at: z.iso.datetime({ offset: true }) }).optional(),
  /**
   * Extra options of this send, by key. The server stores them with the queued draft and hands
   * them to the hooks of this send on every path (the checks when it is queued, undo, and when
   * it is sent, also later or after retries); each reads the keys it knows and ignores the rest.
   * Values must be JSON and must not be secrets: they are stored with the draft, and a queued
   * send's payload can be stored as text on the device.
   */
  options: SendOptions.optional(),
});
export type SendDraftPayload = z.infer<typeof SendDraftPayload>;

export const SendDraftResult = z.object({
  draftId: idSchema('drf'),
  state: z.literal('queued'),
  sendAt: z.string(),
  scheduled: z.boolean(),
});
export type SendDraftResult = z.infer<typeof SendDraftResult>;

/** `mail.draft.unsend`: succeeds only while the draft is still `queued`. */
export const UnsendDraftPayload = z.strictObject({ id: idSchema('drf') });
export const UnsendDraftResult = z.discriminatedUnion('outcome', [
  /** Back to `editing`; nothing reached the provider. */
  z.object({ outcome: z.literal('unsent'), draft: Draft }),
  /** Already claimed by the send job (or sent, failed, discarded). */
  z.object({ outcome: z.literal('too_late'), state: DraftState.nullable() }),
]);
export type UnsendDraftResult = z.infer<typeof UnsendDraftResult>;

// ---------------------------------------------------------------------------------------------
// Signatures, templates and identities

/** The `signature` entity. Provider signatures (Gmail send-as) are read-only. */
export const Signature = z.object({
  id: idSchema('sig'),
  userId: idSchema('usr'),
  name: z.string(),
  source: z.enum(['user', 'provider']),
  /** Provider signatures: the alias they were imported from. */
  aliasId: idSchema('sas').nullable(),
  doc: z.record(z.string(), z.unknown()).nullable(),
  html: z.string(),
  /** Inline images (`inline: true`, referenced by `cid:`). */
  attachments: z.array(StoredAttachment),
  revision: z.number().int().nonnegative(),
});
export type Signature = z.infer<typeof Signature>;

const SignatureFields = {
  name: z.string().min(1).max(120),
  body: ComposeBody,
  attachments: z.array(DraftAttachment).max(20),
};
export const CreateSignaturePayload = z.strictObject({
  id: idSchema('sig'),
  ...SignatureFields,
  attachments: SignatureFields.attachments.optional(),
});
export const UpdateSignaturePayload = z.strictObject({
  id: idSchema('sig'),
  name: SignatureFields.name.optional(),
  body: SignatureFields.body.optional(),
  attachments: SignatureFields.attachments.optional(),
});
export const DeleteSignaturePayload = z.strictObject({ id: idSchema('sig') });

/** Variables a template may use; values are HTML-escaped at substitution. */
export const TEMPLATE_VARIABLES = [
  'recipient.first_name',
  'recipient.name',
  'sender.first_name',
] as const;
export type TemplateVariable = (typeof TEMPLATE_VARIABLES)[number];

const VARIABLE_PATTERN = /\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g;

/**
 * The `{{variable}}` names used in a template's text, in order of first use, split into known
 * ones and unknown ones (unknown and unresolved variables are highlighted and block sending).
 */
export function templateVariables(text: string): {
  known: TemplateVariable[];
  unknown: string[];
} {
  const known: TemplateVariable[] = [];
  const unknown: string[] = [];
  for (const match of text.matchAll(VARIABLE_PATTERN)) {
    const name = match[1]!;
    if ((TEMPLATE_VARIABLES as readonly string[]).includes(name)) {
      if (!known.includes(name as TemplateVariable)) known.push(name as TemplateVariable);
    } else if (!unknown.includes(name)) {
      unknown.push(name);
    }
  }
  return { known, unknown };
}

/** The `template` entity. */
export const Template = z.object({
  id: idSchema('tpl'),
  /** The author. */
  userId: idSchema('usr'),
  /** `organization`: shared with the organization (the `templateSharing` capability). */
  visibility: z.enum(['private', 'organization']),
  name: z.string(),
  subject: z.string(),
  doc: z.record(z.string(), z.unknown()).nullable(),
  html: z.string(),
  attachments: z.array(StoredAttachment),
  revision: z.number().int().nonnegative(),
});
export type Template = z.infer<typeof Template>;

const TemplateFields = {
  name: z.string().min(1).max(120),
  subject: HeaderText(1000),
  body: ComposeBody,
  attachments: z.array(DraftAttachment).max(50),
  visibility: z.enum(['private', 'organization']),
};
export const CreateTemplatePayload = z.strictObject({
  id: idSchema('tpl'),
  name: TemplateFields.name,
  subject: TemplateFields.subject.optional(),
  body: TemplateFields.body,
  attachments: TemplateFields.attachments.optional(),
  visibility: TemplateFields.visibility.optional(),
});
export const UpdateTemplatePayload = z.strictObject({
  id: idSchema('tpl'),
  name: TemplateFields.name.optional(),
  subject: TemplateFields.subject.optional(),
  body: TemplateFields.body.optional(),
  attachments: TemplateFields.attachments.optional(),
  visibility: TemplateFields.visibility.optional(),
});
export const DeleteTemplatePayload = z.strictObject({ id: idSchema('tpl') });

/** The `send_as_alias` entity: an address a mailbox can send as. */
export const SendAsAlias = z.object({
  id: idSchema('sas'),
  mailboxId: idSchema('mbx'),
  address: z.string(),
  displayName: z.string().nullable(),
  replyTo: z.string().nullable(),
  isPrimary: z.boolean(),
  /** The provider's (or user's) default identity for the mailbox. */
  isDefault: z.boolean(),
  /** Provider aliases are listed only once verified; user identities are unverified until used. */
  verified: z.boolean(),
  /** `provider`: refreshed from the provider (Gmail send-as, Graph primary); `user`: IMAP identity. */
  source: z.enum(['provider', 'user']),
  defaultSignatureId: idSchema('sig').nullable(),
  revision: z.number().int().nonnegative(),
});
export type SendAsAlias = z.infer<typeof SendAsAlias>;

export const CreateAliasPayload = z.strictObject({
  id: idSchema('sas'),
  mailboxId: idSchema('mbx'),
  address: z.email().max(320),
  displayName: HeaderText(200).nullable().optional(),
  replyTo: z.email().max(320).nullable().optional(),
});
/** Provider aliases accept only `defaultSignatureId`; user identities accept every field. */
export const UpdateAliasPayload = z.strictObject({
  id: idSchema('sas'),
  displayName: HeaderText(200).nullable().optional(),
  replyTo: z.email().max(320).nullable().optional(),
  defaultSignatureId: idSchema('sig').nullable().optional(),
});
/** User identities only. */
export const DeleteAliasPayload = z.strictObject({ id: idSchema('sas') });

// ---------------------------------------------------------------------------------------------
// Contacts

/** `GET /v1/mail/contacts/suggest?q=&limit=`: sent-to addresses rank above received-only ones. */
export const ContactSuggestQuery = z.object({
  q: z.string().max(320).default(''),
  limit: z.coerce.number().int().min(1).max(50).default(8),
});
export const ContactSuggestion = z.object({
  address: z.string(),
  /** Last seen display name (sender-controlled; escape when shown or substituted). */
  name: z.string().nullable(),
  sentCount: z.number().int().nonnegative(),
  receivedCount: z.number().int().nonnegative(),
  lastContactedAt: z.string().nullable(),
});
export type ContactSuggestion = z.infer<typeof ContactSuggestion>;
export const ContactSuggestResponse = z.object({ suggestions: z.array(ContactSuggestion) });
export type ContactSuggestResponse = z.infer<typeof ContactSuggestResponse>;

/** `mail.contact.set_hidden`: hides an address from suggestions (or shows it again). */
export const SetContactHiddenPayload = z.strictObject({
  address: z.email().max(320).toLowerCase(),
  hidden: z.boolean(),
});

// ---------------------------------------------------------------------------------------------
// Uploads: chunked, so they work over HTTP and the desktop MessagePort channel alike.

/** Bytes per part (the last part may be shorter). */
export const UPLOAD_PART_BYTES = 4 * 1024 * 1024;
/** Unfinished uploads a user may hold at once; they expire after `UPLOAD_EXPIRY_MS`. */
export const MAX_PENDING_UPLOAD_BYTES = 200 * 1024 * 1024;
export const UPLOAD_EXPIRY_MS = 24 * 3_600_000;

/** `POST /v1/uploads`. The client picks the id, so a retried create is idempotent. */
export const CreateUploadRequest = z.object({
  id: idSchema('upl'),
  filename: DraftAttachment.shape.filename,
  mimeType: DraftAttachment.shape.mimeType,
  size: z.number().int().positive().max(MAX_ATTACHMENT_BYTES),
  /** Lowercase hex sha256 of the whole file, checked on complete. */
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type CreateUploadRequest = z.infer<typeof CreateUploadRequest>;
export const CreateUploadResponse = z.object({
  id: idSchema('upl'),
  partSize: z.number().int().positive(),
  parts: z.number().int().positive(),
  expiresAt: z.string(),
});
export type CreateUploadResponse = z.infer<typeof CreateUploadResponse>;

/**
 * `PUT /v1/uploads/:id/parts/:n` (n from 0) with the part's raw bytes as the body. Re-sending a
 * part replaces it.
 */
export const UploadPartResponse = z.object({ part: z.number().int().nonnegative() });

/** `POST /v1/uploads/:id/complete`: verifies the size and sha256, sniffs the type. */
export const CompleteUploadResponse = z.object({
  blobId: idSchema('blb'),
  size: z.number().int().nonnegative(),
  /** The sniffed type where it differs from the declared one (inline images must sniff). */
  mimeType: z.string(),
  /** Usable as an inline image (PNG, JPEG, GIF or WebP by content). */
  inlineImage: z.boolean(),
});
export type CompleteUploadResponse = z.infer<typeof CompleteUploadResponse>;
