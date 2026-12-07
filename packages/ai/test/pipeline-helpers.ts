// SPDX-License-Identifier: AGPL-3.0-only

// Pipeline and automation test setup on top of the AI harness: the mail module with its triage,
// compose and reminder commands, a Gmail-like mailbox, domain events written through the ai
// module's sink (as mail's ingest hooks do), automations created through their commands, a drain
// with an injectable command host, and reads of commands, events, proposals and runs.
import type { CommandResponse } from '@cophrase/contracts';
import { commands, domainEvents, jobs, type DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import type { CommandRunner } from '@cophrase/server';
import { and, asc, eq, sql } from 'drizzle-orm';
import { aiDomainEventSink } from '../src/domain-events.ts';
import { AI_PIPELINE_JOB } from '../src/ids.ts';
import { drainMailbox, type DrainInput } from '../src/pipeline/index.ts';
import { aiProposals, aiRuns, rules } from '../src/schema.ts';
import { createHarness, fakeAiSettings, type Harness } from './helpers.ts';
import { mailWithCommands } from './run-helpers.ts';
import type { Mailbox } from './labeling-helpers.ts';

export async function pipelineHarness(handle: DatabaseHandle): Promise<{
  h: Harness;
  provider: Id<'aip'>;
}> {
  const h = await createHarness(handle, { mail: mailWithCommands() });
  h.ai.deps.adapters = h.fake.adapters({ nativeClassify: true });
  const provider = await h.addProvider('openai');
  await h.setAi(fakeAiSettings(provider));
  return { h, provider };
}

/** Writes domain events for messages as mail's ingest hooks do (and ensures the drain job). */
export async function emit(
  h: Harness,
  mailbox: Mailbox,
  type: 'mail.received' | 'mail.sent',
  ...items: { messageId: Id<'msg'>; threadId: Id<'thr'> }[]
): Promise<void> {
  await h.handle.db.transaction((tx) =>
    aiDomainEventSink.write(
      tx,
      { id: mailbox.id, organizationId: mailbox.organizationId },
      items.map((item) => ({
        organizationId: mailbox.organizationId,
        type,
        key: `mailbox:${mailbox.id}`,
        subject: { messageId: item.messageId, threadId: item.threadId },
        occurredAt: new Date(h.clock.now),
      })),
    ),
  );
}

export function hostOf(h: Harness, runCommand?: CommandRunner) {
  return {
    runCommand: runCommand ?? h.app.cophrase.runCommand,
    deriveCommandId: h.app.cophrase.deriveCommandId,
  };
}

export function drain(
  h: Harness,
  mailbox: Mailbox,
  extra: Partial<Omit<DrainInput, 'mailboxId'>> = {},
) {
  return drainMailbox(h.ai.deps, { mailboxId: mailbox.id, host: hostOf(h), ...extra });
}

/** Creates an automation through `ai.automation.create`; returns its id. */
export async function createAutomation(h: Harness, payload: object): Promise<Id<'rul'>> {
  const id = newId('rul');
  const response = await h.command('ai.automation.create', { id, ...payload });
  if (response.status !== 'applied') {
    throw new Error(`automation refused: ${JSON.stringify(response)}`);
  }
  return id;
}

/** Sends a command with a chosen id (to retry it). */
export async function commandWithId(
  h: Harness,
  id: Id<'cmd'>,
  type: string,
  payload: object,
): Promise<CommandResponse> {
  return (
    await h.app.inject({ method: 'POST', url: '/v1/commands', payload: { id, type, payload } })
  ).json<CommandResponse>();
}

export async function eventStates(h: Harness, mailbox: Mailbox) {
  const rows = await h.handle.db
    .select({ state: domainEvents.state, attempts: domainEvents.attempts })
    .from(domainEvents)
    .where(eq(domainEvents.key, `mailbox:${mailbox.id}`))
    .orderBy(asc(domainEvents.id));
  return rows.map((row) => row.state);
}

export async function commandsOf(h: Harness, origin: string) {
  return h.handle.db
    .select()
    .from(commands)
    .where(and(eq(commands.organizationId, h.identity.organizationId), eq(commands.origin, origin)))
    .orderBy(asc(commands.createdAt));
}

/** Actors of the change-log entries a command appended. */
export async function changeActors(h: Harness, commandId: string): Promise<string[]> {
  const result = await h.handle.db.execute(
    sql`select distinct actor from public.changes where command_id = ${commandId}`,
  );
  return ((result as { rows: { actor: string }[] }).rows ?? []).map((row) => row.actor);
}

export async function proposalsOf(h: Harness, ruleId: Id<'rul'>) {
  return h.handle.db
    .select()
    .from(aiProposals)
    .where(eq(aiProposals.ruleId, ruleId))
    .orderBy(asc(aiProposals.id));
}

export async function runsOf(h: Harness, ruleId: Id<'rul'>) {
  return h.handle.db.select().from(aiRuns).where(eq(aiRuns.ruleId, ruleId));
}

export async function ruleRow(h: Harness, ruleId: Id<'rul'>) {
  const [row] = await h.handle.db.select().from(rules).where(eq(rules.id, ruleId));
  return row!;
}

export async function pipelineJobs(h: Harness) {
  return h.handle.db.select().from(jobs).where(eq(jobs.kind, AI_PIPELINE_JOB));
}

/** Clears pipeline rows between tests. */
export async function resetPipeline(handle: DatabaseHandle): Promise<void> {
  await handle.db.execute(sql`delete from ai.ai_proposals`);
  await handle.db.execute(sql`delete from ai.ai_briefs`);
  await handle.db.execute(sql`delete from ai.ai_runs`);
  await handle.db.execute(sql`delete from ai.rules`);
  await handle.db.execute(sql`delete from public.domain_events`);
  await handle.db.execute(sql`delete from mail.drafts`);
  await handle.db.execute(sql`delete from mail.labels where source = 'app'`);
}
