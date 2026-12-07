// SPDX-License-Identifier: AGPL-3.0-only

// Deterministic large-mailbox generator for the Gmail fake (performance and first-paint tests).
// The same options always produce the same IDs, threads, labels, dates and content.
import type { Address } from '@cophrase/contracts';
import type { TestMessageInput } from '../mime.ts';
import type { GmailFake } from './fake.ts';

export interface LargeMailboxOptions {
  /** Messages to create; default 100,000. */
  count?: number;
  seed?: number;
  /** Time of the newest message; default 2026-10-01T00:00:00Z. */
  newest?: Date;
  /** Days between the oldest and newest message; default 730. */
  spanDays?: number;
  /** Share of messages that reply into a recent thread; default 0.3. */
  replyRatio?: number;
}

export interface LargeMailboxSummary {
  count: number;
  threads: number;
  inbox: number;
  unread: number;
  /** User labels created, by name. */
  labels: Record<string, string>;
  oldest: Date;
  newest: Date;
}

/** mulberry32: small, fast, deterministic. */
function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FIRST = ['Ada', 'Ben', 'Chloe', 'Dev', 'Elena', 'Farid', 'Grace', 'Hiro', 'Ines', 'Jonas'];
const LAST = ['Okafor', 'Lindqvist', 'Moreau', 'Patel', 'Rossi', 'Tanaka', 'Weber', 'Silva'];
const TOPICS = ['Quarterly', 'Weekly', 'Project', 'Invoice', 'Travel', 'Team', 'Launch', 'Design'];
const NOUNS = ['update', 'review', 'plan', 'notes', 'summary', 'request', 'question', 'draft'];
const WORDS = [
  'please',
  'review',
  'the',
  'attached',
  'numbers',
  'before',
  'our',
  'meeting',
  'thanks',
  'for',
  'quick',
  'turnaround',
  'schedule',
  'shipping',
  'budget',
  'agenda',
];

const CATEGORIES: Array<[string, number]> = [
  ['CATEGORY_PERSONAL', 0.5],
  ['CATEGORY_SOCIAL', 0.65],
  ['CATEGORY_PROMOTIONS', 0.85],
  ['CATEGORY_UPDATES', 0.95],
  ['CATEGORY_FORUMS', 1],
];

interface ThreadState {
  id: string;
  subject: string;
  ids: string[];
}

export function populateLargeMailbox(
  fake: GmailFake,
  options: LargeMailboxOptions = {},
): LargeMailboxSummary {
  const count = options.count ?? 100_000;
  const seed = options.seed ?? 1;
  const random = prng(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
  const newest = (options.newest ?? new Date(Date.UTC(2026, 9, 1))).getTime();
  const span = (options.spanDays ?? 730) * 86_400_000;
  const replyRatio = options.replyRatio ?? 0.3;
  const me: Address = { name: 'Test User', email: fake.address };

  const people: Address[] = [];
  for (let i = 0; i < 200; i += 1) {
    const first = FIRST[i % FIRST.length] as string;
    const last = LAST[Math.floor(i / FIRST.length) % LAST.length] as string;
    people.push({
      name: `${first} ${last}`,
      email: `${first.toLowerCase()}.${last.toLowerCase()}${i}@example${i % 7}.test`,
    });
  }
  const labels: Record<string, string> = {};
  for (const name of ['Work', 'Work/Clients', 'Receipts', 'Travel']) {
    labels[name] = fake.labelIdByName(name) ?? fake.createLabel(name);
  }
  const userLabels: Array<[string, number]> = [
    [labels.Work as string, 0.08],
    [labels['Work/Clients'] as string, 0.03],
    [labels.Receipts as string, 0.04],
    [labels.Travel as string, 0.02],
  ];

  const recent: ThreadState[] = [];
  const step = span / count;
  const oldest = newest - span;
  let inbox = 0;
  let unread = 0;
  let threads = 0;
  for (let i = 0; i < count; i += 1) {
    // Strictly increasing, whole-second times (Date headers carry no milliseconds).
    const date = new Date(Math.floor((oldest + i * step + random() * step * 0.9) / 1000) * 1000);
    const sent = random() < 0.1;
    const person = pick(people);
    const words = Array.from({ length: 12 }, () => pick(WORDS)).join(' ');
    const reply = recent.length > 0 && random() < replyRatio ? pick(recent) : null;
    const subject = reply
      ? `Re: ${reply.subject}`
      : `${pick(TOPICS)} ${pick(NOUNS)} ${(i % 997).toString(36)}`;
    const messageId = `<gen.${seed}.${i}@example.test>`;
    const attach = random() < 0.02;
    const input: TestMessageInput = {
      from: sent ? me : person,
      to: sent ? [person] : [me],
      subject,
      date,
      text: `Hi ${person.name?.split(' ')[0] ?? ''}, ${words}. Message ${i}.`,
      messageId,
      ...(reply
        ? {
            inReplyTo: `<gen.${seed}.${reply.ids.at(-1)}@example.test>`,
            references: reply.ids.slice(-10).map((n) => `<gen.${seed}.${n}@example.test>`),
          }
        : {}),
      ...(attach
        ? {
            attachments: [
              {
                filename: `report-${i}.txt`,
                mimeType: 'text/plain',
                content: new TextEncoder().encode(`Report ${i}\n`),
              },
            ],
          }
        : {}),
    };

    const labelIds: string[] = [];
    if (sent) {
      labelIds.push('SENT');
    } else {
      const roll = random();
      if (roll < 0.005) labelIds.push('SPAM');
      else if (roll < 0.015) labelIds.push('TRASH');
      else if (roll < 0.365) labelIds.push('INBOX');
      const category = random();
      labelIds.push(
        (CATEGORIES.find(([, upTo]) => category < upTo) ?? CATEGORIES[0])?.[0] ??
          'CATEGORY_PERSONAL',
      );
      if (random() < (labelIds.includes('INBOX') ? 0.3 : 0.05)) labelIds.push('UNREAD');
      if (random() < 0.15) labelIds.push('IMPORTANT');
    }
    if (random() < 0.03) labelIds.push('STARRED');
    for (const [label, share] of userLabels) if (random() < share) labelIds.push(label);

    const id = fake.loadMessage(input, {
      labelIds,
      ...(reply ? { threadId: reply.id } : {}),
    });
    if (labelIds.includes('INBOX')) inbox += 1;
    if (labelIds.includes('UNREAD')) unread += 1;
    if (reply) {
      reply.ids.push(String(i));
    } else {
      threads += 1;
      recent.push({ id, subject, ids: [String(i)] });
      if (recent.length > 50) recent.shift();
    }
  }
  fake.finishLoad();
  return {
    count,
    threads,
    inbox,
    unread,
    labels,
    oldest: new Date(oldest),
    newest: new Date(newest),
  };
}
