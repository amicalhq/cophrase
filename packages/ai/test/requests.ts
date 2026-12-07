// SPDX-License-Identifier: AGPL-3.0-only

// Classify requests for tests.
import type { ClassifyRequest } from '@cophrase/contracts';

export function classifyRequest(
  ids: readonly string[],
  overrides: { text?: string; examples?: number; to?: string[] } = {},
): ClassifyRequest {
  return {
    email: {
      from: 'sender@example.com',
      to: overrides.to ?? ['me@example.com'],
      cc: [],
      subject: 'Quarterly update',
      date: '2026-11-05T10:00:00.000Z',
      text: overrides.text ?? 'Here is the update you asked for.',
      headers: { listId: null, authenticated: true, hasAttachment: false, hasInvite: false },
      providerLabels: ['Inbox'],
    },
    questions: ids.map((id) => ({
      id,
      name: `Label ${id}`,
      instruction: `Does label ${id} apply?`,
      examples: Array.from({ length: overrides.examples ?? 0 }, (_, i) => ({
        verdict: i % 2 === 0 ? ('yes' as const) : ('no' as const),
        from: `example${i}@example.com`,
        subject: `Example subject ${i}`,
        excerpt: 'x'.repeat(200),
      })),
    })),
  };
}
