// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { manualSends } from './chat.ts';

const DRAFT = 'drf_01jbx0000000000000000000a0';

describe('manualSends', () => {
  it('finds drafts send_draft refused as needs_manual_send, by the call’s draft id', () => {
    expect(
      manualSends({
        text: '',
        toolCalls: [
          { toolCallId: 'c1', toolName: 'send_draft', input: { draftId: DRAFT } },
          { toolCallId: 'c2', toolName: 'archive_thread', input: { threadIds: [] } },
        ],
        toolResults: [
          { toolCallId: 'c1', toolName: 'send_draft', output: { code: 'needs_manual_send' } },
          { toolCallId: 'c2', toolName: 'archive_thread', output: { code: 'needs_manual_send' } },
        ],
      }),
    ).toEqual([DRAFT]);
  });

  it('ignores other outcomes and malformed ids', () => {
    expect(
      manualSends({
        text: '',
        toolCalls: [{ toolCallId: 'c1', toolName: 'send_draft', input: { draftId: 'nope' } }],
        toolResults: [
          { toolCallId: 'c1', toolName: 'send_draft', output: { code: 'needs_manual_send' } },
        ],
      }),
    ).toEqual([]);
    expect(
      manualSends({
        text: '',
        toolCalls: [{ toolCallId: 'c1', toolName: 'send_draft', input: { draftId: DRAFT } }],
        toolResults: [
          { toolCallId: 'c1', toolName: 'send_draft', output: { code: 'not_approved' } },
        ],
      }),
    ).toEqual([]);
  });
});
