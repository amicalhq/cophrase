// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { SnapshotBatchRequest, formatSignedBlobToken, parseSignedBlobToken } from './index.ts';

describe('sync and blobs', () => {
  it('caps snapshot batches at 20', () => {
    const one = { entity: 'thread', scopeType: 'mailbox', scopeId: 'mbx_x' };
    expect(SnapshotBatchRequest.safeParse({ requests: Array(20).fill(one) }).success).toBe(true);
    expect(SnapshotBatchRequest.safeParse({ requests: Array(21).fill(one) }).success).toBe(false);
  });
  it('round-trips signed blob tokens', () => {
    const session = 'ses_01jbz7m1q8f6m2xk4y5c3v9t0a' as const;
    const token = formatSignedBlobToken(session, 1_900_000_000, 'm'.repeat(43));
    expect(parseSignedBlobToken(token)).toEqual({
      sessionId: session,
      expiresAt: 1_900_000_000,
      mac: 'm'.repeat(43),
    });
    expect(parseSignedBlobToken(`${token}x`)).toBeNull();
  });
});
