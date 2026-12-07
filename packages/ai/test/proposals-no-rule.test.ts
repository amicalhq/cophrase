// SPDX-License-Identifier: AGPL-3.0-only

// Proposals and notifications without a rule (from a skill run outside automations): stored with
// `rule_id` null, deduplicated per run, thread and action, listed in the feed, accepted as the
// user with the run's origin (`run:<runId>`), rejected, and expired after 7 days, on PGlite and
// Postgres. `ai_notify` accepts a null rule.
import { MAIL_COMMANDS, NotificationData, type AiProposal } from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { expireProposals, insertProposals } from '../src/proposals/index.ts';
import { createRun } from '../src/runs/index.ts';
import { aiProposals } from '../src/schema.ts';
import { createAiDatabase, DRIVERS, rows, type Harness } from './helpers.ts';
import { addMailbox, seed, type Mailbox } from './labeling-helpers.ts';
import { changeActors, commandsOf, pipelineHarness, resetPipeline } from './pipeline-helpers.ts';

const DAY = 86_400_000;

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`proposals without a rule (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let mailbox: Mailbox;

    const skillRun = async () =>
      (
        await createRun(
          handle.db,
          h.identity,
          { initiator: 'user', trigger: 'user' },
          new Date(h.clock.now),
        )
      ).run;
    const propose = async (
      runId: Id<'run'>,
      threadId: Id<'thr'>,
      steps: string[],
      commandType: string = MAIL_COMMANDS.archive,
    ) =>
      handle.db.transaction((tx) =>
        insertProposals(tx, {
          organizationId: h.identity.organizationId,
          userId: h.identity.userId,
          runId,
          ruleId: null,
          proposals: steps.map((step) => ({
            step,
            action: {
              kind: 'command',
              commandType,
              payload: { threadIds: [threadId], archived: true },
            },
            targetThreadId: threadId,
            targetRef: null,
          })),
          now: new Date(h.clock.now),
          actor: `system:${runId}`,
        }),
      );
    const feed = async () =>
      (
        await h.app.inject({
          method: 'GET',
          url: `/v1/snapshot?entity=ai_proposal&scopeType=user&scopeId=${h.identity.userId}`,
        })
      ).json<{ rows: { data: AiProposal }[] }>().rows;

    beforeAll(async () => {
      handle = await createAiDatabase(driver);
      ({ h } = await pipelineHarness(handle));
    });
    afterAll(async () => {
      await h?.close();
      await handle?.close();
    });
    beforeEach(async () => {
      await resetPipeline(handle);
      await handle.db.execute(sql`delete from public.notifications`);
      await handle.db.execute(sql`delete from public.commands`);
      await handle.db.execute(sql`delete from mail.mailboxes`);
      h.clock.now = Date.now();
      mailbox = await addMailbox(handle, h.identity);
    });

    it('stores one pending proposal per run, thread and action, and lists it', async () => {
      const { threadId } = await seed(handle, mailbox, h.clock.now);
      const run = await skillRun();
      const first = await propose(run.id, threadId, ['action:0', 'action:1']);
      // The same action on the same thread twice in one run: one proposal.
      expect(first.created).toHaveLength(1);
      // A resumed run proposes nothing again.
      expect((await propose(run.id, threadId, ['action:0'])).created).toEqual([]);
      // Another run may propose the same action.
      const other = await skillRun();
      expect((await propose(other.id, threadId, ['action:0'])).created).toHaveLength(1);
      const listed = await feed();
      expect(listed.map((row) => row.data.ruleId)).toEqual([null, null]);
      const notices = rows<{ data: { kind: string; count: number } }>(
        await handle.db.execute(sql`select data from public.notifications order by id`),
      ).map((row) => row.data);
      expect(notices).toEqual([
        { kind: 'ai_proposals', count: 1 },
        { kind: 'ai_proposals', count: 1 },
      ]);
    });

    it('accepts as the user with the run origin, and rejects', async () => {
      const { threadId } = await seed(handle, mailbox, h.clock.now);
      const second = await seed(handle, mailbox, h.clock.now);
      const run = await skillRun();
      const [accepted] = (await propose(run.id, threadId, ['action:0'])).created;
      const [rejected] = (await propose(run.id, second.threadId, ['action:1'])).created;
      const response = await h.command('ai.proposal.accept', { id: accepted! });
      expect(response).toMatchObject({ status: 'applied', result: { state: 'accepted' } });
      const issued = await commandsOf(h, `run:${run.id}`);
      expect(issued.map((c) => [c.type, c.status])).toEqual([[MAIL_COMMANDS.archive, 'applied']]);
      expect(await changeActors(h, issued[0]!.id)).toEqual([`user:${h.identity.userId}`]);
      expect(await h.command('ai.proposal.reject', { id: rejected! })).toMatchObject({
        status: 'applied',
        result: { state: 'rejected' },
      });
      const states = await handle.db
        .select({ id: aiProposals.id, state: aiProposals.state, ruleId: aiProposals.ruleId })
        .from(aiProposals);
      expect(states.sort((a, b) => a.id.localeCompare(b.id))).toEqual(
        [
          { id: accepted, state: 'accepted', ruleId: null },
          { id: rejected, state: 'rejected', ruleId: null },
        ].sort((a, b) => a.id!.localeCompare(b.id!)),
      );
      expect(await feed()).toEqual([]);
    });

    it('expires after 7 days; accept then refuses it', async () => {
      const { threadId } = await seed(handle, mailbox, h.clock.now);
      const run = await skillRun();
      const [id] = (await propose(run.id, threadId, ['action:0'])).created;
      expect(await expireProposals(handle.db, new Date(h.clock.now + 6 * DAY))).toBe(0);
      expect(await expireProposals(handle.db, new Date(h.clock.now + 7 * DAY + 1))).toBe(1);
      expect(await h.command('ai.proposal.accept', { id: id! })).toMatchObject({
        status: 'rejected',
        error: { code: 'conflict' },
      });
    });

    it('takes ai_notify without a rule', () => {
      const data = {
        kind: 'ai_notify',
        ruleId: null,
        mailboxId: newId('mbx'),
        threadId: newId('thr'),
        text: 'From a skill run',
      };
      expect(NotificationData.parse(data)).toEqual(data);
    });
  });
}
