// SPDX-License-Identifier: AGPL-3.0-only

// Collects the changes one repository batch causes and appends them at the end of the batch's
// transaction, so the per-organization change-log lock is held only briefly.
import {
  appendChanges,
  type NewChange,
  type Transaction,
  type ScopeOrganizationId,
} from '@cophrase/db';

/** Actor for changes written by the sync engine. */
export const SYNC_ACTOR = 'system:mail-sync';

export class ChangeBuffer {
  private readonly entries = new Map<string, NewChange>();

  /** The workspace the changes are recorded in (every write they describe is in it). */
  readonly organizationId: ScopeOrganizationId;
  readonly actor: string;

  constructor(organizationId: ScopeOrganizationId, actor: string = SYNC_ACTOR) {
    this.organizationId = organizationId;
    this.actor = actor;
  }

  /** Records a change; a later change of the same entity in the batch replaces an earlier one. */
  push(change: Omit<NewChange, 'actor'>): void {
    const key = `${change.entity}\u0000${change.scopeType}\u0000${change.entityId}`;
    this.entries.delete(key);
    this.entries.set(key, { ...change, actor: this.actor });
  }

  get size(): number {
    return this.entries.size;
  }

  /**
   * Hands the recorded changes to a command's `recordChange` (instead of appending them here),
   * so the server appends them with the command's id and returns their seq to the client.
   */
  drainTo(record: (change: Omit<NewChange, 'actor' | 'commandId'>) => void): void {
    for (const { actor: _actor, ...change } of this.entries.values()) record(change);
    this.entries.clear();
  }

  /** Appends the recorded changes in order; returns their seqs. */
  async flush(tx: Transaction): Promise<string[]> {
    const entries = [...this.entries.values()];
    this.entries.clear();
    return appendChanges(tx, this.organizationId, entries);
  }
}

/** JSON with sorted keys and without undefined values, to compare jsonb round-trips. */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) => {
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      return Object.fromEntries(
        Object.entries(inner as Record<string, unknown>)
          .filter(([, entry]) => entry !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      );
    }
    return inner;
  });
}
