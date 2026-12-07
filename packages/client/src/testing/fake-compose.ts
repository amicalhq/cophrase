// SPDX-License-Identifier: AGPL-3.0-only

// Compose for the fake server: drafts (create, save with revision checks, discard), send and
// unsend with the undo window, the draft and quote routes, and chunked uploads. Enough for
// clients to build against the contracts; not a reference implementation. Nothing is sent:
// tests move queued drafts on with `deliverDue` and fail them with `failSend`.
import {
  COMPOSE_COMMANDS,
  COMPOSE_ENTITIES,
  CreateDraftPayload,
  CreateUploadRequest,
  DiscardDraftPayload,
  SaveDraftPayload,
  SendDraftPayload,
  UPLOAD_EXPIRY_MS,
  UPLOAD_PART_BYTES,
  UnsendDraftPayload,
  defaultUserSetting,
  replyFromIdentity,
  unsendableRecipients,
  type CommandResponse,
  type CompleteUploadResponse,
  type ComposeAddress,
  type ComposeBody,
  type Draft,
  type DraftDetail,
  type DraftFailureCode,
  type DraftQuote,
  type ErrorCode,
  type FromIdentity,
  type Message,
  type NotificationData,
  type ScopeType,
  type SendAsAlias,
  type SendDraftResult,
  type TransportResponse,
  type UnsendDraftResult,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';

export interface ComposeHost {
  organizationId: Id<'org'>;
  userId: Id<'usr'>;
  append(change: {
    scopeType: ScopeType;
    scopeId: string;
    entity: string;
    entityId: string;
    op: 'upsert' | 'delete';
    revision: number;
    data?: unknown;
    commandId?: Id<'cmd'>;
  }): string;
  notify?(data: NotificationData): void;
  /** Mailboxes the user can send from, in order (the first is the default). */
  mailboxes(): {
    id: Id<'mbx'>;
    address: string;
    displayName: string | null;
    /** `capabilities.send`; false refuses a send as the server does. */
    send?: boolean | undefined;
  }[];
  /** A message the client has read (replies and forwards). */
  message?(id: Id<'msg'>): Message | undefined;
  /** Send-as identities of every mailbox (From across accounts). */
  aliases?(): SendAsAlias[];
  /** The stored `compose` setting value, when the host keeps settings. */
  setting?(key: 'compose'): unknown;
  clock(): number;
}

/**
 * A draft row as the fake serves it. `editedRevision` moves only with content edits; bookkeeping
 * bumps (a provider save, send state) leave it alone, and a save is refused only when its
 * `expectedRevision` is older than it (an edit made elsewhere).
 */
type FakeDraft = Draft;

interface StoredDraft {
  draft: FakeDraft;
  body: ComposeBody;
}

/** Patch fields that change content (anything but a push). */
const CONTENT_FIELDS = [
  'mailboxId',
  'aliasId',
  'to',
  'cc',
  'bcc',
  'subject',
  'body',
  'attachments',
  'signatureId',
  'quoteMode',
] as const;

interface PendingUpload {
  request: CreateUploadRequest;
  parts: Map<number, Uint8Array>;
  expiresAt: number;
  blobId?: Id<'blb'>;
}

type Respond = (status: number, body: unknown) => TransportResponse;

const EMPTY_BODY: ComposeBody = { doc: null, html: '', text: '' };

/** The From of an identity, or of the mailbox's primary address. */
function fakeFrom(
  mailbox: { address: string; displayName: string | null },
  alias: SendAsAlias | undefined,
): { email: string; name?: string } {
  const name = alias ? (alias.displayName ?? mailbox.displayName) : mailbox.displayName;
  return { email: alias?.address ?? mailbox.address, ...(name ? { name } : {}) };
}

/** `Re:`/`Fwd:` without stacking. */
function prefixed(prefix: 'Re:' | 'Fwd:', subject: string): string {
  const pattern = prefix === 'Re:' ? /^re:/i : /^fwd?:/i;
  return pattern.test(subject.trim()) ? subject : `${prefix} ${subject}`;
}

function bytesOf(body: unknown): Uint8Array | null {
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (Array.isArray(body) && body.every((value) => typeof value === 'number'))
    return Uint8Array.from(body);
  return null;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function sniff(bytes: Uint8Array): string | null {
  const starts = (...values: number[]) => values.every((value, i) => bytes[i] === value);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return 'image/png';
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (starts(0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45) return 'image/webp';
  return null;
}

export class FakeCompose {
  readonly #host: ComposeHost;
  readonly #drafts = new Map<Id<'drf'>, StoredDraft>();
  #beforeNextSend: (() => void) | null = null;
  readonly #uploads = new Map<Id<'upl'>, PendingUpload>();
  /** Completed uploads' bytes by blob id. */
  readonly blobs = new Map<Id<'blb'>, { bytes: Uint8Array; mimeType: string }>();
  readonly #blobBySha = new Map<string, Id<'blb'>>();

  constructor(host: ComposeHost) {
    this.#host = host;
  }

  get drafts(): FakeDraft[] {
    return [...this.#drafts.values()].map((stored) => stored.draft);
  }

  draft(id: Id<'drf'>): (DraftDetail & { draft: FakeDraft }) | undefined {
    return this.#drafts.get(id);
  }

  /**
   * Makes `id` what a draft adopted from the provider is once loaded: stored HTML, no editor
   * document, and `files` as its attachments.
   */
  adoptContent(
    id: Id<'drf'>,
    content: { subject: string; html: string; text: string },
    files: { filename: string; mimeType: string; bytes: Uint8Array; contentId: string | null }[],
  ): void {
    const stored = this.#drafts.get(id)!;
    const attachments = files.map((file) => {
      const blobId = newId('blb');
      this.blobs.set(blobId, { bytes: file.bytes, mimeType: file.mimeType });
      return {
        blobId,
        filename: file.filename,
        mimeType: file.mimeType,
        size: file.bytes.byteLength,
        inline: file.contentId !== null,
        contentId: file.contentId,
      };
    });
    this.#put(
      {
        ...stored.draft,
        subject: content.subject,
        attachments,
        revision: stored.draft.revision + 1,
        editedRevision: stored.draft.revision + 1,
      },
      { doc: null, html: content.html, text: content.text },
    );
  }

  snapshotRows(entity: string, scopeType: string, scopeId: string) {
    if (entity !== COMPOSE_ENTITIES.draft) return undefined;
    if (scopeType !== 'user' || scopeId !== this.#host.userId) return [];
    return this.drafts.map((draft) => ({
      entityId: draft.id,
      revision: draft.revision,
      data: draft,
    }));
  }

  #now(): string {
    return new Date(this.#host.clock()).toISOString();
  }

  /** Every address the user can send from, in mailbox order (the reply rule's input). */
  #identities(): FromIdentity[] {
    const aliases = this.#host.aliases?.() ?? [];
    return this.#host.mailboxes().flatMap((box): FromIdentity[] => {
      const own = aliases.filter((alias) => alias.mailboxId === box.id);
      return own.length > 0
        ? own.map((alias) => ({
            mailboxId: box.id,
            aliasId: alias.id,
            address: alias.address,
            isPrimary: alias.isPrimary,
          }))
        : [{ mailboxId: box.id, aliasId: null, address: box.address, isPrimary: true }];
    });
  }

  #put(draft: FakeDraft, body: ComposeBody, commandId?: Id<'cmd'>): string {
    this.#drafts.set(draft.id, { draft, body });
    return this.#host.append({
      scopeType: 'user',
      scopeId: this.#host.userId,
      entity: COMPOSE_ENTITIES.draft,
      entityId: draft.id,
      op: 'upsert',
      revision: draft.revision,
      data: draft,
      ...(commandId ? { commandId } : {}),
    });
  }

  #update(
    id: Id<'drf'>,
    patch: Partial<Draft>,
    commandId?: Id<'cmd'>,
    body?: ComposeBody,
    edited = false,
  ) {
    const stored = this.#drafts.get(id)!;
    const revision = stored.draft.revision + 1;
    const draft: FakeDraft = {
      ...stored.draft,
      ...patch,
      revision,
      editedRevision: edited ? revision : stored.draft.editedRevision,
      updatedAt: this.#now(),
    };
    return { seq: this.#put(draft, body ?? stored.body, commandId), draft };
  }

  // ---- Test controls -------------------------------------------------------------------------

  /** Another client (or the provider) edits the draft's content. */
  /** Runs once when the next send reaches the server, before it is checked: a late edit elsewhere. */
  beforeNextSend(run: () => void): void {
    this.#beforeNextSend = run;
  }

  editElsewhere(
    id: Id<'drf'>,
    patch: { subject?: string; text?: string; to?: ComposeAddress[] },
  ): FakeDraft {
    const stored = this.#drafts.get(id);
    if (!stored) throw new Error(`No draft ${id}`);
    const body: ComposeBody =
      patch.text !== undefined
        ? {
            doc: {
              type: 'doc',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: patch.text }] }],
            },
            html: `<p>${patch.text.replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`)}</p>`,
            text: patch.text,
          }
        : stored.body;
    return this.#update(
      id,
      {
        ...(patch.subject !== undefined ? { subject: patch.subject } : {}),
        ...(patch.to ? { to: patch.to } : {}),
        snippet: body.text.slice(0, 200),
      },
      undefined,
      body,
      true,
    ).draft;
  }

  /** A bookkeeping change (as a provider push records): the revision moves, the content not. */
  touch(id: Id<'drf'>): FakeDraft {
    return this.#update(id, { providerSync: 'synced' }).draft;
  }

  /** Sends every queued draft whose `sendAt` has passed (by the host clock). */
  deliverDue(): Draft[] {
    const sent: Draft[] = [];
    for (const { draft } of this.#drafts.values()) {
      if (draft.state !== 'queued' || !draft.sendAt) continue;
      if (Date.parse(draft.sendAt) > this.#host.clock()) continue;
      sent.push(this.#update(draft.id, { state: 'sent', sentAt: this.#now() }).draft);
    }
    return sent;
  }

  /** Fails a queued or sending draft as the send job would, with a notification. */
  failSend(id: Id<'drf'>, code: DraftFailureCode = 'provider'): Draft {
    const { draft } = this.#update(id, {
      state: 'failed',
      failure: { code, at: this.#now() },
    });
    this.#host.notify?.({ kind: 'send_failed', draftId: id, subject: draft.subject, code });
    return draft;
  }

  // ---- Commands ------------------------------------------------------------------------------

  command(command: {
    id: Id<'cmd'>;
    type: string;
    payload: unknown;
    expectedRevision?: number;
  }): CommandResponse | undefined {
    const reject = (
      code: ErrorCode,
      message: string,
      details?: Record<string, unknown>,
    ): CommandResponse => ({
      id: command.id,
      status: 'rejected',
      error: { code, message, ...(details ? { details } : {}) },
    });
    const applied = (seq: string, result?: unknown): CommandResponse => ({
      id: command.id,
      status: 'applied',
      seq,
      ...(result !== undefined ? { result } : {}),
    });
    switch (command.type) {
      case COMPOSE_COMMANDS.createDraft: {
        const p = CreateDraftPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        if (this.#drafts.has(p.data.id)) return reject('conflict', 'Draft id unavailable');
        const mailboxes = this.#host.mailboxes();
        const parent = p.data.parentMessageId
          ? this.#host.message?.(p.data.parentMessageId)
          : undefined;
        if (p.data.parentMessageId && !parent) return reject('not_found', 'Message not found');
        // As the server: a reply goes from the address the parent was sent to, in any account.
        const identities = this.#identities();
        const matched =
          parent && !p.data.mailboxId && !p.data.aliasId
            ? replyFromIdentity(parent, parent.mailboxId, identities)
            : null;
        const mailboxId = p.data.mailboxId ?? matched?.mailboxId ?? parent?.mailboxId;
        const mailbox = mailboxId ? mailboxes.find((box) => box.id === mailboxId) : mailboxes[0];
        if (!mailbox) return reject('not_found', 'Mailbox not found');
        const alias = this.#host
          .aliases?.()
          .find((entry) => entry.id === (p.data.aliasId ?? matched?.aliasId));
        const self = mailbox.address.toLowerCase();
        const notSelf = (list: readonly { name?: string; email: string }[]): ComposeAddress[] =>
          list
            .filter((address) => address.email.toLowerCase() !== self)
            .map((address) => ({
              email: address.email,
              ...(address.name ? { name: address.name } : {}),
            }));
        let to: ComposeAddress[] = p.data.to ?? [];
        let cc: ComposeAddress[] = [];
        let subject = '';
        if (parent) {
          const own = parent.from?.email.toLowerCase() === self;
          const replyTarget = own
            ? parent.to
            : parent.replyTo.length > 0
              ? parent.replyTo
              : parent.from
                ? [parent.from]
                : [];
          if (p.data.kind === 'reply' || p.data.kind === 'reply_all') {
            to = notSelf(replyTarget);
            if (p.data.kind === 'reply_all') {
              const seen = new Set(to.map((address) => address.email.toLowerCase()));
              cc = notSelf([...parent.to, ...parent.cc]).filter(
                (address) => !seen.has(address.email.toLowerCase()),
              );
            }
            subject = prefixed('Re:', parent.subject);
          } else {
            subject = prefixed('Fwd:', parent.subject);
          }
        }
        const ref = parent
          ? {
              mailboxId: parent.mailboxId,
              providerMessageId: `fake-${parent.id}`,
              providerThreadId: `fake-${parent.threadId}`,
            }
          : null;
        const now = this.#now();
        const draft: FakeDraft = {
          id: p.data.id,
          userId: this.#host.userId,
          mailboxId: mailbox.id,
          kind: p.data.kind,
          createdBy: p.data.templateId ? 'template' : 'user',
          aliasId: alias?.id ?? p.data.aliasId ?? null,
          from: fakeFrom(mailbox, alias),
          to,
          cc,
          bcc: [],
          subject,
          snippet: '',
          parent: ref,
          quote: ref ? { ref, mode: 'collapsed' } : null,
          threadId: parent?.threadId ?? null,
          signatureId: null,
          attachments: [],
          state: 'editing',
          sendAt: null,
          scheduled: false,
          remindAt: null,
          failure: null,
          sentAt: null,
          providerSync: 'pending',
          notice: null,
          noticeCode: null,
          createdAt: now,
          updatedAt: now,
          revision: 1,
          editedRevision: 1,
        };
        const seq = this.#put(draft, EMPTY_BODY, command.id);
        const detail: DraftDetail = { draft, body: EMPTY_BODY };
        return applied(seq, detail);
      }
      case COMPOSE_COMMANDS.saveDraft: {
        const p = SaveDraftPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const stored = this.#drafts.get(p.data.id);
        if (!stored) return reject('not_found', 'Draft not found', { id: p.data.id });
        if (command.expectedRevision === undefined)
          return reject('bad_request', 'expectedRevision is required');
        // Stale only when the content changed since the client's revision (bookkeeping
        // revisions, such as a provider save, never conflict).
        if (
          command.expectedRevision < stored.draft.editedRevision ||
          command.expectedRevision > stored.draft.revision
        )
          return reject('revision_mismatch', 'Draft changed', {
            id: p.data.id,
            current: stored.draft,
          });
        const empty = Object.values(p.data.patch).every((value) => value === undefined);
        if (!empty && (stored.draft.state === 'sending' || stored.draft.state === 'sent'))
          return reject('conflict', 'The draft is being sent or was sent', {
            id: p.data.id,
            state: stored.draft.state,
          });
        // As the server: one entry per blob.
        const blobs = (p.data.patch.attachments ?? []).map((a) => a.blobId);
        if (new Set(blobs).size !== blobs.length)
          return reject('bad_request', 'An attachment is listed twice');
        const { body, quoteMode, mailboxId, ...fields } = p.data.patch;
        // From: an identity of the draft's mailbox, or of the one it moves to (the fake keeps
        // no provider copy, so a move is only the new mailbox and From).
        const fromPatch: Partial<Draft> = {};
        if (mailboxId !== undefined || fields.aliasId !== undefined) {
          const target = this.#host
            .mailboxes()
            .find((box) => box.id === (mailboxId ?? stored.draft.mailboxId));
          if (!target) return reject('not_found', 'Mailbox not found', { mailboxId });
          const own = (this.#host.aliases?.() ?? []).filter(
            (alias) => alias.mailboxId === target.id,
          );
          const alias =
            fields.aliasId === undefined
              ? (own.find((entry) => entry.isDefault) ?? own.find((entry) => entry.isPrimary))
              : own.find((entry) => entry.id === fields.aliasId);
          if (fields.aliasId && !alias && this.#host.aliases)
            return reject('not_found', 'Alias not found', { aliasId: fields.aliasId });
          Object.assign(fromPatch, {
            mailboxId: target.id,
            aliasId: alias?.id ?? fields.aliasId ?? null,
            from: fakeFrom(target, alias),
          });
        }
        const patch: Partial<Draft> = {
          ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)),
          ...fromPatch,
          ...(body ? { snippet: body.text.slice(0, 200) } : {}),
          ...(quoteMode && stored.draft.quote
            ? { quote: { ...stored.draft.quote, mode: quoteMode } }
            : {}),
          // Editing a queued draft unsends it first.
          ...(stored.draft.state === 'queued'
            ? { state: 'editing' as const, sendAt: null, scheduled: false }
            : {}),
          // Editing a failed draft returns it to editing with the failure cleared.
          ...(stored.draft.state === 'failed'
            ? { state: 'editing' as const, failure: null, sendAt: null, scheduled: false }
            : {}),
          // The fake keeps no provider copy: `push: 'now'` just marks the draft pushed.
          providerSync: p.data.push === 'now' ? 'synced' : 'pending',
        };
        // A content save moves `editedRevision` and clears the notice; an empty patch with
        // `push: 'now'` (the composer closed) only syncs what is saved (a bookkeeping revision).
        const edited = CONTENT_FIELDS.some((field) => p.data.patch[field] !== undefined);
        if (edited) Object.assign(patch, { notice: null, noticeCode: null });
        const { seq, draft } = this.#update(
          p.data.id,
          patch,
          command.id,
          body ?? stored.body,
          edited,
        );
        return applied(seq, draft);
      }
      case COMPOSE_COMMANDS.discardDraft: {
        const p = DiscardDraftPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const stored = this.#drafts.get(p.data.id);
        if (!stored) return reject('not_found', 'Draft not found');
        this.#drafts.delete(p.data.id);
        const seq = this.#host.append({
          scopeType: 'user',
          scopeId: this.#host.userId,
          entity: COMPOSE_ENTITIES.draft,
          entityId: p.data.id,
          op: 'delete',
          revision: stored.draft.revision + 1,
          commandId: command.id,
        });
        return applied(seq, { id: p.data.id });
      }
      case COMPOSE_COMMANDS.sendDraft: {
        this.#beforeNextSend?.();
        this.#beforeNextSend = null;
        const p = SendDraftPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const stored = this.#drafts.get(p.data.id);
        if (!stored) return reject('not_found', 'Draft not found');
        // As the server: sent only while the content is still the revision the caller saw.
        if (
          command.expectedRevision !== undefined &&
          command.expectedRevision !== stored.draft.editedRevision
        )
          return reject('revision_mismatch', 'The draft changed', {
            expectedRevision: command.expectedRevision,
            editedRevision: stored.draft.editedRevision,
          });
        if (stored.draft.state !== 'editing' && stored.draft.state !== 'failed')
          return reject('conflict', 'Draft is already queued or sent');
        const mailbox = this.#host.mailboxes().find((box) => box.id === stored.draft.mailboxId);
        if (mailbox?.send === false)
          return reject('capability_unavailable', 'This account cannot send yet', {
            reason: 'send_not_allowed',
          });
        const recipients = [...stored.draft.to, ...stored.draft.cc, ...stored.draft.bcc];
        if (recipients.length === 0 || unsendableRecipients(recipients).length > 0)
          return reject('bad_request', 'Add a valid recipient', { reason: 'invalid_recipient' });
        const fallback = defaultUserSetting('compose');
        const setting = this.#host.setting?.('compose') as typeof fallback | undefined;
        const delay = (setting ?? fallback).undoSendSeconds * 1000;
        // As the server: a time already passed sends now; a reminder must come after the send.
        const sendAt = p.data.sendAt
          ? new Date(Math.max(Date.parse(p.data.sendAt), this.#host.clock())).toISOString()
          : new Date(this.#host.clock() + delay).toISOString();
        if (p.data.remind && Date.parse(p.data.remind.at) <= Date.parse(sendAt))
          return reject('bad_request', 'The reminder must come after the send');
        const { seq } = this.#update(
          p.data.id,
          {
            state: 'queued',
            sendAt,
            scheduled: p.data.sendAt !== undefined,
            remindAt: p.data.remind ? new Date(p.data.remind.at).toISOString() : null,
            failure: null,
          },
          command.id,
        );
        const result: SendDraftResult = {
          draftId: p.data.id,
          state: 'queued',
          sendAt,
          scheduled: p.data.sendAt !== undefined,
        };
        return applied(seq, result);
      }
      case COMPOSE_COMMANDS.unsendDraft: {
        const p = UnsendDraftPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const stored = this.#drafts.get(p.data.id);
        if (!stored || stored.draft.state !== 'queued') {
          const result: UnsendDraftResult = {
            outcome: 'too_late',
            state: stored?.draft.state ?? null,
          };
          return { id: command.id, status: 'applied', result };
        }
        const { seq, draft } = this.#update(
          p.data.id,
          { state: 'editing', sendAt: null, scheduled: false },
          command.id,
        );
        const result: UnsendDraftResult = { outcome: 'unsent', draft };
        return applied(seq, result);
      }
      default:
        return undefined;
    }
  }

  // ---- Routes --------------------------------------------------------------------------------

  async handle(
    method: string,
    url: URL,
    body: unknown,
    respond: Respond,
  ): Promise<TransportResponse | undefined> {
    const path = url.pathname;
    const notFound = (message: string) => respond(404, { code: 'not_found', message });
    const bad = (message: string) => respond(400, { code: 'bad_request', message });

    const draftMatch = /^\/v1\/mail\/drafts\/(drf_[0-9a-z]{26})(\/quote)?$/.exec(path);
    if (method === 'GET' && draftMatch) {
      const stored = this.#drafts.get(draftMatch[1] as Id<'drf'>);
      if (!stored) return notFound('Draft not found');
      if (!draftMatch[2]) return respond(200, stored satisfies DraftDetail);
      if (!stored.draft.quote) return notFound('Draft has no quote');
      const quote: DraftQuote = {
        attribution: 'On an earlier date, the sender wrote:',
        html: '<p>Quoted message</p>',
        text: 'Quoted message',
        remoteImages: 0,
      };
      return respond(200, quote);
    }

    const blobMatch = /^\/v1\/blobs\/(blb_[0-9a-z]{26})$/.exec(path);
    if (method === 'GET' && blobMatch) {
      const blob = this.blobs.get(blobMatch[1] as Id<'blb'>);
      if (!blob) return notFound('Blob not found');
      return { status: 200, headers: { 'content-type': blob.mimeType }, body: blob.bytes };
    }

    if (method === 'POST' && path === '/v1/uploads') {
      const p = CreateUploadRequest.safeParse(body);
      if (!p.success) return bad('Invalid upload');
      const existing = this.#uploads.get(p.data.id);
      const expiresAt = existing?.expiresAt ?? this.#host.clock() + UPLOAD_EXPIRY_MS;
      if (!existing) this.#uploads.set(p.data.id, { request: p.data, parts: new Map(), expiresAt });
      return respond(200, {
        id: p.data.id,
        partSize: UPLOAD_PART_BYTES,
        parts: Math.ceil(p.data.size / UPLOAD_PART_BYTES),
        expiresAt: new Date(expiresAt).toISOString(),
      });
    }

    const partMatch = /^\/v1\/uploads\/(upl_[0-9a-z]{26})\/parts\/(\d+)$/.exec(path);
    if (method === 'PUT' && partMatch) {
      const upload = this.#uploads.get(partMatch[1] as Id<'upl'>);
      if (!upload || upload.blobId) return notFound('Upload not found');
      const part = Number(partMatch[2]);
      const bytes = bytesOf(body);
      if (!bytes || bytes.byteLength > UPLOAD_PART_BYTES) return bad('Invalid part');
      if (part >= Math.ceil(upload.request.size / UPLOAD_PART_BYTES)) return bad('No such part');
      upload.parts.set(part, bytes);
      return respond(200, { part });
    }

    const completeMatch = /^\/v1\/uploads\/(upl_[0-9a-z]{26})\/complete$/.exec(path);
    if (method === 'POST' && completeMatch) {
      const upload = this.#uploads.get(completeMatch[1] as Id<'upl'>);
      if (!upload) return notFound('Upload not found');
      const count = Math.ceil(upload.request.size / UPLOAD_PART_BYTES);
      const chunks = Array.from({ length: count }, (_, i) => upload.parts.get(i));
      if (chunks.some((chunk) => !chunk)) return bad('Parts are missing');
      const bytes = new Uint8Array(upload.request.size);
      let offset = 0;
      for (const chunk of chunks as Uint8Array[]) {
        if (offset + chunk.byteLength > bytes.byteLength) return bad('Size does not match');
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      if (offset !== upload.request.size) return bad('Size does not match');
      if ((await sha256Hex(bytes)) !== upload.request.sha256) return bad('sha256 does not match');
      const sniffed = sniff(bytes);
      // Content-addressed, as the server's blob store: the same bytes are the same blob.
      upload.blobId ??= this.#blobBySha.get(upload.request.sha256) ?? newId('blb');
      this.#blobBySha.set(upload.request.sha256, upload.blobId);
      const mimeType = sniffed ?? upload.request.mimeType;
      this.blobs.set(upload.blobId, { bytes, mimeType });
      const result: CompleteUploadResponse = {
        blobId: upload.blobId,
        size: bytes.byteLength,
        mimeType,
        inlineImage: sniffed !== null,
      };
      return respond(200, result);
    }
    return undefined;
  }
}
