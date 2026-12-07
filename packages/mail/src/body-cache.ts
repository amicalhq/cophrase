// SPDX-License-Identifier: AGPL-3.0-only

// In-memory LRU of sanitized bodies keyed by message, content hash, sanitizer policy version
// and remote-image mode, so reopening a thread does not sanitize again.
import type { MessageBody } from '@cophrase/contracts';

export interface BodyCacheOptions {
  maxEntries?: number;
  maxBytes?: number;
}

export class BodyCache {
  private readonly entries = new Map<string, { body: MessageBody; bytes: number }>();
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private bytes = 0;

  constructor(options: BodyCacheOptions = {}) {
    this.maxEntries = options.maxEntries ?? 500;
    this.maxBytes = options.maxBytes ?? 32 * 1024 * 1024;
  }

  static key(
    messageId: string,
    contentHash: string,
    policyVersion: number,
    remoteImages: string,
  ): string {
    return `${messageId}:${contentHash}:${policyVersion}:${remoteImages}`;
  }

  get(key: string): MessageBody | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.body;
  }

  set(key: string, body: MessageBody): void {
    const bytes = ((body.html?.length ?? 0) + (body.text?.length ?? 0)) * 2;
    if (bytes > this.maxBytes) return;
    const previous = this.entries.get(key);
    if (previous) {
      this.bytes -= previous.bytes;
      this.entries.delete(key);
    }
    this.entries.set(key, { body, bytes });
    this.bytes += bytes;
    for (const [oldest, entry] of this.entries) {
      if (this.entries.size <= this.maxEntries && this.bytes <= this.maxBytes) break;
      this.entries.delete(oldest);
      this.bytes -= entry.bytes;
    }
  }

  get size(): number {
    return this.entries.size;
  }
}
