// SPDX-License-Identifier: AGPL-3.0-only

// A scriptable in-memory provider for write-back tests. It implements the adapter's write
// interface faithfully for a label provider (Gmail-like: complete label sets) or a folder
// provider (one folder per message, `placementsComplete: false`), records every call, and lets
// a test fail items or whole calls, or block a call until released.
import type { MailboxCapabilities } from '@cophrase/contracts';
import {
  ProviderError,
  type MailAdapter,
  type ProviderWriteState,
  type WriteItemResult,
  type WriteOp,
  type WriteResult,
  type WriteTarget,
} from '@cophrase/mail-providers';

export interface FakeMessageState {
  unread: boolean;
  starred: boolean;
  folders: Set<string>;
}

type ItemFailure = (op: WriteOp, target: WriteTarget) => ProviderError | 'gone' | null;

export class ScriptedProvider {
  readonly model: 'labels' | 'folders';
  readonly messages = new Map<string, FakeMessageState>();
  readonly calls: { method: 'applyChanges' | 'getWriteState'; ops?: WriteOp[]; ids?: string[] }[] =
    [];
  /** Per-item failures, consulted for every target. */
  failItem: ItemFailure | null = null;
  /** Errors thrown by the next calls, in order (call-level failures). */
  readonly throwNext: ProviderError[] = [];
  /** Thrown by every `getWriteState` call while set. */
  writeStateError: ProviderError | null = null;
  /** IMAP-like: a pinned move reports the message's new UID in the destination. */
  movePlacementUid: string | null = null;
  /** Runs before an `applyChanges` call applies anything (e.g. to block it). */
  beforeApply: (() => Promise<void>) | null = null;
  /**
   * IMAP-like: when set, the adapter has `prepareWrites` and fills this `destinationBound` on
   * every move without one; `prepareCalls` records the ops it was given.
   */
  prepareBound: { uidValidity: string; uidNext: string } | null = null;
  readonly prepareCalls: WriteOp[][] = [];
  /** Runs inside `prepareWrites`, after recording the call. */
  onPrepare: (() => Promise<void>) | null = null;

  constructor(model: 'labels' | 'folders') {
    this.model = model;
  }

  add(
    providerMessageId: string,
    state: Partial<Omit<FakeMessageState, 'folders'>> & { folders: string[] },
  ) {
    this.messages.set(providerMessageId, {
      unread: state.unread ?? false,
      starred: state.starred ?? false,
      folders: new Set(state.folders),
    });
  }

  get applyCalls(): WriteOp[][] {
    return this.calls.filter((call) => call.method === 'applyChanges').map((call) => call.ops!);
  }

  state(providerMessageId: string): ProviderWriteState | null {
    const message = this.messages.get(providerMessageId);
    if (!message) return null;
    return {
      providerMessageId,
      flags: { unread: message.unread, starred: message.starred },
      placements: [...message.folders].sort().map((folderProviderId) => ({ folderProviderId })),
      placementsComplete: this.model === 'labels',
    };
  }

  applyChanges(ops: WriteOp[]): Promise<WriteResult[]> {
    this.calls.push({ method: 'applyChanges', ops: structuredClone(ops) });
    const thrown = this.throwNext.shift();
    if (thrown) return Promise.reject(thrown);
    const run = async () => {
      if (this.beforeApply) await this.beforeApply();
      return ops.map((op) => ({
        opId: op.id,
        items: op.targets.map((target) => this.#apply(op, target)),
      }));
    };
    return run();
  }

  #apply(op: WriteOp, target: WriteTarget): WriteItemResult {
    const { providerMessageId } = target;
    const failure = this.failItem?.(op, target) ?? null;
    if (failure === 'gone') return { providerMessageId, status: 'gone' };
    if (failure) return { providerMessageId, status: 'error', error: failure };
    const message = this.messages.get(providerMessageId);
    if (!message) return { providerMessageId, status: 'gone' };
    switch (op.kind) {
      case 'set_flags':
        if (op.unread !== undefined) message.unread = op.unread;
        if (op.starred !== undefined) message.starred = op.starred;
        break;
      case 'add_labels':
        for (const id of op.labelProviderIds) message.folders.add(id);
        break;
      case 'remove_labels':
        for (const id of op.labelProviderIds) message.folders.delete(id);
        break;
      case 'move':
        message.folders.delete(op.fromFolderProviderId);
        message.folders.add(op.toFolderProviderId);
        if (this.movePlacementUid && target.placement) {
          return {
            providerMessageId,
            status: 'ok',
            placement: {
              folderProviderId: op.toFolderProviderId,
              uidValidity: target.placement.uidValidity,
              uid: this.movePlacementUid,
              rfcMessageId: target.placement.rfcMessageId,
            },
          };
        }
        break;
      case 'trash':
        message.folders.add('TRASH');
        message.folders.delete('INBOX');
        break;
      case 'untrash':
        message.folders.delete('TRASH');
        break;
    }
    return { providerMessageId, status: 'ok' };
  }

  getWriteState(targets: WriteTarget[]): Promise<ProviderWriteState[]> {
    this.calls.push({ method: 'getWriteState', ids: targets.map((t) => t.providerMessageId) });
    if (this.writeStateError) return Promise.reject(this.writeStateError);
    const thrown = this.throwNext.shift();
    if (thrown) return Promise.reject(thrown);
    return Promise.resolve(
      targets
        .map((target) => this.state(target.providerMessageId))
        .filter((state): state is ProviderWriteState => state !== null),
    );
  }

  /** The adapter the engine wraps (reads are not used by the write-back tests). */
  adapter(): MailAdapter {
    const capabilities: MailboxCapabilities = {
      multiLabel: this.model === 'labels',
      categories: false,
      folders: this.model === 'folders',
      serverSearch: false,
      write: true,
    };
    const unused = () => Promise.reject(new ProviderError('not_supported', 'not scripted'));
    return {
      provider: this.model === 'labels' ? 'gmail' : 'microsoft',
      capabilities,
      getProfile: unused,
      listFolders: unused,
      listMessages: unused,
      getMessages: unused,
      getBody: unused,
      getAttachment: unused,
      getStartCursor: unused,
      sync: unused,
      search: unused,
      applyChanges: (ops) => this.applyChanges(ops),
      getWriteState: (targets) => this.getWriteState(targets),
      ...(this.prepareBound
        ? {
            prepareWrites: async (ops: WriteOp[]) => {
              this.prepareCalls.push(structuredClone(ops));
              await this.onPrepare?.();
              const bound = this.prepareBound!;
              return ops.map((op) =>
                op.kind === 'move' && !op.destinationBound
                  ? { ...op, destinationBound: bound }
                  : op,
              );
            },
          }
        : {}),
      close: () => Promise.resolve(),
    };
  }
}

/** A promise a test resolves later. */
export function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}
