// SPDX-License-Identifier: AGPL-3.0-only

// 100k-message responsiveness on PGlite: list windows p95 < 20 ms,
// thread open p95 < 100 ms including sanitize, and local search p95 < 200 ms through the HTTP
// routes. Synthetic data is bulk-loaded with
// SQL (the repository's write path is timed separately on top of it). Slow: runs only with
// PERF=1 (`PERF=1 pnpm --filter @cophrase/mail exec vitest run test/perf.test.ts`).
import {
  MAIL_COMMANDS,
  type MessageBody,
  type ThreadDetail,
  type ThreadListResponse,
} from '@cophrase/contracts';
import { type DatabaseHandle, type LocalIdentity } from '@cophrase/db';
import { createTestPglite } from '@cophrase/db/testing';
import { newId, type Id } from '@cophrase/ids';
import { createSanitizer } from '@cophrase/sanitize';
import { buildCorpus } from '@cophrase/sanitize/testing';
import { moduleMigrations } from '@cophrase/server';
import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { performance } from 'node:perf_hooks';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mailModule } from '../src/module.ts';
import { sanitizerFrom } from '../src/options.ts';
import {
  inBatches,
  repairLabelCounts,
  updateCoverage,
  upsertFolders,
  upsertMessages,
  type MailboxRef,
} from '../src/repository.ts';
import { addMailbox, createMailApp, GMAIL_FOLDERS, message } from './helpers.ts';

const MESSAGES = Number(process.env.MAIL_PERF_MESSAGES ?? 100_000);
const THREADS = Math.round(MESSAGES * 0.4);
const BODY_SHARE = 0.3;
/** The newest bodies also get HTML (the fidelity corpus), for thread open with sanitize. */
const HTML_BODIES = 1_000;
const HTML_SAMPLES = buildCorpus().map((email) => email.html);

/** Deterministic pseudo-random numbers. */
function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const VOCABULARY = Array.from({ length: 3000 }, (_, index) => `w${index.toString(36)}`);
const COMMON = ['the', 'and', 'meeting', 'update'];

function p95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!;
}

async function timed(times: number, fn: (index: number) => Promise<void>): Promise<number[]> {
  const samples: number[] = [];
  for (let index = 0; index < times; index += 1) {
    const start = performance.now();
    await fn(index);
    samples.push(performance.now() - start);
  }
  return samples;
}

describe.skipIf(!process.env.PERF)(`mail at ${MESSAGES} messages on PGlite`, () => {
  let handle: DatabaseHandle;
  let app: FastifyInstance;
  let identity: LocalIdentity;
  let mailbox: MailboxRef;
  const report: Record<string, string> = {};

  beforeAll(async () => {
    handle = await createTestPglite({ modules: moduleMigrations([mailModule]) });
    // Sanitizer as the desktop utility process wires it.
    ({ app, identity } = await createMailApp(handle, {
      sanitize: sanitizerFrom(createSanitizer({ policyVersion: '1' })),
      sanitizePolicyVersion: 1,
      blobUrl: (path) => `cophrase://${path.replace(/^\/v1\//, '')}`,
    }));
    mailbox = await addMailbox(handle, identity);
    const { labelIds } = await handle.db.transaction((tx) =>
      upsertFolders(tx, mailbox, GMAIL_FOLDERS),
    );
    const inbox = labelIds.get('INBOX')!;
    const sent = labelIds.get('SENT')!;
    const trash = labelIds.get('TRASH')!;
    const projects = labelIds.get('Label_1')!;
    const random = rng(42);
    const now = Date.UTC(2026, 9, 1);
    const span = 365 * 86_400_000;
    const loadStart = performance.now();

    // Threads: newest first, each with 1..5 messages; a thread's messages share its labels.
    const threadIds: Id<'thr'>[] = [];
    const threadTimes: number[] = [];
    for (let index = 0; index < THREADS; index += 1) {
      threadIds.push(newId('thr'));
      threadTimes.push(now - Math.floor((index / THREADS) * span) - Math.floor(random() * 60_000));
    }
    const perThread = new Array<number>(THREADS).fill(1);
    for (let extra = THREADS; extra < MESSAGES; extra += 1)
      perThread[Math.floor(random() * THREADS)]! += 1;

    type Row = {
      id: Id<'msg'>;
      thread: number;
      at: number;
      from: string;
      subject: string;
      unread: boolean;
      starred: boolean;
    };
    const rows: Row[] = [];
    const threadLabelSets: Id<'lbl'>[][] = [];
    for (let thread = 0; thread < THREADS; thread += 1) {
      const roll = random();
      const set: Id<'lbl'>[] = roll < 0.02 ? [trash] : roll < 0.12 ? [sent] : [inbox];
      if (random() < 0.15) set.push(projects);
      threadLabelSets.push(set);
      for (let k = 0; k < perThread[thread]!; k += 1) {
        rows.push({
          id: newId('msg'),
          thread,
          at: threadTimes[thread]! - k * 3_600_000,
          from: `sender${Math.floor(random() * 2000)}@domain${Math.floor(random() * 300)}.example`,
          subject: `${VOCABULARY[Math.floor(random() * 500)]} ${COMMON[Math.floor(random() * COMMON.length)]} ${VOCABULARY[Math.floor(random() * 3000)]}`,
          unread: random() < 0.2,
          starred: random() < 0.03,
        });
      }
    }

    // Threads first (messages reference them).
    for (let start = 0; start < THREADS; start += 10_000) {
      const index = threadIds.slice(start, start + 10_000).map((_, offset) => start + offset);
      await handle.db.execute(sql`
        insert into mail.threads (id, organization_id, mailbox_id, provider_thread_id, last_message_at, label_ids, in_all, revision)
        select t.id, ${mailbox.organizationId}, ${mailbox.id}, t.id, t.at, string_to_array(t.labels, ','), t.labels not like ${`%${trash}%`}, 0
        from json_to_recordset(${JSON.stringify(
          index.map((i) => ({
            id: threadIds[i],
            at: new Date(threadTimes[i]!).toISOString(),
            labels: threadLabelSets[i]!.join(','),
          })),
        )}::json) as t(id text, at timestamptz, labels text)`);
    }
    for (let start = 0; start < rows.length; start += 10_000) {
      const slice = rows.slice(start, start + 10_000);
      await handle.db.execute(sql`
        insert into mail.messages (id, organization_id, mailbox_id, thread_id, provider_message_id, provider_thread_id,
          addresses, search_from, search_to, subject, snippet, internal_date, unread, starred, revision)
        select m.id, ${mailbox.organizationId}, ${mailbox.id}, m.thread_id, m.id, m.thread_id,
          jsonb_build_object('from', jsonb_build_object('email', m.sender), 'to', jsonb_build_array(jsonb_build_object('email', 'me@example.com')), 'cc', '[]'::jsonb, 'bcc', '[]'::jsonb, 'replyTo', '[]'::jsonb),
          m.sender || ' ' || translate(m.sender, '@.', '  '), 'me@example.com', m.subject, left(m.subject, 40), m.at, m.unread, m.starred, 1
        from json_to_recordset(${JSON.stringify(
          slice.map((r) => ({
            id: r.id,
            thread_id: threadIds[r.thread],
            sender: r.from,
            subject: r.subject,
            at: new Date(r.at).toISOString(),
            unread: r.unread,
            starred: r.starred,
          })),
        )}::json) as m(id text, thread_id text, sender text, subject text, at timestamptz, unread bool, starred bool)`);
      const memberships = slice.flatMap((r) =>
        threadLabelSets[r.thread]!.map((label) => [r.id, label] as const),
      );
      await handle.db.execute(sql`
        insert into mail.message_labels (message_id, label_id, mailbox_id)
        select x.m, x.l, ${mailbox.id}
        from json_to_recordset(${JSON.stringify(memberships.map(([m, l]) => ({ m, l })))}::json) as x(m text, l text)`);
    }
    // Bodies for the newest share (the body window).
    const withBodies = rows.filter((row) => row.at >= now - span * BODY_SHARE);
    for (let start = 0; start < withBodies.length; start += 5_000) {
      const slice = withBodies.slice(start, start + 5_000);
      const texts = slice.map(() => {
        const words: string[] = [];
        for (let w = 0; w < 60; w += 1) {
          const roll = random();
          words.push(
            roll < 0.25
              ? COMMON[Math.floor(random() * COMMON.length)]!
              : VOCABULARY[Math.floor(random() ** 2 * 3000)]!,
          );
        }
        return words.join(' ');
      });
      await handle.db.execute(sql`
        insert into mail.message_bodies (message_id, organization_id, mailbox_id, html, text, content_hash, search_subject, search_from)
        select b.id, ${mailbox.organizationId}, ${mailbox.id}, b.html, b.text, md5(coalesce(b.html, '') || b.text), m.subject, m.search_from
        from json_to_recordset(${JSON.stringify(
          slice.map((r, i) => ({
            id: r.id,
            text: texts[i],
            // Distinct per message, so every open sanitizes (no body-cache hits).
            html:
              start + i < HTML_BODIES
                ? HTML_SAMPLES[(start + i) % HTML_SAMPLES.length]!.replace(
                    '</body>',
                    `<p>${r.id}</p></body>`,
                  )
                : null,
          })),
        )}::json) as b(id text, text text, html text)
        join mail.messages m on m.id = b.id`);
    }
    // Thread summaries and per-label rows, as the recompute would produce them.
    await handle.db.execute(sql`
      update mail.threads t set subject = s.subject, snippet = s.subject, message_count = s.n, unread_count = s.unread,
        starred = s.starred, participants = s.participants, revision = 1
      from (select thread_id, count(*)::int as n, count(*) filter (where unread)::int as unread, bool_or(starred) as starred,
              min(subject) as subject, jsonb_agg(distinct addresses -> 'from') as participants
            from mail.messages group by thread_id) s
      where s.thread_id = t.id`);
    await handle.db.execute(sql`
      insert into mail.thread_labels (thread_id, label_id, organization_id, mailbox_id, system_id, last_message_at, unread)
      select t.id, l.id, t.organization_id, t.mailbox_id, l.system_id, t.last_message_at, t.unread_count > 0
      from mail.threads t join mail.labels l on l.id = any(t.label_ids)`);
    await handle.db.execute(
      sql`update mail.mailboxes set message_count = ${rows.length} where id = ${mailbox.id}`,
    );
    await handle.db.transaction((tx) => repairLabelCounts(tx, mailbox));
    await handle.db.transaction((tx) =>
      updateCoverage(tx, mailbox, { metadataComplete: true, bodiesComplete: true }),
    );
    await handle.db.execute(sql`analyze`);
    report.load = `${rows.length} messages, ${THREADS} threads, ${withBodies.length} bodies in ${Math.round(performance.now() - loadStart)} ms`;
  }, 900_000);

  afterAll(async () => {
    process.stderr.write(
      `\nmail perf (PGlite)\n${Object.entries(report)
        .map(([k, v]) => `  ${k}: ${v}`)
        .join('\n')}\n`,
    );
    await app?.close();
    await handle?.close();
  });

  it('serves list windows under 20 ms p95 and opens threads under 100 ms p95', async () => {
    const get = async (url: string) => {
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(200);
      return response.json<ThreadListResponse>();
    };
    // Cursors spread through the inbox, collected by paging once.
    const cursors: string[] = [];
    let after: string | null = null;
    for (let page = 0; page < 40; page += 1) {
      const body: ThreadListResponse = await get(
        `/v1/mail/threads?view=inbox&mailboxId=${mailbox.id}&limit=200${after ? `&after=${after}` : ''}`,
      );
      after = body.next;
      if (!after) break;
      cursors.push(after);
    }
    const label = await handle.db.execute<{ id: string }>(
      sql`select id from mail.labels where provider_id = 'Label_1' and mailbox_id = ${mailbox.id}`,
    );
    const labelId = ((label as { rows: { id: string }[] }).rows ?? (label as { id: string }[]))[0]!
      .id;
    const views = [
      `view=inbox&mailboxId=${mailbox.id}`,
      'view=inbox',
      'view=all',
      `view=unread&mailboxId=${mailbox.id}`,
      'view=starred',
      `view=label:${labelId}`,
      'view=sent',
    ];
    const results: Record<string, number> = {};
    for (const view of views) {
      await get(`/v1/mail/threads?${view}&limit=50`);
      const samples = await timed(60, async (index) => {
        const cursor = index % 3 === 0 ? undefined : cursors[index % cursors.length];
        await get(
          `/v1/mail/threads?${view}&limit=50${cursor && view.startsWith('view=inbox&') ? `&after=${cursor}` : ''}`,
        );
      });
      results[view.split('&')[0]! + (view.includes('mailboxId') ? ' (mailbox)' : '')] =
        p95(samples);
    }
    const counts = await timed(40, async (index) => {
      await get(`/v1/mail/threads/count?${views[index % views.length]}`);
    });
    const threadIds = (
      await get(
        `/v1/mail/threads?view=inbox&mailboxId=${mailbox.id}&limit=200&after=${cursors[10]}`,
      )
    ).threads.map((t) => t.id);
    const positions = await timed(40, async (index) => {
      await get(
        `/v1/mail/threads/position?view=inbox&mailboxId=${mailbox.id}&threadId=${threadIds[index % threadIds.length]}`,
      );
    });
    const detail = await timed(40, async (index) => {
      await get(`/v1/mail/threads/${threadIds[index % threadIds.length]}`);
    });
    // Opening a thread: its detail, then every message's body, sanitized (cold: each thread
    // once, so nothing comes from the sanitized-body cache).
    const newest = (await get(`/v1/mail/threads?view=inbox&mailboxId=${mailbox.id}&limit=200`))
      .threads;
    let sanitized = 0;
    const open = await timed(60, async (index) => {
      const thread = await app.inject({ url: `/v1/mail/threads/${newest[index]!.id}` });
      expect(thread.statusCode).toBe(200);
      for (const message of thread.json<ThreadDetail>().messages) {
        const response = await app.inject({ url: `/v1/mail/messages/${message.id}/body` });
        expect(response.statusCode).toBe(200);
        if (response.json<MessageBody>().html) sanitized += 1;
      }
    });
    for (const [view, value] of Object.entries(results))
      report[`list ${view} p95`] = `${value.toFixed(1)} ms`;
    report['count p95'] = `${p95(counts).toFixed(1)} ms`;
    report['position p95'] = `${p95(positions).toFixed(1)} ms`;
    report['thread detail p95'] = `${p95(detail).toFixed(1)} ms`;
    report['thread open with sanitize p95'] =
      `${p95(open).toFixed(1)} ms (${sanitized} HTML bodies in 60 threads)`;
    for (const value of Object.values(results)) expect(value).toBeLessThan(20);
    expect(sanitized).toBeGreaterThanOrEqual(60);
    expect(p95(open)).toBeLessThan(100);
  });

  it('serves view windows with held threads and index-backed splits under 20 ms p95', async () => {
    const get = async (url: string) => {
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode, response.body).toBe(200);
      return response.json<ThreadListResponse>();
    };
    const command = async (type: string, payload: object) => {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: { id: newId('cmd'), type, payload },
      });
      expect(response.json<{ status: string }>().status).toBe('applied');
    };
    // 2% of threads held since a manual check-in an hour ago, 1% snoozed (hidden).
    const checkIn = new Date(Date.now() - 3_600_000);
    await handle.db.execute(sql`
      insert into mail.thread_states (user_id, thread_id, organization_id, mailbox_id, held_since, snoozed_until)
      select ${identity.userId}, t.id, t.organization_id, t.mailbox_id,
        case when n % 50 = 0 then now() end,
        case when n % 100 = 1 then now() + interval '1 day' end
      from (select id, organization_id, mailbox_id, row_number() over (order by sort_at desc) as n
            from mail.threads) t
      where n % 50 = 0 or n % 100 = 1`);
    await handle.db.execute(sql`
      insert into public.user_settings (organization_id, user_id, key, value)
      values (${identity.organizationId}, ${identity.userId}, 'home', ${JSON.stringify({
        checkIns: { enabled: true, times: [], timeZone: 'UTC' },
        manualCheckInAt: checkIn.toISOString(),
      })}::jsonb)`);
    const label = await handle.db.execute<{ id: string }>(
      sql`select id from mail.labels where provider_id = 'Label_1' and mailbox_id = ${mailbox.id}`,
    );
    const labelId = ((label as { rows: { id: string }[] }).rows ?? (label as { id: string }[]))[0]!
      .id;
    const projects = newId('vw');
    const starred = newId('vw');
    const unreadInbox = newId('vw');
    await command(MAIL_COMMANDS.createView, {
      id: projects,
      name: 'Projects',
      query: {
        raw: 'label:projects',
        clauses: [{ kind: 'label_id', value: labelId, negated: false }],
      },
    });
    await command(MAIL_COMMANDS.createView, {
      id: starred,
      name: 'Starred',
      query: { raw: 'is:starred', clauses: [{ kind: 'is', value: 'starred', negated: false }] },
    });
    await command(MAIL_COMMANDS.createView, {
      id: unreadInbox,
      name: 'Unread inbox',
      query: {
        raw: 'in:inbox is:unread',
        clauses: [
          { kind: 'in', value: 'inbox', negated: false },
          { kind: 'is', value: 'unread', negated: false },
        ],
      },
    });
    await handle.db.execute(sql`
      insert into public.user_settings (organization_id, user_id, key, value)
      values (${identity.organizationId}, ${identity.userId}, 'layout', ${JSON.stringify({
        splits: [projects, starred],
      })}::jsonb)`);
    await handle.db.execute(sql`analyze`);

    const views = [
      'view=inbox',
      `view=inbox&mailboxId=${mailbox.id}`,
      `view=split:${projects}`,
      `view=split:${starred}`,
      'view=other',
      `view=view:${unreadInbox}`,
      'view=held',
    ];
    const name = (view: string) =>
      view
        .replace(`split:${projects}`, 'split:label')
        .replace(`split:${starred}`, 'split:starred')
        .replace(`view:${unreadInbox}`, 'view:inbox+unread')
        .replace(/&mailboxId=.*/, ' (mailbox)');
    const results: Record<string, number> = {};
    for (const view of views) {
      const first = await get(`/v1/mail/threads?${view}&limit=50`);
      // Deeper windows: walk a few pages and time windows after those cursors too.
      const cursors: (string | undefined)[] = [undefined];
      let after = first.next;
      for (let page = 0; page < 6 && after; page += 1) {
        cursors.push(after);
        after = (await get(`/v1/mail/threads?${view}&limit=200&after=${after}`)).next;
      }
      const samples = await timed(60, async (index) => {
        const cursor = cursors[index % cursors.length];
        await get(`/v1/mail/threads?${view}&limit=50${cursor ? `&after=${cursor}` : ''}`);
      });
      results[name(view)] = p95(samples);
    }
    const counts: Record<string, number> = {};
    for (const view of views) {
      const samples = await timed(20, async () => {
        const response = await app.inject({ url: `/v1/mail/threads/count?${view}` });
        expect(response.statusCode).toBe(200);
      });
      counts[name(view)] = p95(samples);
    }
    const held = await app.inject({ url: '/v1/mail/threads/count?view=held' });
    report['held threads'] = String(held.json<{ total: number }>().total);
    for (const [view, value] of Object.entries(results))
      report[`views: list ${view} p95`] = `${value.toFixed(1)} ms`;
    for (const [view, value] of Object.entries(counts))
      report[`views: count ${view} p95`] = `${value.toFixed(1)} ms`;
    for (const value of Object.values(results)) expect(value).toBeLessThan(20);
    for (const value of Object.values(counts)) expect(value).toBeLessThan(50);
  });

  it('answers local search under 200 ms p95', async () => {
    const queries = [
      'w1', // frequent vocabulary word
      'w2bk', // rare word
      'the', // common term (guard)
      'meeting update',
      '"the meeting"',
      'from:sender17',
      'from:domain42 w3',
      'subject:w1a',
      'is:unread w5',
      'label:projects',
      'w2 -the',
      'after:2026/06/01 before:2026/07/01 w4',
      'is:starred',
      'nonexistentword',
    ];
    const perQuery: Record<string, number> = {};
    const all: number[] = [];
    for (const q of queries) {
      const url = `/v1/mail/search?q=${encodeURIComponent(q)}&limit=50`;
      const warm = await app.inject({ method: 'GET', url });
      expect(warm.statusCode).toBe(200);
      const samples = await timed(15, async () => {
        await app.inject({ method: 'GET', url });
      });
      perQuery[q] = p95(samples);
      all.push(...samples);
    }
    report['search p95 (all queries)'] = `${p95(all).toFixed(1)} ms`;
    for (const [q, value] of Object.entries(perQuery))
      report[`search "${q}" p95`] = `${value.toFixed(1)} ms`;
    expect(p95(all)).toBeLessThan(200);
  });

  it('writes a 100-message sync batch in a short transaction', async () => {
    const batches = Array.from({ length: 10 }, (_, b) =>
      Array.from({ length: 100 }, (_, index) =>
        message({
          providerMessageId: `perf-${b}-${index}`,
          providerThreadId: `perf-t-${b}-${index % 40}`,
          internalDate: new Date(Date.UTC(2026, 9, 2, 0, b, index)),
        }),
      ),
    );
    const samples: number[] = [];
    for (const batch of batches) {
      const start = performance.now();
      await inBatches(handle.db, batch, (tx, items) => upsertMessages(tx, mailbox, items));
      samples.push(performance.now() - start);
    }
    report['upsert 100 messages p95'] = `${p95(samples).toFixed(1)} ms`;
  });
});
