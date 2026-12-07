// SPDX-License-Identifier: AGPL-3.0-only

// One open draft in a composer: local fields the user edits, saved to the server about a second
// after the last change (`mail.draft.save` with `expectedRevision`), synced to the provider at once
// when the composer closes (`push: 'now'`), and never losing text:
//
// - A save whose response never arrived (network, timeout) is sent again as the identical command
//   (same command id, payload and `expectedRevision`), so the server replays its first answer
//   instead of seeing a stale revision; edits made meanwhile go in the next save.
// - A save refused because the draft was edited elsewhere (`revision_mismatch`, its
//   `editedRevision` past the one this client saved from), discarded elsewhere (`not_found`) or
//   sent elsewhere (`conflict` with state `sending`/`sent`) moves the local version to a new
//   draft: "Edited elsewhere: your version kept as a copy". A refusal for a bookkeeping change only
//   retries on the new revision.
// - Retryable refusals (`provider_error`, `rate_limited`, `internal`, or `retryable: true` in the
//   details) keep the content and retry with backoff; the composer shows "Not saved yet". Other
//   refusals keep the content and the composer open with the reason.
//
// A send is bound to the content on screen: it carries the `editedRevision` this client last
// acknowledged, and the server compares it under the draft's lock. A refusal loads the newer
// version and keeps the composer open with a notice, so nobody sends what they have not seen.
import {
  COMPOSE_COMMANDS,
  ComposeAddress,
  Draft,
  DraftDetail,
  SendDraftResult,
  UnsendDraftResult,
  type ComposeBody,
  type CommandResponse,
  type CreateDraftPayload,
  type DraftAttachment,
  type DraftPatch,
  type QuoteMode,
  type SendDraftPayload,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import { z } from 'zod';
import type { ApiClient } from '../api.ts';
import { isApiClientError, TransportError } from '../errors.ts';

/** A draft row (feed row and command results). */
export const DraftRow = Draft;
export type DraftRow = Draft;

/** The fields a composer edits (a save sends the ones that changed). */
export interface DraftFields {
  /**
   * The mailbox the draft sends from. Changing it (From switched to another account's address,
   * with that account's `aliasId`) moves the draft there on the next save; the server keeps
   * the id, content and attachments and replaces the provider copy.
   */
  mailboxId: Id<'mbx'>;
  aliasId: Id<'sas'> | null;
  to: ComposeAddress[];
  cc: ComposeAddress[];
  bcc: ComposeAddress[];
  subject: string;
  /** Editor document; HTML and text are produced at save time by `serialize`. */
  doc: Record<string, unknown> | null;
  attachments: DraftAttachment[];
  signatureId: Id<'sig'> | null;
  quoteMode: QuoteMode;
}

type FieldKey = keyof DraftFields;

export type DraftSaveState =
  /** Everything is on the server. */
  | 'saved'
  /** Edits wait for the debounce. */
  | 'pending'
  | 'saving'
  /** The last save failed for a reason that passes (network, provider); retrying. */
  | 'retrying'
  /** The server refused the save (invalid content); the text stays here, nothing retries. */
  | 'failed';

export interface DraftSessionState {
  /** The server row (state, failure, revision) as last seen. */
  draft: DraftRow;
  fields: DraftFields;
  /** The stored HTML when the draft has no editor document (adopted provider drafts). */
  storedHtml: string;
  saveState: DraftSaveState;
  /** Why the last save failed (`failed` and `retrying`). */
  error: string | undefined;
  /** Bumped when the fields were replaced from the server (re-render the editor). */
  contentVersion: number;
  /** Set once the local version moved to a copy after an edit elsewhere. */
  forkedFrom: Id<'drf'> | undefined;
  /** The draft was discarded in another window (typing keeps a copy). */
  deletedElsewhere: boolean;
  /** A send was refused: the draft changed after what was on screen. Until the next edit or send. */
  editedElsewhere: boolean;
  /**
   * A draft someone else is editing (they hold its editor lease): the composer is read-only
   * and nothing saves until `unlock` (after the caller takes the lease back). `editorId` is null
   * when the server didn't say who.
   */
  editorElsewhere: { editorId: string | null } | null;
}

export interface DraftSessionOptions {
  api: ApiClient;
  /** HTML and text for the editor document (with the draft's attachments for `cid:` images). */
  serialize: (
    doc: Record<string, unknown> | null,
    attachments: readonly DraftAttachment[],
  ) => { html: string; text: string };
  /** Delay after the last edit before saving. Default 1000 ms. */
  debounceMs?: number;
  /** Backoff after the nth failed attempt (from 1). Default 1 s doubling to 30 s. */
  retryDelayMs?: (attempt: number) => number;
  /** The local message a reply or forward was created from (kept by a forked copy). */
  parentMessageId?: Id<'msg'> | undefined;
  /** Called when the local version moved to a copy. */
  onFork?: (info: { from: Id<'drf'>; to: Id<'drf'> }) => void;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

/** Why a send or save could not run; `code` is safe to show. */
export class ComposeError extends Error {
  override readonly name = 'ComposeError';
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

const RETRYABLE = new Set(['provider_error', 'rate_limited', 'internal', 'network']);

const EDITED_ELSEWHERE = 'Edited elsewhere. Check this version, then send again.';

/** No answer arrived: the server may or may not have applied the command. */
export function isLostResponse(error: unknown): boolean {
  if (error instanceof TransportError) return true;
  return (
    isApiClientError(error) &&
    (error.code === 'network' || error.code === 'invalid_response' || error.status >= 500)
  );
}

function retryable(error: unknown): boolean {
  if (isLostResponse(error)) return true;
  if (isApiClientError(error)) return RETRYABLE.has(error.code);
  return (
    error instanceof ComposeError &&
    (RETRYABLE.has(error.code) || error.details?.retryable === true)
  );
}

function fieldsOf(draft: Draft, body: { doc: Record<string, unknown> | null }): DraftFields {
  const address = (a: { email: string; name?: string | undefined }): ComposeAddress =>
    a.name ? { email: a.email, name: a.name } : { email: a.email };
  return {
    mailboxId: draft.mailboxId,
    aliasId: draft.aliasId,
    to: draft.to.map(address),
    cc: draft.cc.map(address),
    bcc: draft.bcc.map(address),
    subject: draft.subject,
    doc: body.doc,
    attachments: draft.attachments.map((a) => ({
      blobId: a.blobId,
      filename: a.filename,
      mimeType: a.mimeType,
      size: a.size,
      inline: a.inline,
      contentId: a.contentId,
    })),
    signatureId: draft.signatureId,
    quoteMode: draft.quote?.mode ?? 'collapsed',
  };
}

interface CommandOptions {
  expectedRevision?: number;
  /** Reuse a command id (resending a command whose response was lost). */
  id?: Id<'cmd'>;
}

async function command<T>(
  api: ApiClient,
  type: string,
  payload: unknown,
  schema: z.ZodType<T>,
  options: CommandOptions = {},
): Promise<T> {
  const response: CommandResponse = await api.commands.send({
    type,
    payload,
    ...(options.id ? { id: options.id } : {}),
    ...(options.expectedRevision !== undefined
      ? { expectedRevision: options.expectedRevision }
      : {}),
  });
  if (response.status === 'rejected') {
    throw new ComposeError(response.error.code, response.error.message, response.error.details);
  }
  return schema.parse(response.result);
}

/** Sends a command, resending it once with the same id when its response is lost. */
async function commandOnce<T>(
  api: ApiClient,
  type: string,
  payload: unknown,
  schema: z.ZodType<T>,
  options: Omit<CommandOptions, 'id'> = {},
): Promise<T> {
  const id = newId('cmd');
  try {
    return await command(api, type, payload, schema, { ...options, id });
  } catch (error) {
    if (!isLostResponse(error)) throw error;
    return command(api, type, payload, schema, { ...options, id });
  }
}

/** `mail.draft.unsend`: back to editing while still queued; `too_late` once the send started. */
export function unsendDraft(api: ApiClient, id: Id<'drf'>): Promise<UnsendDraftResult> {
  return commandOnce(api, COMPOSE_COMMANDS.unsendDraft, { id }, UnsendDraftResult);
}

/** `mail.draft.discard`. */
export async function discardDraft(api: ApiClient, id: Id<'drf'>): Promise<void> {
  await commandOnce(api, COMPOSE_COMMANDS.discardDraft, { id }, z.unknown());
}

/**
 * `mail.draft.send`. A lost response is resent once as the same command, so the server answers
 * it again. `expectedRevision` is the `editedRevision` of the content the user is acting on: the
 * server answers `revision_mismatch` when the draft's content has moved past it.
 */
export function sendDraft(
  api: ApiClient,
  payload: SendDraftPayload,
  options: { expectedRevision: number },
): Promise<SendDraftResult> {
  return commandOnce(api, COMPOSE_COMMANDS.sendDraft, payload, SendDraftResult, options);
}

/** Fetches a draft's row and body (`GET /v1/mail/drafts/:id`). */
export function fetchDraft(api: ApiClient, id: Id<'drf'>) {
  return api.request(DraftDetail, 'GET', `/v1/mail/drafts/${id}`);
}

/** A save refused because someone else holds the draft's editor lease. */
export function isEditorElsewhere(error: unknown): boolean {
  return (
    (error instanceof ComposeError || isApiClientError(error)) &&
    error.code === 'conflict' &&
    error.details?.['reason'] === 'draft_editor_elsewhere'
  );
}

/** Whether a refusal means the draft is gone or out of reach here (save elsewhere instead). */
function lostDraft(error: ComposeError, id: Id<'drf'>): boolean {
  if (error.code === 'revision_mismatch') return true;
  if (error.code === 'not_found') return error.details?.id === id;
  if (error.code === 'conflict')
    return error.details?.state === 'sending' || error.details?.state === 'sent';
  return false;
}

interface InFlightSave {
  id: Id<'cmd'>;
  payload: { id: Id<'drf'>; patch: DraftPatch; push?: 'now' };
  expectedRevision: number;
  keys: FieldKey[];
  push: boolean;
}

export class DraftSession {
  readonly #api: ApiClient;
  readonly #options: DraftSessionOptions;
  readonly #debounceMs: number;
  readonly #listeners = new Set<() => void>();
  #state: DraftSessionState;
  /** The row this client last saved from (`expectedRevision`). */
  #base: DraftRow;
  #dirty = new Set<FieldKey>();
  #timer: unknown;
  #inFlight: Promise<void> | null = null;
  /** A save whose response was lost: resent as is before anything newer. */
  #unanswered: InFlightSave | null = null;
  #attempt = 0;
  #pushOnNextSave = false;
  #closed = false;
  /** Someone else edits this draft: no saves until `unlock`. */
  #locked = false;
  #waiters: { resolve: () => void; reject: (error: unknown) => void }[] = [];

  private constructor(detail: DraftDetail, options: DraftSessionOptions) {
    this.#api = options.api;
    this.#options = options;
    this.#debounceMs = options.debounceMs ?? 1000;
    this.#base = detail.draft;
    this.#state = {
      draft: detail.draft,
      fields: fieldsOf(detail.draft, detail.body),
      storedHtml: detail.body.doc ? '' : detail.body.html,
      saveState: 'saved',
      error: undefined,
      contentVersion: 0,
      forkedFrom: undefined,
      deletedElsewhere: false,
      editedElsewhere: false,
      editorElsewhere: null,
    };
  }

  /** Creates a draft (`mail.draft.create`; the server builds replies and forwards). */
  static async create(
    payload: CreateDraftPayload,
    options: DraftSessionOptions,
  ): Promise<DraftSession> {
    const detail = await commandOnce(
      options.api,
      COMPOSE_COMMANDS.createDraft,
      payload,
      DraftDetail,
    );
    return new DraftSession(detail, {
      ...options,
      parentMessageId: options.parentMessageId ?? payload.parentMessageId,
    });
  }

  /** Opens an existing draft (Drafts list, reopening a reply). */
  static async open(id: Id<'drf'>, options: DraftSessionOptions): Promise<DraftSession> {
    return new DraftSession(await fetchDraft(options.api, id), options);
  }

  get id(): Id<'drf'> {
    return this.#state.draft.id;
  }

  get state(): DraftSessionState {
    return this.#state;
  }

  /** Whether anything is not on the server yet (edits, a save in flight or unanswered). */
  get dirty(): boolean {
    return this.#dirty.size > 0 || this.#inFlight !== null || this.#unanswered !== null;
  }

  /** Content the server does not hold: unsaved, retrying or refused. */
  get unsaved(): boolean {
    return this.dirty || this.#state.saveState === 'failed';
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #set(patch: Partial<DraftSessionState>) {
    this.#state = { ...this.#state, ...patch };
    for (const listener of this.#listeners) listener();
  }

  #setTimer(fn: () => void, ms: number) {
    this.#clearTimer();
    const set = this.#options.setTimeout ?? ((f: () => void, t: number) => setTimeout(f, t));
    this.#timer = set(fn, ms);
  }

  #clearTimer() {
    if (this.#timer === undefined) return;
    const clear = this.#options.clearTimeout ?? ((h: unknown) => clearTimeout(h as never));
    clear(this.#timer);
    this.#timer = undefined;
  }

  /** Applies local edits and schedules a save. */
  edit(patch: Partial<DraftFields>) {
    if (this.#closed || this.#locked) return;
    const keys = Object.keys(patch) as FieldKey[];
    if (keys.length === 0) return;
    for (const key of keys) this.#dirty.add(key);
    this.#set({
      fields: { ...this.#state.fields, ...patch },
      saveState: this.#inFlight ? 'saving' : 'pending',
      editedElsewhere: false,
    });
    if (!this.#inFlight) this.#setTimer(() => void this.#save(), this.#debounceMs);
  }

  /** Saves pending edits now; resolves once everything is on the server. */
  flush(options: { push?: 'now' } = {}): Promise<void> {
    if (options.push === 'now') this.#pushOnNextSave = true;
    if (!this.dirty && !this.#pushOnNextSave && this.#state.saveState !== 'retrying')
      return Promise.resolve();
    const done = new Promise<void>((resolve, reject) => this.#waiters.push({ resolve, reject }));
    if (!this.#inFlight) {
      this.#clearTimer();
      void this.#save();
    }
    return done;
  }

  /**
   * The composer closed: save what is left and sync to the provider now. No further edits; a
   * save that fails for a passing reason keeps retrying in the background.
   */
  async close(): Promise<void> {
    const push = this.#state.draft.providerSync === 'pending' || this.dirty;
    this.#closed = true;
    await this.flush(push ? { push: 'now' } : {});
  }

  /**
   * Someone else edits this draft (a refused save, or a server event naming another
   * editor): edits not on the server are dropped, nothing saves, and the composer shows who holds
   * it. Feed updates still reload the draft, so their changes show live.
   */
  lock(editorId: string | null) {
    this.#locked = true;
    this.#clearTimer();
    this.#dirty.clear();
    this.#unanswered = null;
    this.#pushOnNextSave = false;
    this.#set({ editorElsewhere: { editorId }, saveState: 'saved', error: undefined });
    this.#fail(
      new ComposeError('conflict', 'Someone else is editing this draft', {
        reason: 'draft_editor_elsewhere',
      }),
    );
  }

  /** The caller holds the editor lease again: load the current version and accept edits. */
  async unlock(): Promise<void> {
    this.#locked = false;
    this.#set({ editorElsewhere: null });
    await this.reload();
  }

  /** Accepts edits again (a close was refused, the composer reopened). */
  reopen() {
    this.#closed = false;
  }

  /** Stops timers without saving (the draft was sent or discarded). */
  dispose() {
    this.#closed = true;
    this.#clearTimer();
  }

  /**
   * Saves, then queues the send (undo window, or `sendAt` for a scheduled send), bound to the
   * content the client last acknowledged. A lost response is resent once as the same command.
   * When the draft changed elsewhere nothing is queued: the newer version loads, the composer
   * says so, and this rejects with `revision_mismatch`.
   */
  async send(options: Omit<SendDraftPayload, 'id'> = {}): Promise<SendDraftResult> {
    this.#set({ editedElsewhere: false });
    await this.flush();
    let result: SendDraftResult;
    try {
      result = await sendDraft(
        this.#api,
        { id: this.id, ...options },
        { expectedRevision: this.#base.editedRevision },
      );
    } catch (error) {
      if (!(error instanceof ComposeError) || error.code !== 'revision_mismatch') throw error;
      // Clean here, so nothing of this client's is lost. A failed load keeps the old revision:
      // the next send is refused again and loads again.
      await this.reload().catch(() => {});
      this.#set({ editedElsewhere: true });
      throw new ComposeError('revision_mismatch', EDITED_ELSEWHERE);
    }
    this.dispose();
    return result;
  }

  async discard(): Promise<void> {
    this.dispose();
    await discardDraft(this.#api, this.id);
  }

  /**
   * A feed row for this draft. Rows this client caused are ignored; a bookkeeping bump moves the
   * saved-from revision on; a content edit elsewhere reloads the draft when nothing local is
   * unsaved (with unsaved edits, the next save forks).
   */
  applyFeed(row: DraftRow) {
    if (row.id !== this.id || row.revision <= this.#base.revision) return;
    if (row.editedRevision <= this.#base.editedRevision) {
      this.#base = row;
      this.#set({ draft: row });
      return;
    }
    this.#set({ draft: row });
    if (!this.dirty && !this.#closed) void this.reload().catch(() => {});
  }

  /** The feed deleted this draft (discarded in another window): the next save keeps a copy. */
  applyDeleted(id: Id<'drf'>) {
    if (id !== this.id) return;
    this.#set({ deletedElsewhere: true });
  }

  /** Replaces local fields with the server's version (nothing unsaved). */
  async reload(): Promise<void> {
    const detail = await fetchDraft(this.#api, this.id);
    // Older than what a save brought back meanwhile, or of a draft this session has left (a
    // fork): taking it would move the acknowledged content backwards or to the other draft.
    if (this.dirty || detail.draft.id !== this.id || detail.draft.revision < this.#base.revision) {
      return;
    }
    this.#base = detail.draft;
    this.#set({
      draft: detail.draft,
      fields: fieldsOf(detail.draft, detail.body),
      storedHtml: detail.body.doc ? '' : detail.body.html,
      contentVersion: this.#state.contentVersion + 1,
    });
  }

  #patch(keys: Iterable<FieldKey>): DraftPatch {
    const fields = this.#state.fields;
    const patch: DraftPatch = {};
    let body = false;
    for (const key of keys) {
      if (key === 'doc') body = true;
      else if (key === 'attachments') {
        patch.attachments = fields.attachments;
        // Inline images become `cid:` references of the attachment list.
        body = true;
      } else if (key === 'to' || key === 'cc' || key === 'bcc') {
        // Addresses still being typed or mistyped stay in the composer (marked, and they block
        // sending) but never make the whole save fail.
        patch[key] = fields[key].filter((a) => ComposeAddress.safeParse(a).success);
      } else (patch as Record<string, unknown>)[key] = fields[key];
    }
    if (body) patch.body = this.#body();
    return patch;
  }

  #body(): ComposeBody {
    const { doc, attachments } = this.#state.fields;
    const serialized = this.#options.serialize(doc, attachments);
    return { doc, html: serialized.html, text: serialized.text };
  }

  /** The next save: the unanswered one as it was, else the edits since. */
  #nextSave(): InFlightSave | null {
    if (this.#unanswered) return this.#unanswered;
    const keys = [...this.#dirty];
    const push = this.#pushOnNextSave;
    if (keys.length === 0 && !push) return null;
    this.#dirty.clear();
    this.#pushOnNextSave = false;
    return {
      id: newId('cmd'),
      payload: { id: this.id, patch: this.#patch(keys), ...(push ? { push: 'now' as const } : {}) },
      expectedRevision: this.#base.revision,
      keys,
      push,
    };
  }

  async #save(): Promise<void> {
    this.#timer = undefined;
    if (this.#inFlight) return;
    if (this.#locked) {
      this.#settle();
      return;
    }
    const save = this.#nextSave();
    if (!save) {
      this.#settle();
      return;
    }
    this.#set({ saveState: 'saving' });
    const run = (async () => {
      try {
        await this.#send(save);
        this.#unanswered = null;
        this.#attempt = 0;
        this.#set({ error: undefined });
      } catch (error) {
        if (isEditorElsewhere(error)) {
          const editorId = (error as ComposeError).details?.['editorId'];
          this.lock(typeof editorId === 'string' ? editorId : null);
          throw error;
        }
        if (isLostResponse(error)) {
          // Resend the identical command: the server replays its answer if it applied it.
          this.#unanswered = save;
        } else {
          this.#unanswered = null;
          for (const key of save.keys) this.#dirty.add(key);
          if (save.push) this.#pushOnNextSave = true;
        }
        if (retryable(error)) {
          this.#attempt += 1;
          const delay =
            this.#options.retryDelayMs?.(this.#attempt) ??
            Math.min(30_000, 1000 * 2 ** (this.#attempt - 1));
          this.#set({ saveState: 'retrying', error: 'Not saved yet. Retrying…' });
          this.#setTimer(() => void this.#save(), delay);
          // Whoever waits (send, close) hears about it; the retry continues regardless.
          this.#fail(error);
          throw error;
        }
        this.#set({
          saveState: 'failed',
          error: error instanceof Error ? error.message : 'The draft could not be saved',
        });
        this.#fail(error);
        throw error;
      }
    })();
    this.#inFlight = run.catch(() => {});
    try {
      await run;
    } catch {
      this.#inFlight = null;
      return;
    }
    this.#inFlight = null;
    if (this.#dirty.size > 0 || this.#pushOnNextSave) {
      // Edits made while saving: save them after the debounce, or at once when someone waits.
      if (this.#waiters.length > 0) void this.#save();
      else {
        this.#set({ saveState: 'pending' });
        this.#setTimer(() => void this.#save(), this.#debounceMs);
      }
      return;
    }
    this.#settle();
  }

  #settle() {
    this.#set({ saveState: 'saved' });
    for (const waiter of this.#waiters.splice(0)) waiter.resolve();
  }

  #fail(error: unknown) {
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error);
  }

  async #send(save: InFlightSave): Promise<void> {
    try {
      const row = await command(this.#api, COMPOSE_COMMANDS.saveDraft, save.payload, DraftRow, {
        id: save.id,
        expectedRevision: save.expectedRevision,
      });
      this.#base = row;
      this.#set({ draft: row, deletedElsewhere: false });
    } catch (error) {
      if (!(error instanceof ComposeError) || !lostDraft(error, this.id)) throw error;
      if (error.code === 'revision_mismatch') {
        const current = DraftRow.safeParse(error.details?.current);
        if (current.success && current.data.editedRevision <= this.#base.editedRevision) {
          // Only bookkeeping changed: save again (a new command) on the new revision.
          this.#base = current.data;
          this.#set({ draft: current.data });
          return this.#send({
            ...save,
            id: newId('cmd'),
            expectedRevision: current.data.revision,
          });
        }
      }
      await this.#fork(save.push);
    }
  }

  /** Moves the whole local version to a new draft (the original keeps what happened to it). */
  async #fork(push: boolean): Promise<void> {
    const from = this.id;
    const draft = this.#state.draft;
    const fields = this.#state.fields;
    const parent = this.#options.parentMessageId;
    const kind = parent && draft.kind !== 'new' ? draft.kind : 'new';
    const created = await commandOnce(
      this.#api,
      COMPOSE_COMMANDS.createDraft,
      {
        id: newId('drf'),
        kind,
        // The copy goes from the mailbox on screen (a reply's default might pick another).
        mailboxId: fields.mailboxId,
        ...(kind === 'new' ? {} : { parentMessageId: parent }),
        ...(fields.aliasId ? { aliasId: fields.aliasId } : {}),
      },
      DraftDetail,
    );
    const all: FieldKey[] = [
      'mailboxId',
      'aliasId',
      'to',
      'cc',
      'bcc',
      'subject',
      'doc',
      'attachments',
      'signatureId',
    ];
    if (created.draft.quote) all.push('quoteMode');
    const saved = await command(
      this.#api,
      COMPOSE_COMMANDS.saveDraft,
      { id: created.draft.id, patch: this.#patch(all), ...(push ? { push: 'now' as const } : {}) },
      DraftRow,
      { expectedRevision: created.draft.revision },
    );
    this.#base = saved;
    this.#set({ draft: saved, forkedFrom: from, deletedElsewhere: false });
    this.#options.onFork?.({ from, to: saved.id });
  }
}
