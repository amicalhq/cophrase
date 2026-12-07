// SPDX-License-Identifier: AGPL-3.0-only

// Property-style parity: for random mail and random index-backed views (saved views, splits,
// "Other", the check-in hold), the client's `threadInView` agrees with the server's lists for
// every thread it can judge, and it can judge every thread but multi-message threads with a
// spam or trash message.
import { threadInView, type ViewContext } from '@cophrase/client';
import {
  MAIL_COMMANDS,
  ThreadListResponse,
  type ThreadSummary,
  type View,
  type ViewClause,
} from '@cophrase/contracts';
import { userSettings, type DatabaseHandle, type LocalIdentity } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import type { FastifyInstance } from 'fastify';
import type { ProviderMessage } from '@cophrase/mail-providers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { toLabel, toThreadSummary } from '../src/mappers.ts';
import { upsertFolders, upsertMessages, type MailboxRef } from '../src/repository.ts';
import { labels, threadStates, threads } from '../src/schema.ts';
import {
  DRIVERS,
  GMAIL_FOLDERS,
  addMailbox,
  attachment,
  createMailApp,
  createMailDatabase,
  getJson,
  message,
} from './helpers.ts';

function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const FOLDER_SETS = [
  ['INBOX'],
  ['INBOX', 'Label_1'],
  ['Label_1'],
  ['Label_2'],
  ['INBOX', 'Label_2'],
  ['SENT'],
  ['SPAM'],
  ['TRASH'],
  [],
];

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`client and server view parity on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let app: FastifyInstance;
    let identity: LocalIdentity;
    let boxes: MailboxRef[];
    const clock = { now: new Date(Date.UTC(2026, 6, 1, 15, 0)) };
    const random = rng(20261103);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
      ({ app, identity } = await createMailApp(handle, { now: () => clock.now }));
      boxes = [
        await addMailbox(handle, identity, { address: 'me@one.example' }),
        await addMailbox(handle, identity, { address: 'me@two.example' }),
      ];
      for (const [b, box] of boxes.entries()) {
        await handle.db.transaction((tx) => upsertFolders(tx, box, GMAIL_FOLDERS));
        const batch: ProviderMessage[] = [];
        for (let t = 0; t < 45; t += 1) {
          const parts = random() < 0.25 ? 2 : 1;
          for (let m = 0; m < parts; m += 1) {
            batch.push(
              message({
                providerMessageId: `${b}-${t}-${m}`,
                providerThreadId: `${b}-t${t}`,
                internalDate: new Date(Date.UTC(2026, 5, 1) + (t * 2 + m) * 3_600_000 + b * 1000),
                unread: random() < 0.4,
                starred: random() < 0.2,
                attachments: random() < 0.3 ? [attachment({ providerRef: `${b}-${t}-${m}` })] : [],
                folders: pick(FOLDER_SETS),
              }),
            );
          }
        }
        await handle.db.transaction((tx) => upsertMessages(tx, box, batch));
      }
      // Some threads entered the Inbox after the 12:00 check-in, some before.
      const rows = await handle.db.select().from(threads);
      for (const row of rows) {
        if (random() < 0.3) {
          await handle.db.insert(threadStates).values({
            userId: identity.userId,
            threadId: row.id,
            organizationId: identity.organizationId,
            mailboxId: row.mailboxId,
            heldSince: new Date(Date.UTC(2026, 6, 1, random() < 0.5 ? 9 : 13, 0)),
          });
        }
      }
      await handle.db.insert(userSettings).values({
        organizationId: identity.organizationId,
        userId: identity.userId,
        key: 'home',
        value: { checkIns: { enabled: true, times: ['12:00'], timeZone: 'UTC' } },
      });
    });

    afterAll(async () => {
      await app.close();
      await handle.close();
    });

    async function serverIds(view: string, mailboxId?: string): Promise<Set<string>> {
      const ids = new Set<string>();
      let after: string | null = null;
      for (;;) {
        const { status, body } = await getJson<ThreadListResponse>(
          app,
          `/v1/mail/threads?view=${view}&limit=200${mailboxId ? `&mailboxId=${mailboxId}` : ''}${after ? `&after=${after}` : ''}`,
        );
        expect(status, JSON.stringify(body)).toBe(200);
        const page = ThreadListResponse.parse(body);
        for (const thread of page.threads) ids.add(thread.id);
        if (!page.next) return ids;
        after = page.next;
      }
    }

    function randomClause(labelNames: string[]): ViewClause {
      const negated = random() < 0.3;
      switch (Math.floor(random() * 7)) {
        case 0:
          return { kind: 'is', value: pick(['unread', 'read', 'starred'] as const), negated };
        case 1:
          return { kind: 'has', value: 'attachment', negated };
        case 2:
          return { kind: 'mailbox', value: pick(boxes).id, negated };
        case 3:
          return {
            kind: 'in',
            value: pick(['inbox', 'sent', 'spam', 'trash', 'starred', 'anywhere', 'projects']),
            negated,
          };
        case 4:
          return { kind: 'label', value: pick(labelNames), negated };
        default:
          return { kind: 'in', value: 'inbox', negated: false };
      }
    }

    it('agrees on random index-backed views, splits, Other and the hold', async () => {
      const labelRows = (await handle.db.select().from(labels)).map((row) => toLabel(row));
      const labelIdClause = (): ViewClause => ({
        kind: 'label_id',
        value: pick(labelRows).id,
        negated: random() < 0.3,
      });
      const names = ['projects', 'Projects/Alpha', 'INBOX', 'missing'];
      const created: View[] = [];
      for (let v = 0; v < 40; v += 1) {
        const clauses = Array.from({ length: 1 + Math.floor(random() * 3) }, () =>
          random() < 0.15 ? labelIdClause() : randomClause(names),
        );
        const id = newId('vw');
        const response = await app.inject({
          method: 'POST',
          url: '/v1/commands',
          payload: {
            id: newId('cmd'),
            type: MAIL_COMMANDS.createView,
            payload: { id, name: `v${v}`, query: { raw: '', clauses } },
          },
        });
        created.push(response.json<{ result: View }>().result);
      }
      const splits = created.slice(0, 3).map((view) => view.id);
      await handle.db.insert(userSettings).values({
        organizationId: identity.organizationId,
        userId: identity.userId,
        key: 'layout',
        value: { splits, showOther: true, sidebar: [] },
      });

      const summaries: ThreadSummary[] = (await handle.db.select().from(threads)).map(
        toThreadSummary,
      );
      const states = new Map(
        (await handle.db.select().from(threadStates)).map((row) => [
          row.threadId,
          {
            heldSince: row.heldSince?.toISOString() ?? null,
            snoozedUntil: null,
            doneAt: null,
            screen: null,
          },
        ]),
      );
      const context: ViewContext = {
        labels: new Map(labelRows.map((label) => [label.id, label])),
        unifiedMailboxIds: new Set(boxes.map((box) => box.id)),
        readableMailboxIds: new Set(boxes.map((box) => box.id)),
        views: new Map(created.map((view) => [view.id, view])),
        splits,
        hold: { checkpoint: new Date(Date.UTC(2026, 6, 1, 12, 0)), states },
      };

      const sources: { view: string; mailboxId?: Id<'mbx'> }[] = [
        { view: 'inbox' },
        { view: 'inbox', mailboxId: boxes[1]!.id },
        { view: 'held' },
        { view: 'other' },
        ...splits.map((id) => ({ view: `split:${id}` })),
        ...created.map((view) => ({ view: `view:${view.id}` })),
        ...created
          .slice(0, 10)
          .map((view) => ({ view: `view:${view.id}`, mailboxId: boxes[0]!.id })),
      ];
      let judged = 0;
      let unsure = 0;
      for (const source of sources) {
        const server = await serverIds(source.view, source.mailboxId);
        for (const thread of summaries) {
          const client = threadInView(thread, source, context);
          if (client === undefined) {
            unsure += 1;
            // Only a spam or trash message beside others leaves the client unsure.
            expect(thread.messageCount).toBeGreaterThan(1);
            continue;
          }
          judged += 1;
          expect(
            client,
            `${source.view} ${source.mailboxId ?? ''} ${thread.id} ${JSON.stringify(
              created.find((view) => source.view.endsWith(view.id))?.query.clauses,
            )}`,
          ).toBe(server.has(thread.id));
        }
      }
      expect(judged).toBeGreaterThan(sources.length * summaries.length * 0.8);
      expect(unsure).toBeLessThan(judged);
    });
  });
}
