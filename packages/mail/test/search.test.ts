// SPDX-License-Identifier: AGPL-3.0-only

import { SearchResponse } from '@cophrase/contracts';
import { type DatabaseHandle, type LocalIdentity } from '@cophrase/db';
import type { ProviderMessage } from '@cophrase/mail-providers';
import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MailModuleOptions } from '../src/options.ts';
import {
  updateCoverage,
  upsertBodies,
  upsertFolders,
  upsertMessages,
  type MailboxRef,
} from '../src/repository.ts';
import { searchLocal } from '../src/search/execute.ts';
import { lowerBound, needsBodies, parseSearchQuery } from '../src/search/parser.ts';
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

describe('search query parser', () => {
  it('parses operators, phrases and negation', () => {
    expect(
      parseSearchQuery(
        'budget "weekly report" -draft from:alice to:Bob subject:"Q3 plan" has:attachment -has:list is:unread -is:starred label:Projects in:inbox before:2026/02/01 after:2025-12-31',
      ).clauses,
    ).toEqual([
      { kind: 'text', value: 'budget', phrase: false, negated: false },
      { kind: 'text', value: 'weekly report', phrase: true, negated: false },
      { kind: 'text', value: 'draft', phrase: false, negated: true },
      { kind: 'from', value: 'alice', negated: false },
      { kind: 'to', value: 'Bob', negated: false },
      { kind: 'subject', value: 'Q3 plan', negated: false },
      { kind: 'has', value: 'attachment', negated: false },
      { kind: 'has', value: 'list', negated: true },
      { kind: 'is', value: 'unread', negated: false },
      { kind: 'is', value: 'starred', negated: true },
      { kind: 'label', value: 'Projects', negated: false },
      { kind: 'in', value: 'inbox', negated: false },
      { kind: 'before', value: new Date('2026-02-01T00:00:00Z'), negated: false },
      { kind: 'after', value: new Date('2025-12-31T00:00:00Z'), negated: false },
    ]);
  });

  it('treats unknown operators, bad values and stray characters as text', () => {
    expect(
      parseSearchQuery('foo:bar has:pdf is:muted before:yesterday - "unterminated').clauses,
    ).toEqual([
      { kind: 'text', value: 'foo:bar', phrase: false, negated: false },
      { kind: 'text', value: 'has:pdf', phrase: false, negated: false },
      { kind: 'text', value: 'is:muted', phrase: false, negated: false },
      { kind: 'text', value: 'before:yesterday', phrase: false, negated: false },
      { kind: 'text', value: '-', phrase: false, negated: false },
      { kind: 'text', value: 'unterminated', phrase: false, negated: false },
    ]);
    expect(parseSearchQuery('   ').clauses).toEqual([]);
    expect(parseSearchQuery('before:2026/02/30').clauses[0]).toMatchObject({ kind: 'text' });
    expect(parseSearchQuery('FROM:x IS:UNREAD').clauses).toEqual([
      { kind: 'from', value: 'x', negated: false },
      { kind: 'is', value: 'unread', negated: false },
    ]);
  });

  it('classifies body versus header queries and finds the lower date bound', () => {
    expect(needsBodies(parseSearchQuery('from:alice is:unread'))).toBe(false);
    expect(needsBodies(parseSearchQuery('from:alice invoice'))).toBe(true);
    expect(lowerBound(parseSearchQuery('after:2025/01/01 after:2025/06/01'))).toEqual(
      new Date('2025-06-01T00:00:00Z'),
    );
    expect(lowerBound(parseSearchQuery('-before:2025/03/01'))).toEqual(
      new Date('2025-03-01T00:00:00Z'),
    );
    expect(lowerBound(parseSearchQuery('before:2025/03/01'))).toBeUndefined();
  });
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`search on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let app: FastifyInstance;
    let identity: LocalIdentity;
    let mailbox: MailboxRef;
    const providerSearch = vi.fn<NonNullable<MailModuleOptions['providerSearch']>>(() =>
      Promise.resolve([]),
    );

    const search = async (q: string, extra = '') => {
      const { status, body } = await getJson<SearchResponse>(
        app,
        `/v1/mail/search?q=${encodeURIComponent(q)}${extra}`,
      );
      expect(status).toBe(200);
      return SearchResponse.parse(body);
    };
    const subjects = async (q: string) =>
      (await search(q)).threads.map((thread) => thread.subject).sort();

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
      ({ app, identity } = await createMailApp(handle, { providerSearch }));
      mailbox = await addMailbox(handle, identity);
      await handle.db.transaction((tx) => upsertFolders(tx, mailbox, GMAIL_FOLDERS));
      const at = (day: number) => new Date(Date.UTC(2026, 0, day, 12));
      const fixtures: ProviderMessage[] = [
        message({
          providerMessageId: 'a',
          subject: 'Budget review',
          from: { name: 'Alice Smith', email: 'alice@corp.example' },
          to: [{ name: 'Bob', email: 'bob@corp.example' }],
          internalDate: at(5),
          unread: true,
        }),
        message({
          providerMessageId: 'b',
          subject: 'Weekly report',
          from: { email: 'carol@corp.example' },
          internalDate: at(10),
          attachments: [attachment()],
          folders: ['INBOX', 'Label_1'],
        }),
        message({
          providerMessageId: 'c',
          subject: 'Lunch',
          from: { email: 'alice@corp.example' },
          internalDate: at(15),
          starred: true,
          folders: ['INBOX', 'Label_2'],
        }),
        message({
          providerMessageId: 'd',
          subject: 'Spam offer',
          from: { email: 'spam@bad.example' },
          internalDate: at(16),
          folders: ['SPAM'],
        }),
        message({
          providerMessageId: 'e',
          subject: 'Old budget',
          from: { email: 'dave@corp.example' },
          internalDate: at(2),
          folders: ['SENT'],
        }),
        message({
          providerMessageId: 'f',
          providerThreadId: 't-a',
          subject: 'Re: Budget review',
          from: { email: 'bob@corp.example' },
          internalDate: at(6),
        }),
      ];
      await handle.db.transaction((tx) => upsertMessages(tx, mailbox, fixtures));
      await handle.db.transaction((tx) =>
        upsertBodies(tx, mailbox, [
          {
            providerMessageId: 'a',
            html: null,
            text: 'Please review the quarterly budget numbers before Friday.',
          },
          {
            providerMessageId: 'b',
            html: null,
            text: 'Attached is the weekly report with the budget appendix.',
          },
          { providerMessageId: 'c', html: null, text: 'Want to grab lunch on Friday?' },
          { providerMessageId: 'd', html: null, text: 'Cheap budget pills' },
          { providerMessageId: 'e', html: null, text: 'Last year budget, final.' },
        ]),
      );
      await handle.db.transaction((tx) =>
        updateCoverage(tx, mailbox, { metadataSince: at(1), bodiesSince: at(1) }),
      );
      // A mailing-list message (List-Id stored at ingest).
      await handle.db.execute(
        sql`update mail.messages set list_id = 'lunch.list.example' where subject = 'Lunch'`,
      );
    });

    it('tells mailing-list mail from people with has:list', async () => {
      expect(await subjects('has:list')).toEqual(['Lunch']);
      expect(await subjects('in:inbox -has:list')).toEqual(['Budget review', 'Weekly report']);
    });
    afterAll(async () => {
      await app?.close();
      await handle?.close();
    });

    it('matches full text over body, subject and sender, leaving spam out', async () => {
      expect(await subjects('budget')).toEqual(['Budget review', 'Old budget', 'Weekly report']);
      expect(await subjects('friday')).toEqual(['Budget review', 'Lunch']);
      expect(await subjects('carol')).toEqual(['Weekly report']);
      expect(await subjects('"quarterly budget"')).toEqual(['Budget review']);
      expect(await subjects('"budget quarterly"')).toEqual([]);
      expect(await subjects('budget in:spam')).toEqual(['Spam offer']);
      expect(await subjects('budget in:anywhere')).toHaveLength(4);
    });

    it('applies header operators and combines them', async () => {
      expect(await subjects('from:alice')).toEqual(['Budget review', 'Lunch']);
      expect(await subjects('from:"alice smith"')).toEqual(['Budget review']);
      expect(await subjects('to:bob')).toEqual(['Budget review']);
      expect(await subjects('subject:report')).toEqual(['Weekly report']);
      expect(await subjects('has:attachment')).toEqual(['Weekly report']);
      expect(await subjects('is:unread')).toEqual(['Budget review']);
      expect(await subjects('is:starred')).toEqual(['Lunch']);
      expect(await subjects('label:projects')).toEqual(['Weekly report']);
      expect(await subjects('label:projects/alpha')).toEqual(['Lunch']);
      expect(await subjects('in:sent')).toEqual(['Old budget']);
      expect(await subjects('after:2026/01/09 before:2026/01/16')).toEqual([
        'Lunch',
        'Weekly report',
      ]);
      expect(await subjects('budget from:alice is:unread')).toEqual(['Budget review']);
      expect(await subjects('budget -from:alice')).toEqual(['Old budget', 'Weekly report']);
      expect(await subjects('budget -report')).toEqual(['Budget review', 'Old budget']);
      expect(await subjects('from:%')).toEqual([]);
    });

    it('reports complete coverage inside the windows and partial beyond them', async () => {
      providerSearch.mockClear();
      expect(await search('budget after:2026/01/03')).toMatchObject({
        coverage: 'complete',
        providerFallback: false,
      });
      expect(providerSearch).not.toHaveBeenCalled();
      const partial = await search('budget');
      expect(partial).toMatchObject({ coverage: 'partial', providerFallback: true });
      expect(providerSearch).toHaveBeenCalledWith(
        expect.objectContaining({
          mailboxId: mailbox.id,
          query: 'budget',
          organizationId: identity.organizationId,
        }),
      );
      // Header-only queries use the metadata window; body queries the bodies window.
      await handle.db.transaction((tx) =>
        updateCoverage(tx, mailbox, {
          metadataComplete: true,
          bodiesSince: new Date(Date.UTC(2026, 0, 8)),
        }),
      );
      expect((await search('from:alice')).coverage).toBe('complete');
      expect((await search('lunch after:2026/01/03')).coverage).toBe('partial');
      expect((await search('lunch after:2026/01/09')).coverage).toBe('complete');
      await handle.db.transaction((tx) =>
        updateCoverage(tx, mailbox, {
          metadataComplete: false,
          bodiesSince: new Date(Date.UTC(2026, 0, 1)),
        }),
      );
    });

    it('stores provider results outside the window and merges them into the page', async () => {
      providerSearch.mockImplementationOnce(() =>
        Promise.resolve([
          message({
            providerMessageId: 'remote-1',
            subject: 'Ancient budget memo',
            internalDate: new Date('2019-05-01T00:00:00Z'),
          }),
        ]),
      );
      const result = await search('memo');
      expect(result).toMatchObject({ coverage: 'partial', providerFallback: true });
      expect(result.threads.map((thread) => thread.subject)).toEqual(['Ancient budget memo']);
      // Stored: a header query now finds it locally too.
      expect(await subjects('subject:ancient')).toEqual(['Ancient budget memo']);
      // A failing provider leaves local results and reports no fallback.
      providerSearch.mockImplementationOnce(() =>
        Promise.reject(Object.assign(new Error('network down'), { code: 'network' })),
      );
      expect(await search('lunch')).toMatchObject({
        coverage: 'partial',
        providerFallback: false,
        threads: [{ subject: 'Lunch' }],
      });
    });

    it('spreads fallback results over pages in order, each once', async () => {
      const day = (d: number, h = 12) => new Date(Date.UTC(2026, 0, d, h));
      const local = [20, 21, 22].map((d) =>
        message({ providerMessageId: `zl${d}`, subject: `Local zebra ${d}`, internalDate: day(d) }),
      );
      await handle.db.transaction((tx) => upsertMessages(tx, mailbox, local));
      await handle.db.transaction((tx) =>
        upsertBodies(
          tx,
          mailbox,
          local.map((m) => ({ providerMessageId: m.providerMessageId, html: null, text: 'zebra' })),
        ),
      );
      providerSearch.mockImplementationOnce(() =>
        Promise.resolve([
          message({ providerMessageId: 'zr1', subject: 'Remote newest', internalDate: day(25) }),
          message({
            providerMessageId: 'zr2',
            subject: 'Remote middle',
            internalDate: day(20, 18),
          }),
          message({
            providerMessageId: 'zr3',
            subject: 'Remote oldest',
            internalDate: new Date('2019-01-01T00:00:00Z'),
          }),
        ]),
      );
      const subjectsInOrder: string[] = [];
      let after: string | null = null;
      for (let page = 0; page < 10; page += 1) {
        const result: SearchResponse = await search(
          'zebra',
          `&limit=2${after ? `&after=${after}` : ''}`,
        );
        expect(result.threads.length).toBeLessThanOrEqual(2);
        subjectsInOrder.push(...result.threads.map((thread) => thread.subject));
        after = result.next;
        if (!after) break;
      }
      expect(subjectsInOrder).toEqual([
        'Remote newest',
        'Local zebra 22',
        'Local zebra 21',
        'Remote middle',
        'Local zebra 20',
        'Remote oldest',
      ]);
      // The provider ran on the first page only.
      expect(providerSearch.mock.calls.filter((call) => call[0].query === 'zebra')).toHaveLength(1);
    });

    it('pages results by sort key', async () => {
      const first = await search('budget in:anywhere', '&limit=2');
      expect(first.threads).toHaveLength(2);
      expect(first.next).not.toBeNull();
      const second = await search('budget in:anywhere', `&limit=2&after=${first.next}`);
      const all = [...first.threads, ...second.threads].map((thread) => thread.subject);
      expect(new Set(all).size).toBe(all.length);
      expect(all.length).toBeGreaterThanOrEqual(4);
    });

    it('returns the same results through the common-term guard', async () => {
      const queries = ['budget', 'from:corp', 'friday -lunch', 'is:read', 'budget in:anywhere'];
      for (const q of queries) {
        const parsed = parseSearchQuery(q);
        const scope = { organizationId: mailbox.organizationId, mailboxIds: [mailbox.id] };
        const selective = await searchLocal(handle.db, parsed, scope, undefined, 50);
        expect(selective.plan).toBe('selective');
        const collected: string[] = [];
        let after: { at: number; id: string } | undefined;
        for (let page = 0; page < 20; page += 1) {
          const guarded = await searchLocal(handle.db, parsed, scope, after, 1, {
            commonTermCap: 0,
            scanLimit: 2,
          });
          expect(guarded.plan).toBe('guarded');
          collected.push(...guarded.threads.map((thread) => thread.id));
          if (!guarded.next) break;
          after = guarded.next;
        }
        expect(collected).toEqual(selective.threads.map((thread) => thread.id));
      }
    });

    it('rejects an empty query and an unknown mailbox', async () => {
      expect((await getJson(app, '/v1/mail/search?q=')).status).toBe(400);
      expect(
        (await getJson(app, '/v1/mail/search?q=x&mailboxId=mbx_01h00000000000000000000000')).status,
      ).toBe(404);
      expect((await search('   ')).threads).toEqual([]);
    });
  });
}
