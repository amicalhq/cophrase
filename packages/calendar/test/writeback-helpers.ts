// SPDX-License-Identifier: AGPL-3.0-only

// Write-back test helpers over the calendar harness: commands through `POST /v1/commands`,
// write-back runs driven directly (with or without a real job lease), due times moved by SQL
// (the outbox reads the database clock), the outbox invariant, and notifications.
import { CALENDAR_COMMANDS, type NotificationData } from '@cophrase/contracts';
import { jobs, notifications } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { and, asc, eq, sql } from 'drizzle-orm';
import { expect } from 'vitest';
import type { CommandResult } from '../src/commands/index.ts';
import { eventOps, events } from '../src/schema.ts';
import type { WritebackRunResult } from '../src/writeback/job.ts';
import { rows, type Harness, type MailboxFixture } from './helpers.ts';

export const C = CALENDAR_COMMANDS;

export interface CommandOutcome<T = CommandResult> {
  status: 'applied' | 'rejected';
  result?: T;
  error?: { code: string; message: string; details?: { reason?: string } };
  id: Id<'cmd'>;
}

export async function command<T = CommandResult>(
  h: Harness,
  type: string,
  payload: unknown,
  id: Id<'cmd'> = newId('cmd'),
): Promise<CommandOutcome<T>> {
  const response = await h.app.inject({
    method: 'POST',
    url: '/v1/commands',
    payload: { id, type, payload },
  });
  const body = response.json<{
    status: 'applied' | 'rejected';
    result?: T;
    error?: CommandOutcome['error'];
  }>();
  if (response.statusCode >= 500) throw new Error(`command failed: ${response.body}`);
  return { ...body, id };
}

/** A command that must apply. */
export async function apply<T = CommandResult>(
  h: Harness,
  type: string,
  payload: unknown,
): Promise<T & { commandId: Id<'cmd'> }> {
  const outcome = await command<T>(h, type, payload);
  if (outcome.status !== 'applied') {
    throw new Error(`command ${type} rejected: ${JSON.stringify(outcome.error)}`);
  }
  return { ...(outcome.result as T), commandId: outcome.id };
}

/** Every queued op of the mailbox is due now. */
export async function makeDue(h: Harness, mailbox: MailboxFixture): Promise<void> {
  await h.handle.db
    .update(eventOps)
    .set({ dueAt: sql`now() - interval '1 second'` })
    .where(and(eq(eventOps.mailboxId, mailbox.id), eq(eventOps.state, 'queued')));
}

export async function runWriteback(
  h: Harness,
  mailbox: MailboxFixture,
  options: { token?: string; jobId?: Id<'job'>; signal?: AbortSignal } = {},
): Promise<WritebackRunResult> {
  return h.calendar.writeback!.run(h.handle.db, mailbox.id, {
    lease: {
      token: options.token ?? newId('job'),
      ...(options.jobId ? { jobId: options.jobId } : {}),
    },
    ...(options.signal ? { signal: options.signal } : {}),
    log: { warn: (obj, message) => h.warnings.push({ obj, ...(message ? { message } : {}) }) },
  });
}

/** Makes every op due and runs write-back until nothing is due (at most 10 runs). */
export async function flush(h: Harness, mailbox: MailboxFixture): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await makeDue(h, mailbox);
    const result = await runWriteback(h, mailbox);
    if (result.paused || result.nextAt === null) return;
  }
  throw new Error('write-back did not settle');
}

/** A running job with a live lease (for lease tests). */
export async function liveJob(
  h: Harness,
  mailbox: MailboxFixture,
): Promise<{ jobId: Id<'job'>; token: string }> {
  const token = newId('job');
  const [row] = await h.handle.db
    .insert(jobs)
    .values({
      kind: 'calendar.writeback',
      payload: { mailboxId: mailbox.id },
      organizationId: mailbox.organizationId,
      status: 'running',
      leaseToken: token,
      leaseExpiresAt: sql`now() + interval '5 minutes'`,
    })
    .returning({ id: jobs.id });
  return { jobId: row!.id, token };
}

/** The job lost its lease: it expired and another claim took the job. */
export async function loseLease(h: Harness, jobId: Id<'job'>): Promise<void> {
  await h.handle.db
    .update(jobs)
    .set({ leaseToken: newId('job'), leaseExpiresAt: sql`now() - interval '1 second'` })
    .where(eq(jobs.id, jobId));
}

export function opsOf(h: Harness, mailbox: MailboxFixture) {
  return h.handle.db
    .select()
    .from(eventOps)
    .where(eq(eventOps.mailboxId, mailbox.id))
    .orderBy(asc(eventOps.seq));
}

export async function rowOf(h: Harness, id: Id<'cev'>) {
  const [row] = await h.handle.db.select().from(events).where(eq(events.id, id));
  return row;
}

export function eventsOf(h: Harness, mailbox: MailboxFixture) {
  return h.handle.db.select().from(events).where(eq(events.mailboxId, mailbox.id));
}

/**
 * The outbox invariant: a field is pending iff a queued or in-flight op of that event lists it;
 * every create, update and respond op has its row.
 */
export async function expectInvariant(h: Harness, mailbox: MailboxFixture): Promise<void> {
  const mismatches = rows<{ id: string; pending: string[]; expected: string[] }>(
    await h.handle.db.execute(sql`
      select e.id, e.pending_fields as pending,
        coalesce((select array_agg(distinct f order by f) from calendar.event_ops o
          cross join lateral unnest(o.fields) as u(f) where o.event_id = e.id), '{}'::text[]) as expected
      from calendar.events e where e.mailbox_id = ${mailbox.id}`),
  ).filter((row) => [...row.pending].sort().join(',') !== [...row.expected].sort().join(','));
  expect(mismatches).toEqual([]);
  const orphans = rows<{ id: string }>(
    await h.handle.db.execute(sql`
      select o.id from calendar.event_ops o where o.mailbox_id = ${mailbox.id}
        and o.kind in ('create', 'update', 'respond')
        and not exists (select 1 from calendar.events e where e.id = o.event_id)`),
  );
  expect(orphans).toEqual([]);
}

export async function notices(h: Harness): Promise<NotificationData[]> {
  const found = await h.handle.db
    .select({ data: notifications.data })
    .from(notifications)
    .where(eq(notifications.organizationId, h.identity.organizationId));
  return found.map((row) => row.data as NotificationData);
}

/** Lease + grace have passed since the in-flight ops' first calls (another run may take them). */
export async function callsOver(h: Harness, mailbox: MailboxFixture): Promise<void> {
  await h.handle.db
    .update(eventOps)
    .set({
      payload: sql`jsonb_set(${eventOps.payload}, '{callStartedAt}', to_jsonb(now() - interval '1 hour'))`,
    })
    .where(and(eq(eventOps.mailboxId, mailbox.id), sql`${eventOps.payload} ? 'callStartedAt'`));
}

/** An error the run treats as a crash (it propagates, leaving the op in flight). */
export function crash(): Error {
  const error = new Error('process killed');
  error.name = 'AbortError';
  return error;
}

export const iso = (ms: number) => new Date(ms).toISOString();
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
