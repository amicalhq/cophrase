// SPDX-License-Identifier: AGPL-3.0-only

// Graph writes. Flags are a `PATCH` of `isRead` and `flag.flagStatus`; archive, trash, spam and
// moves are `POST /messages/{id}/move` to the target folder (well-known names such as `archive`,
// `deleteditems` and `junkemail` work as IDs). Every request asks for immutable IDs, so a moved
// message keeps its ID. Requests go through JSON batching, 20 per batch, batches in sequence and
// at most one request per message per batch, so ops on one message apply in order.
//
// Graph has no labels (categories are not used as labels): `add_labels`, `remove_labels`,
// `trash` and `untrash` answer `not_supported` per message; the label picker is "Move to" and
// trash is a move to `deleteditems`.
import type {
  ProviderWriteState,
  WriteItemResult,
  WriteOp,
  WriteResult,
  WriteTarget,
} from '../adapter.ts';
import { ProviderError } from '../adapter.ts';
import type { BatchRequest, BatchResult, GraphClient } from './client.ts';
import { BATCH_LIMIT } from './client.ts';

interface GraphWriteMessage {
  id: string;
  isRead?: boolean;
  flag?: { flagStatus?: string };
  parentFolderId?: string;
}

export const WRITE_STATE_FIELDS = 'id,isRead,flag,parentFolderId';

function messagePath(id: string): string {
  return `/me/messages/${encodeURIComponent(id)}`;
}

export function graphWriteState(message: GraphWriteMessage): ProviderWriteState {
  return {
    providerMessageId: message.id,
    flags: { unread: message.isRead === false, starred: message.flag?.flagStatus === 'flagged' },
    placements: message.parentFolderId ? [{ folderProviderId: message.parentFolderId }] : [],
    placementsComplete: false,
  };
}

interface Item {
  op: number;
  id: string;
  kind: WriteOp['kind'];
  request: BatchRequest | null;
  result?: WriteItemResult;
}

function error(
  id: string,
  code: ProviderError['code'],
  message: string,
  retryAfterMs?: number | null,
): WriteItemResult {
  return {
    providerMessageId: id,
    status: 'error',
    error: new ProviderError(code, message, retryAfterMs ?? null),
  };
}

function plan(op: WriteOp, index: number): Item[] {
  const ids = [...new Set(op.targets.map((target) => target.providerMessageId))];
  return ids.map((id): Item => {
    const base = { op: index, id, kind: op.kind };
    switch (op.kind) {
      case 'set_flags': {
        const body: Record<string, unknown> = {};
        if (op.unread !== undefined) body.isRead = !op.unread;
        if (op.starred !== undefined) {
          body.flag = { flagStatus: op.starred ? 'flagged' : 'notFlagged' };
        }
        if (Object.keys(body).length === 0) {
          return { ...base, request: null, result: { providerMessageId: id, status: 'ok' } };
        }
        return { ...base, request: { method: 'PATCH', url: messagePath(id), body } };
      }
      case 'move':
        return {
          ...base,
          request: {
            method: 'POST',
            url: `${messagePath(id)}/move`,
            body: { destinationId: op.toFolderProviderId },
          },
        };
      default:
        return {
          ...base,
          request: null,
          result: error(
            id,
            'not_supported',
            `Graph has no ${op.kind} (labels are folders; trash is a move to deleteditems)`,
          ),
        };
    }
  });
}

/** Groups items into batches of ≤ 20 with one request per message, preserving order. */
function pack(items: Item[]): Item[][] {
  const batches: Item[][] = [];
  let current: Item[] = [];
  let ids = new Set<string>();
  for (const item of items) {
    if (!item.request) continue;
    if (current.length === BATCH_LIMIT || ids.has(item.id)) {
      batches.push(current);
      current = [];
      ids = new Set();
    }
    current.push(item);
    ids.add(item.id);
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export interface GraphWrites {
  applyChanges(ops: WriteOp[]): Promise<WriteResult[]>;
  getWriteState(targets: WriteTarget[]): Promise<ProviderWriteState[]>;
}

export function createGraphWrites(client: GraphClient): GraphWrites {
  /** Which of `ids` still exist (a move's 404 can mean the message or the destination). */
  const existing = async (ids: string[]): Promise<Set<string>> => {
    const results = await client.batchGet<GraphWriteMessage>(
      ids.map((id) => `${messagePath(id)}?$select=id`),
    );
    return new Set(ids.filter((_, i) => results[i]?.status !== 404));
  };

  const resultOf = (item: Item, response: BatchResult<GraphWriteMessage>): WriteItemResult => {
    const { status, code } = response;
    if (status >= 200 && status < 300) {
      return response.body
        ? { providerMessageId: item.id, status: 'ok', state: graphWriteState(response.body) }
        : { providerMessageId: item.id, status: 'ok' };
    }
    const label = `Graph ${item.kind} failed (${status}${code ? ` ${code}` : ''})`;
    if (status === 404) return { providerMessageId: item.id, status: 'gone' };
    if (status === 403) throw new ProviderError('auth_revoked', label);
    if (status === 400 || status === 422) return error(item.id, 'invalid_request', label);
    if (status === 429 || status === 503 || status === 504) {
      return error(item.id, 'rate_limited', label, response.retryAfterMs);
    }
    return error(item.id, 'provider', label);
  };

  return {
    async applyChanges(ops) {
      const items = ops.flatMap(plan);
      for (const batch of pack(items)) {
        const responses = await client.batch<GraphWriteMessage>(
          batch.map((item) => item.request!),
          { onExhausted: 'return' },
        );
        batch.forEach((item, i) => {
          item.result = resultOf(item, responses[i]!);
        });
      }
      // A move's 404 is the message (gone) or the destination folder (missing target).
      const unclear = items.filter(
        (item) => item.kind === 'move' && item.result?.status === 'gone',
      );
      if (unclear.length > 0) {
        const alive = await existing([...new Set(unclear.map((item) => item.id))]);
        for (const item of unclear) {
          if (alive.has(item.id)) {
            item.result = error(
              item.id,
              'missing_target',
              'Graph move: destination folder not found',
            );
          }
        }
      }
      return ops.map((op, index) => {
        const byId = new Map(
          items.filter((item) => item.op === index).map((item) => [item.id, item.result!]),
        );
        return {
          opId: op.id,
          items: op.targets.map((target) => byId.get(target.providerMessageId)!),
        };
      });
    },

    async getWriteState(targets) {
      const ids = [...new Set(targets.map((target) => target.providerMessageId))];
      const results = await client.batchGet<GraphWriteMessage>(
        ids.map((id) => `${messagePath(id)}?$select=${WRITE_STATE_FIELDS}`),
      );
      const states: ProviderWriteState[] = [];
      results.forEach((result, i) => {
        if (result.status === 404) return;
        if (!result.body) {
          throw new ProviderError(
            result.status === 403 ? 'auth_revoked' : 'provider',
            `Graph message read failed (${result.status})`,
          );
        }
        states.push(graphWriteState({ ...result.body, id: result.body.id ?? ids[i]! }));
      });
      return states;
    },
  };
}
