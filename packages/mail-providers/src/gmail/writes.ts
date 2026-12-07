// SPDX-License-Identifier: AGPL-3.0-only

// Gmail writes: message-level only, with the IDs the caller captured (never `threads.modify`, so
// mail that arrives on the thread later is untouched).
//
// - Small sets (≤ `GMAIL_SMALL_SET_LIMIT` messages, a triage keypress's usual size): one
//   `messages.modify` (or `trash`/`untrash`) request per message, at most two in flight. 5 quota
//   units each, so up to 10 messages never cost more than one `batchModify` (50 units), and a
//   single message costs a tenth of it; each answers for its own message (with its labels).
// - Larger flag, label and move sets: `messages.batchModify` (≤ 1000 IDs per identical
//   add/remove set, 50 quota units). It answers 204 with no per-message status; when it refuses
//   the set (404 for a message deleted since, 400 for a bad ID) the op falls back to
//   `messages.modify` per message through the HTTP batch endpoint, which reports each message on
//   its own.
// - Larger trash and untrash sets: `messages.trash`/`untrash` per message through the HTTP batch
//   endpoint (5 units each). Trash adds `TRASH` and removes `INBOX`; untrash only removes
//   `TRASH`, so a restore to the inbox is an `add_labels` of `INBOX` afterwards.
// - Throttling surfaces per message as `rate_limited` (with Gmail's refusal); in a small set the
//   messages not yet sent after a throttled one are not sent and report the same refusal.
import type {
  ProviderWriteState,
  WriteItemResult,
  WriteOp,
  WriteResult,
  WriteTarget,
} from '../adapter.ts';
import { ProviderError, WriteStateIncomplete } from '../adapter.ts';
import { GMAIL_BATCH_MODIFY_LIMIT, GMAIL_SMALL_SET_LIMIT } from '../scopes.ts';
import type { BatchPartResult, GmailHttp } from './http.ts';
import { flagsFromLabels, placementsFromLabels } from './mapping.ts';
import type { GmailMessage } from './types.ts';

type ItemResult = WriteItemResult;

const RATE_LIMIT_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded']);
/** Small-set requests in flight at once (the request gate reserves two slots for writes). */
const SMALL_SET_CONCURRENCY = 2;

export function gmailWriteState(
  message: Pick<GmailMessage, 'id' | 'labelIds'>,
): ProviderWriteState {
  const { unread, starred } = flagsFromLabels(message.labelIds);
  return {
    providerMessageId: message.id,
    flags: { unread, starred },
    placements: placementsFromLabels(message.labelIds),
    placementsComplete: true,
  };
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** A failed batch part as a per-message result; 404 is `gone`. */
function partResult(id: string, part: BatchPartResult, name: string): ItemResult {
  if (part.status >= 200 && part.status < 300) return okResult(id, part.body as GmailMessage);
  if (part.status === 404) return { providerMessageId: id, status: 'gone' };
  const suffix = part.reason ? ` ${part.reason}` : '';
  const code: ProviderError['code'] =
    part.status === 400
      ? 'invalid_request'
      : part.status === 429 || (part.status === 403 && RATE_LIMIT_REASONS.has(part.reason))
        ? 'rate_limited'
        : 'provider';
  return {
    providerMessageId: id,
    status: 'error',
    error: new ProviderError(
      code,
      `Gmail ${name}: ${part.status}${suffix}`,
      code === 'rate_limited' ? (part.refusal?.retryAfterMs ?? null) : null,
      part.refusal,
    ),
  };
}

/** A message's write state from a write's response body, when it carries labels. */
function okResult(id: string, body: GmailMessage | null): ItemResult {
  return body?.labelIds
    ? { providerMessageId: id, status: 'ok', state: gmailWriteState({ ...body, id }) }
    : { providerMessageId: id, status: 'ok' };
}

export interface GmailWrites {
  applyChanges(ops: WriteOp[]): Promise<WriteResult[]>;
  getWriteState(targets: WriteTarget[]): Promise<ProviderWriteState[]>;
}

export function createGmailWrites(http: GmailHttp): GmailWrites {
  /** Every label ID the account has now (for telling a deleted label from a bad request). */
  const labelIds = async (): Promise<Set<string>> => {
    const response = await http.getOrThrow<{ labels?: Array<{ id: string }> }>('labels');
    return new Set((response.labels ?? []).map((label) => label.id));
  };

  const perMessage = async (
    ids: string[],
    action: 'modify' | 'trash' | 'untrash',
    body?: { addLabelIds: string[]; removeLabelIds: string[] },
  ): Promise<ItemResult[]> => {
    const parts = await http.batch(
      ids.map((id) => ({
        method: 'POST' as const,
        path: `messages/${encodeURIComponent(id)}/${action}`,
        ...(body ? { body } : {}),
      })),
    );
    return ids.map((id, i) => partResult(id, parts[i]!, `messages/:id/${action}`));
  };

  const missingLabels = async (body?: { addLabelIds: string[]; removeLabelIds: string[] }) => {
    if (!body) return false;
    const known = await labelIds();
    return [...body.addLabelIds, ...body.removeLabelIds].some((label) => !known.has(label));
  };

  /**
   * A small set: one request per message, a few in flight. Results per message; after a
   * throttled request (or a call-level failure) nothing more is sent, and the messages not yet
   * sent report `rate_limited` marked `notSent`, without a provider refusal of their own.
   */
  const direct = async (
    ids: string[],
    action: 'modify' | 'trash' | 'untrash',
    body?: { addLabelIds: string[]; removeLabelIds: string[] },
  ): Promise<ItemResult[]> => {
    const results = new Map<string, ItemResult>();
    // (Assigned inside the workers, so declared without control-flow narrowing to null.)
    let throttled = null as ProviderError | null;
    /** Set before a worker rethrows, so the other worker stops sending too. */
    let stopped = false;
    let missing: boolean | null = null;
    let next = 0;
    const worker = async () => {
      while (next < ids.length && !throttled && !stopped) {
        const id = ids[next]!;
        next += 1;
        try {
          const response = await http.post<GmailMessage>(
            `messages/${encodeURIComponent(id)}/${action}`,
            body ?? {},
          );
          results.set(id, okResult(id, response));
        } catch (error) {
          if (!(error instanceof ProviderError)) {
            stopped = true;
            throw error;
          }
          if (error.code === 'auth_expired' || error.code === 'auth_revoked') {
            stopped = true;
            throw error;
          }
          if (error.code === 'not_found') {
            results.set(id, { providerMessageId: id, status: 'gone' });
            continue;
          }
          if (error.code === 'rate_limited') throttled = error;
          if (error.code === 'invalid_request') {
            missing ??= await missingLabels(body);
            if (missing) {
              const missingTarget = new ProviderError('missing_target', 'Gmail label not found');
              results.set(id, { providerMessageId: id, status: 'error', error: missingTarget });
              continue;
            }
          }
          results.set(id, { providerMessageId: id, status: 'error', error });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(SMALL_SET_CONCURRENCY, ids.length) }, worker));
    const notSent = new ProviderError(
      'rate_limited',
      `Gmail messages/:id/${action}: not sent after a throttled request`,
      throttled?.retryAfterMs ?? null,
    );
    return ids.map(
      (id) =>
        results.get(id) ?? {
          providerMessageId: id,
          status: 'error',
          error: notSent,
          notSent: true,
        },
    );
  };

  const modify = async (ids: string[], add: string[], remove: string[]): Promise<ItemResult[]> => {
    if (add.length === 0 && remove.length === 0) {
      return ids.map((id) => ({ providerMessageId: id, status: 'ok' }));
    }
    const body = { addLabelIds: add, removeLabelIds: remove };
    if (ids.length <= GMAIL_SMALL_SET_LIMIT) return direct(ids, 'modify', body);
    const results: ItemResult[] = [];
    for (const ids1000 of chunk(ids, GMAIL_BATCH_MODIFY_LIMIT)) {
      try {
        await http.post('messages/batchModify', { ids: ids1000, ...body });
        results.push(...ids1000.map((id): ItemResult => ({ providerMessageId: id, status: 'ok' })));
        continue;
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
        if (error.code !== 'not_found' && error.code !== 'invalid_request') throw error;
        if (error.code === 'invalid_request') {
          const known = await labelIds();
          const missing = [...add, ...remove].filter((label) => !known.has(label));
          if (missing.length > 0) {
            const missingTarget = new ProviderError('missing_target', 'Gmail label not found');
            results.push(
              ...ids1000.map((id): ItemResult => ({
                providerMessageId: id,
                status: 'error',
                error: missingTarget,
              })),
            );
            continue;
          }
        }
      }
      // The set as a whole was refused: find out per message (gone, invalid, or fine).
      results.push(...(await perMessage(ids1000, 'modify', body)));
    }
    return results;
  };

  const apply = async (op: WriteOp): Promise<ItemResult[]> => {
    const ids = [...new Set(op.targets.map((target) => target.providerMessageId))];
    if (ids.length === 0) return [];
    switch (op.kind) {
      case 'set_flags': {
        const add: string[] = [];
        const remove: string[] = [];
        if (op.unread !== undefined) (op.unread ? add : remove).push('UNREAD');
        if (op.starred !== undefined) (op.starred ? add : remove).push('STARRED');
        return modify(ids, add, remove);
      }
      case 'add_labels':
        return modify(ids, [...new Set(op.labelProviderIds)], []);
      case 'remove_labels':
        return modify(ids, [], [...new Set(op.labelProviderIds)]);
      case 'move':
        return modify(
          ids,
          [op.toFolderProviderId],
          op.fromFolderProviderId === op.toFolderProviderId ? [] : [op.fromFolderProviderId],
        );
      case 'trash':
      case 'untrash':
        return ids.length <= GMAIL_SMALL_SET_LIMIT
          ? direct(ids, op.kind)
          : perMessage(ids, op.kind);
    }
  };

  return {
    async applyChanges(ops) {
      const results: WriteResult[] = [];
      // In order: a later op on the same message must land after an earlier one.
      for (const op of ops) {
        const byId = new Map((await apply(op)).map((item) => [item.providerMessageId, item]));
        results.push({
          opId: op.id,
          items: op.targets.map((target) => byId.get(target.providerMessageId)!),
        });
      }
      return results;
    },

    async getWriteState(targets) {
      const ids = [...new Set(targets.map((target) => target.providerMessageId))];
      if (ids.length === 0) return [];
      const parts = await http.batch(
        ids.map((id) => ({
          method: 'GET' as const,
          path: `messages/${encodeURIComponent(id)}`,
          query: { format: 'minimal', fields: 'id,labelIds' },
        })),
      );
      const states: ProviderWriteState[] = [];
      const failed: string[] = [];
      let first = null as ProviderError | null;
      ids.forEach((id, i) => {
        const part = parts[i]!;
        if (part.status === 404) return;
        const result = partResult(id, part, 'messages/:id');
        if (result.status === 'error') {
          failed.push(id);
          first ??= result.error;
          return;
        }
        states.push(gmailWriteState({ ...(part.body as GmailMessage), id }));
      });
      // What was read is kept: the failed messages alone are asked again.
      if (first) throw new WriteStateIncomplete(states, failed, first);
      return states;
    },
  };
}
