// SPDX-License-Identifier: AGPL-3.0-only

// The chunk side of a streamed chat answer: model text deltas become AI SDK UI message text
// parts (`text-start`, `text-delta`, `text-end`), coalesced so the client gets a few events per
// second rather than one per token, and every chunk leaves in the order it was produced.
//
// Flush policy: the first delta of a text part goes out at once (the reader sees the answer
// start); later ones are held for at most `CHAT_FLUSH_MS` or until `CHAT_FLUSH_CHARS` are held,
// whichever comes first. Ending the part (a step finished) and any
// other chunk (citations, approvals, finish, error) flush what is held first.
//
// Chunks are sent one at a time through `send`; the first failure stops the rest and is
// rethrown by the next `chunk()` or `idle()`.

export type ChatTextChunk = { type: string; [field: string]: unknown };

/** Held deltas wait at most this long. */
export const CHAT_FLUSH_MS = 40;
/** Held deltas are flushed once they reach this many characters. */
export const CHAT_FLUSH_CHARS = 256;

export interface ChatTextStreamOptions {
  flushMs?: number;
  flushChars?: number;
}

export class ChatTextStream {
  private readonly sendChunk: (chunk: ChatTextChunk) => void | Promise<void>;
  private readonly idPrefix: string;
  private readonly flushMs: number;
  private readonly flushChars: number;
  private chain: Promise<void> = Promise.resolve();
  private failure: { error: unknown } | null = null;
  private open: string | null = null;
  private held = '';
  private timer: ReturnType<typeof setTimeout> | undefined;
  private index = 0;

  /** Text part ids are `<idPrefix>-t<n>`. */
  constructor(
    send: (chunk: ChatTextChunk) => void | Promise<void>,
    idPrefix: string,
    options: ChatTextStreamOptions = {},
  ) {
    this.sendChunk = send;
    this.idPrefix = idPrefix;
    this.flushMs = options.flushMs ?? CHAT_FLUSH_MS;
    this.flushChars = options.flushChars ?? CHAT_FLUSH_CHARS;
  }

  /** One piece of model text, appended to the open text part (opened when none is). */
  delta(text: string): void {
    if (!text) return;
    if (this.open === null) {
      this.open = `${this.idPrefix}-t${this.index++}`;
      this.enqueue({ type: 'text-start', id: this.open });
      this.enqueue({ type: 'text-delta', id: this.open, delta: text });
      return;
    }
    this.held += text;
    if (this.held.length >= this.flushChars) this.flush();
    else this.timer ??= setTimeout(() => this.flush(), this.flushMs);
  }

  /** Ends the open text part (flushing what is held); the next delta opens a new one. */
  endText(): void {
    this.flush();
    if (this.open === null) return;
    this.enqueue({ type: 'text-end', id: this.open });
    this.open = null;
  }

  /** A whole text as one text part. */
  text(text: string): void {
    if (!text) return;
    this.endText();
    this.delta(text);
    this.endText();
  }

  /** Ends the open text part, then sends `chunk`; settles when everything before it was sent. */
  chunk(chunk: ChatTextChunk): Promise<void> {
    this.endText();
    this.enqueue(chunk);
    return this.idle();
  }

  /** Settles when every chunk so far was sent; rejects with the first send failure. */
  async idle(): Promise<void> {
    await this.chain;
    if (this.failure) throw this.failure.error;
  }

  private flush(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.held || this.open === null) return;
    const delta = this.held;
    this.held = '';
    this.enqueue({ type: 'text-delta', id: this.open, delta });
  }

  private enqueue(chunk: ChatTextChunk): void {
    this.chain = this.chain.then(async () => {
      if (this.failure) return;
      try {
        await this.sendChunk(chunk);
      } catch (error) {
        this.failure = { error };
      }
    });
  }
}
