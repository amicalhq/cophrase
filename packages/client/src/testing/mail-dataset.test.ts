// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import type { Id } from '@cophrase/ids';
import {
  buildMailbox,
  DEFAULT_MAILBOXES,
  generateMessages,
  generateThreads,
  prng,
} from './mail-dataset.ts';

describe('generateMessages', () => {
  it('dates each message after the one before it and ends at the thread’s last message', () => {
    const now = Date.parse('2026-11-07T12:00:00Z');
    const random = prng(7);
    const ids = { organizationId: 'org_x' as Id<'org'>, userId: 'usr_x' as Id<'usr'> };
    const mailboxes = DEFAULT_MAILBOXES.map((spec, i) => buildMailbox(spec, i, ids, now, random));
    const threads = generateThreads({
      count: 120,
      mailboxes,
      weights: mailboxes.map(() => 1),
      now,
      seed: 11,
      fixtures: true,
    });
    const byId = new Map(mailboxes.map((m) => [m.mailbox.id as string, m.mailbox]));
    let checked = 0;
    for (const { summary, seed } of threads) {
      if (summary.messageCount < 2) continue;
      const messages = generateMessages(summary, seed, byId.get(summary.mailboxId)!);
      const times = messages.map((m) => Date.parse(m.message.internalDate));
      for (let i = 1; i < times.length; i++) expect(times[i]).toBeGreaterThan(times[i - 1]!);
      expect(messages.at(-1)!.message.internalDate).toBe(summary.lastMessageAt);
      checked++;
    }
    expect(checked).toBeGreaterThan(5);
  });
});
