// SPDX-License-Identifier: AGPL-3.0-only

// A scriptable in-memory provider for draft tests: Gmail-like drafts (each update a new message
// ID, the old one gone), Graph-like ones (one ID, a changeKey per version, `If-Match` on
// update) or IMAP-like ones (one `<id>#draft` identity, a new UID per version). Every version is stamped with the test clock (Gmail: the message's `internalDate`;
// Graph: `modifiedAt` on the draft state, as `lastModifiedDateTime` would be). It records calls
// and lets a test block a save, lose its receipt after the provider applied it, hold a save so
// it lands later (a dead run's request), or fail calls.
import {
  ProviderError,
  type MailAdapter,
  type OutgoingMessage,
  type ProviderDraftRef,
  type ProviderDraftState,
  type ProviderMessage,
} from '@cophrase/mail-providers';
import { DraftConflictError } from '@cophrase/mail-providers/graph';

/** A file of a provider draft; `ref` stays the same across versions only when a test says so. */
export interface StoredFile {
  ref: string;
  filename: string;
  mimeType: string;
  contentId: string | null;
  inline: boolean;
  bytes: Uint8Array;
}

/** What a provider draft holds besides its subject. */
export interface DraftContent {
  html: string;
  text: string;
  files: StoredFile[];
}

interface StoredDraft extends DraftContent {
  /** Gmail: current message ID; Graph: the item ID; IMAP: `<Message-ID>#draft`. */
  messageId: string;
  version: string;
  rfcMessageId: string;
  subject: string;
  /** When this version was made (test clock). */
  at: number;
}

const keyOf = (ref: ProviderDraftRef) =>
  ref.provider === 'gmail' ? ref.draftId : ref.provider === 'microsoft' ? ref.id : ref.rfcMessageId;

const EMPTY: DraftContent = { html: '<p>From provider</p>', text: 'From provider', files: [] };

export class DraftProvider {
  readonly kind: 'gmail' | 'microsoft' | 'imap';
  readonly drafts = new Map<string, StoredDraft>();
  readonly calls: { method: string; ref?: ProviderDraftRef; subject?: string }[] = [];
  /** Runs inside `saveDraft` after the provider applied it, before the receipt returns. */
  afterApply: (() => Promise<void>) | null = null;
  /** Lose the next save's receipt (applied, then a network error). */
  loseNextReceipt = false;
  /** Hold the next save: nothing is applied now and the call fails like a dropped connection. */
  holdNextSave = false;
  /** Errors thrown by the next save, before anything is applied. */
  readonly failNextSave: ProviderError[] = [];
  /** Errors thrown by the next `getDraft` calls. */
  readonly failNextGet: ProviderError[] = [];
  /** Errors thrown by the next `deleteDraft` calls, before anything is deleted. */
  readonly failNextDelete: ProviderError[] = [];
  /** Whether draft states report `modifiedAt` (Graph's `lastModifiedDateTime`). */
  reportsModifiedAt = true;
  #held: (() => void) | null = null;
  #next = 0;
  readonly #clock: () => number;

  constructor(kind: 'gmail' | 'microsoft' | 'imap' = 'gmail', clock: () => number = Date.now) {
    this.kind = kind;
    this.#clock = clock;
  }

  #id(prefix: string) {
    this.#next += 1;
    return `${prefix}${this.#next}`;
  }

  refOf(key: string): ProviderDraftRef {
    const draft = this.drafts.get(key)!;
    if (this.kind === 'imap') {
      return {
        provider: 'imap',
        folder: 'Drafts',
        uidValidity: '1',
        uid: draft.version,
        rfcMessageId: draft.rfcMessageId,
      };
    }
    return this.kind === 'gmail'
      ? { provider: 'gmail', draftId: key, messageId: draft.messageId }
      : { provider: 'microsoft', id: key, changeKey: draft.version };
  }

  #state(key: string): ProviderDraftState {
    const draft = this.drafts.get(key)!;
    return {
      ref: this.refOf(key),
      version: draft.version,
      rfcMessageId: draft.rfcMessageId,
      ...(this.kind === 'microsoft' && this.reportsModifiedAt
        ? { modifiedAt: new Date(draft.at).toISOString() }
        : {}),
    };
  }

  /** A version token: the Gmail message ID, a Graph `changeKey`, an IMAP UID. */
  #version(messageId: string): string {
    if (this.kind === 'gmail') return messageId;
    if (this.kind === 'imap') return String((this.#next += 1));
    return this.#id('ck');
  }

  /** A new version of `key` (Gmail: a new message ID) made now. */
  #nextVersion(draft: StoredDraft, subject: string, content: DraftContent): StoredDraft {
    const messageId = this.kind === 'gmail' ? this.#id('m') : draft.messageId;
    return {
      ...content,
      messageId,
      version: this.#version(messageId),
      rfcMessageId: draft.rfcMessageId,
      subject,
      at: this.#clock(),
    };
  }

  /** Another client edits the draft: a new version (Gmail: new message ID). */
  editElsewhere(
    key: string,
    subject = 'Edited elsewhere',
    content: Partial<DraftContent> = {},
  ): StoredDraft {
    const draft = this.drafts.get(key)!;
    const next = this.#nextVersion(draft, subject, {
      html: draft.html,
      text: draft.text,
      files: draft.files,
      ...content,
    });
    this.drafts.set(key, next);
    return next;
  }

  /** Another client creates a draft. Returns its key. */
  createElsewhere(
    rfcMessageId: string,
    subject = 'Made elsewhere',
    content: Partial<DraftContent> = {},
  ): string {
    const { key, messageId } = this.#identity(rfcMessageId);
    this.drafts.set(key, {
      ...EMPTY,
      ...content,
      messageId,
      version: this.#version(messageId),
      rfcMessageId,
      subject,
      at: this.#clock(),
    });
    return key;
  }

  /** The draft key and message ID of a new provider draft. */
  #identity(rfcMessageId: string): { key: string; messageId: string } {
    if (this.kind === 'imap') return { key: rfcMessageId, messageId: `${rfcMessageId}#draft` };
    const key = this.#id(this.kind === 'gmail' ? 'r' : 'g');
    return { key, messageId: this.kind === 'gmail' ? this.#id('m') : key };
  }

  /** The current draft stored under `messageId` (the provider's `getBody` target), if any. */
  byMessageId(messageId: string): StoredDraft | undefined {
    return [...this.drafts.values()].find((draft) => draft.messageId === messageId);
  }

  /** Lets a held save land now (stamped with the current clock). */
  releaseHeld(): void {
    const held = this.#held;
    this.#held = null;
    held?.();
  }

  get saves() {
    return this.calls.filter((call) => call.method === 'saveDraft');
  }

  #messages(ids: string[]): ProviderMessage[] {
    this.calls.push({ method: 'getMessages' });
    return [...this.drafts.values()]
      .filter((draft) => ids.includes(draft.messageId))
      .map((draft) => ({
        providerMessageId: draft.messageId,
        providerThreadId: `t-${draft.messageId}`,
        rfcMessageId: draft.rfcMessageId,
        inReplyTo: null,
        references: [],
        from: null,
        to: [],
        cc: [],
        bcc: [],
        replyTo: [],
        subject: draft.subject,
        snippet: '',
        internalDate: new Date(draft.at),
        unread: false,
        starred: false,
        draft: true,
        placements: [],
        attachments: [],
        sizeEstimate: null,
        providerVersion: draft.version,
      }));
  }

  /** What a save stores (a save's files are recorded by name, without their bytes). */
  #contentOf(message: OutgoingMessage): DraftContent {
    return {
      html: message.html,
      text: message.text,
      files: message.attachments.map((file, index) => ({
        ref: `saved-${index}`,
        filename: file.filename,
        mimeType: file.mimeType,
        contentId: file.contentId ?? null,
        inline: file.inline,
        bytes: new Uint8Array(),
      })),
    };
  }

  /** Applies a save; returns the draft key. */
  #apply(message: OutgoingMessage, ref?: ProviderDraftRef): string {
    if (ref) {
      const key = keyOf(ref);
      const draft = this.drafts.get(key);
      if (!draft) throw new ProviderError('not_found', 'no such draft');
      if (ref.provider === 'microsoft' && ref.changeKey !== draft.version) {
        throw new DraftConflictError();
      }
      this.drafts.set(key, this.#nextVersion(draft, message.subject, this.#contentOf(message)));
      return key;
    }
    const { key, messageId } = this.#identity(message.rfcMessageId);
    this.drafts.set(key, {
      ...this.#contentOf(message),
      messageId,
      version: this.#version(messageId),
      rfcMessageId: message.rfcMessageId,
      subject: message.subject,
      at: this.#clock(),
    });
    return key;
  }

  async #save(message: OutgoingMessage, ref?: ProviderDraftRef) {
    this.calls.push({ method: 'saveDraft', ...(ref ? { ref } : {}), subject: message.subject });
    const failure = this.failNextSave.shift();
    if (failure) throw failure;
    if (this.holdNextSave) {
      this.holdNextSave = false;
      // A Graph `If-Match` is checked when the request lands; Gmail has none.
      const held = ref?.provider === 'microsoft' ? { ...ref } : ref;
      this.#held = () => {
        try {
          this.#apply(message, held);
        } catch {
          // Landed on a draft changed meanwhile: refused, as Graph's 412 would be.
        }
      };
      throw new ProviderError('network', 'connection dropped');
    }
    const key = this.#apply(message, ref);
    if (this.afterApply) await this.afterApply();
    if (this.loseNextReceipt) {
      this.loseNextReceipt = false;
      throw new ProviderError('network', 'connection reset');
    }
    const state = this.#state(key);
    return { ref: state.ref, version: state.version, rfcMessageId: state.rfcMessageId! };
  }

  adapter(): MailAdapter {
    const unsupported = () => Promise.reject(new ProviderError('not_supported', 'not here'));
    return {
      provider: this.kind,
      capabilities: {
        multiLabel: this.kind === 'gmail',
        categories: false,
        folders: this.kind !== 'gmail',
        serverSearch: false,
        write: true,
        draftSync: 'provider',
      },
      getProfile: unsupported,
      listFolders: unsupported,
      listMessages: unsupported,
      getBody: unsupported,
      getAttachment: unsupported,
      getStartCursor: unsupported,
      sync: unsupported,
      search: unsupported,
      applyChanges: unsupported,
      getWriteState: unsupported,
      getMessages: (ids: string[]) => Promise.resolve(this.#messages(ids)),
      saveDraft: (message: OutgoingMessage, ref?: ProviderDraftRef) => this.#save(message, ref),
      getDraft: (ref: ProviderDraftRef) => {
        this.calls.push({ method: 'getDraft', ref });
        const failure = this.failNextGet.shift();
        if (failure) return Promise.reject(failure);
        const key = keyOf(ref);
        return Promise.resolve(this.drafts.has(key) ? this.#state(key) : null);
      },
      deleteDraft: (ref: ProviderDraftRef) => {
        this.calls.push({ method: 'deleteDraft', ref });
        const failure = this.failNextDelete.shift();
        if (failure) return Promise.reject(failure);
        this.drafts.delete(keyOf(ref));
        return Promise.resolve();
      },
      listDrafts: () => {
        this.calls.push({ method: 'listDrafts' });
        return Promise.resolve({
          drafts: [...this.drafts.keys()].map((key) => ({
            ref: this.refOf(key),
            messageId: this.drafts.get(key)!.messageId,
          })),
          nextPageToken: null,
        });
      },
      close: () => Promise.resolve(),
    };
  }
}
