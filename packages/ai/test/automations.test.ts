// SPDX-License-Identifier: AGPL-3.0-only

// Automations beyond the drain basics, on PGlite and Postgres: auto mode never sends and its
// actions raise no events (automations cannot trigger each other); the auto-drafts preset (off by
// default, a proposal with the draft text and no draft until accepted); proposal expiry after 7
// days; `ai.proposal.accept` and `ai.automation.run_now` retried with the same id, after both a
// committed and an uncommitted outer command, with no `idempotency_mismatch`; deferred labeling
// keeps events pending; the `ai_notify` notification.
import { AutomationPresetList, MAIL_COMMANDS, type CommandResponse } from '@cophrase/contracts';
import { commands, domainEvents, jobs, type DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { drafts } from '@cophrase/mail/schema';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { executeAutomation, openAutomationRun, presetPayload } from '../src/automations/index.ts';
import { heal } from '../src/pipeline/index.ts';
import { claimProposal, expireProposals } from '../src/proposals/index.ts';
import { runCommandId } from '../src/runs/index.ts';
import { aiProposals, aiRuns } from '../src/schema.ts';
import { answerAll } from '../src/testing/index.ts';
import { createAiDatabase, DRIVERS, fakeAiSettings, rows, type Harness } from './helpers.ts';
import {
  addMailbox,
  aiDefinition,
  answerByName,
  createLabel,
  seed,
  type Mailbox,
} from './labeling-helpers.ts';
import {
  changeActors,
  commandsOf,
  commandWithId,
  createAutomation,
  drain,
  emit,
  eventStates,
  hostOf,
  pipelineHarness,
  proposalsOf,
  resetPipeline,
  ruleRow,
  runsOf,
} from './pipeline-helpers.ts';

const DAY = 86_400_000;

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`automations (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let provider: Id<'aip'>;
    let mailbox: Mailbox;
    const label = (name: string) => createLabel(h.command, name, aiDefinition(`Is it ${name}?`));
    const user = () => `user:${h.identity.userId}`;
    const notices = async () =>
      rows<{ data: { kind: string } & Record<string, unknown> }>(
        await handle.db.execute(sql`select data from public.notifications order by id`),
      ).map((row) => row.data);
    const inInbox = async (messageId: Id<'msg'>) =>
      rows<{ n: number }>(
        await handle.db.execute(
          sql`select count(*)::int as n from mail.message_labels ml
                join mail.labels l on l.id = ml.label_id
               where ml.message_id = ${messageId} and l.system_id = 'inbox'
                 and ml.provider_state <> 'pending_remove'`,
        ),
      )[0]!.n > 0;
    const rejectedCommands = async () =>
      rows<{ n: number }>(
        await handle.db.execute(
          sql`select count(*)::int as n from public.commands where status = 'rejected'`,
        ),
      )[0]!.n;

    beforeAll(async () => {
      handle = await createAiDatabase(driver);
      ({ h, provider } = await pipelineHarness(handle));
    });
    afterAll(async () => {
      await h?.close();
      await handle?.close();
    });
    beforeEach(async () => {
      await resetPipeline(handle);
      await handle.db.execute(sql`delete from ai.ai_state`);
      await handle.db.execute(sql`delete from public.notifications`);
      await handle.db.execute(sql`delete from public.jobs where kind like 'ai.%'`);
      await handle.db.execute(sql`delete from public.commands`);
      await handle.db.execute(sql`delete from mail.mailboxes`);
      h.fake.reset();
      h.clock.now = Date.now();
      mailbox = await addMailbox(handle, h.identity);
    });

    it('auto mode runs the configured steps, never sends, and its actions trigger no automation', async () => {
      const team = await label('Team');
      const rule = await createAutomation(h, {
        name: 'Team mail',
        trigger: { kind: 'mail.received' },
        conditions: [{ kind: 'label', labelId: team, negated: false }],
        steps: [
          { kind: 'archive' },
          { kind: 'star', starred: true },
          { kind: 'markRead' },
          { kind: 'setReminder', afterDays: 2, ifNoReply: false },
        ],
        mode: 'auto',
      });
      // Would run on any sent mail; nothing the first automation does is sent mail.
      const onSent = await createAutomation(h, {
        name: 'On sent',
        trigger: { kind: 'mail.sent' },
        steps: [{ kind: 'markRead' }],
        mode: 'auto',
      });
      h.fake.on({ kind: 'classify' }).always({ classify: answerByName({ Team: 0.9 }) });
      const message = await seed(handle, mailbox, h.clock.now);
      await emit(h, mailbox, 'mail.received', message);
      await drain(h, mailbox);

      const issued = await commandsOf(h, `automation:${rule}`);
      expect(issued.map((c) => [c.type, c.status])).toEqual([
        [MAIL_COMMANDS.archive, 'applied'],
        [MAIL_COMMANDS.setStarred, 'applied'],
        [MAIL_COMMANDS.setRead, 'applied'],
        [MAIL_COMMANDS.setReminder, 'applied'],
      ]);
      for (const command of issued) {
        expect(await changeActors(h, command.id)).toEqual([`automation:${rule}`]);
      }
      // Nothing was sent or queued for sending, by any command.
      const all = await handle.db.select({ type: commands.type }).from(commands);
      expect(all.some((c) => /send/.test(c.type))).toBe(false);
      // Its actions wrote no domain events: only the ingest event exists, and the sent-mail
      // automation never ran.
      expect(await eventStates(h, mailbox)).toEqual(['done']);
      expect(await runsOf(h, onSent)).toHaveLength(0);
      // A drain finds nothing more to do.
      expect(await drain(h, mailbox)).toMatchObject({ done: 0, skipped: 0, more: false });
      // There is no send step.
      expect(
        await h.command('ai.automation.create', {
          id: newId('rul'),
          name: 'Send',
          trigger: { kind: 'mail.received' },
          steps: [{ kind: 'send' }],
        }),
      ).toMatchObject({ code: 'bad_request', details: { issues: [{ path: 'steps.0.kind' }] } });
    });

    it('auto-drafts: off by default, then a proposal with the draft text and a draft only on accept', async () => {
      const needsReply = await label('Needs reply');
      const rule = await createAutomation(h, presetPayload('auto_drafts', needsReply));
      expect(await ruleRow(h, rule)).toMatchObject({ enabled: false, mode: 'suggest' });
      h.fake.on({ kind: 'classify' }).always({ classify: answerByName({ 'Needs reply': 0.95 }) });
      h.fake.on({ tier: 'standard' }).always({ text: 'Thanks, Thursday works for me.' });
      h.fake.on({ tier: 'fast' }).always({ text: 'Thanks, Thursday works for me.' });

      const first = await seed(handle, mailbox, h.clock.now);
      await emit(h, mailbox, 'mail.received', first);
      await drain(h, mailbox);
      expect(await runsOf(h, rule)).toHaveLength(0);

      expect(await h.command('ai.automation.update', { id: rule, enabled: true })).toMatchObject({
        status: 'applied',
      });
      const second = await seed(handle, mailbox, h.clock.now);
      await emit(h, mailbox, 'mail.received', second);
      await drain(h, mailbox);
      const [proposal, ...others] = await proposalsOf(h, rule);
      expect(others).toHaveLength(0);
      expect(proposal).toMatchObject({
        state: 'pending',
        targetThreadId: second.threadId,
        action: {
          kind: 'draft',
          threadId: second.threadId,
          text: 'Thanks, Thursday works for me.',
        },
      });
      // No draft exists yet, locally or queued for the provider.
      expect(await handle.db.select().from(drafts)).toHaveLength(0);

      const accepted = await h.command('ai.proposal.accept', { id: proposal!.id });
      expect(accepted).toMatchObject({ status: 'applied', result: { state: 'accepted' } });
      const created = await handle.db.select().from(drafts);
      expect(created).toHaveLength(1);
      expect(created[0]).toMatchObject({ createdBy: 'ai', kind: 'reply' });
      expect(created[0]!.bodyText).toContain('Thursday works');
      // The accept's draft commands are the user's change, with the automation's origin.
      const inner = await commandsOf(h, `automation:${rule}`);
      expect(inner.map((c) => c.type)).toEqual(['mail.draft.create', 'mail.draft.save']);
      expect(await changeActors(h, inner[0]!.id)).toEqual([user()]);
      expect(await rejectedCommands()).toBe(0);
    });

    it('runs the auto-archive preset: a proposal in suggest, archived in auto', async () => {
      const listed = await h.app.inject({ method: 'GET', url: '/v1/ai/automations/presets' });
      const preset = AutomationPresetList.parse(listed.json()).presets.find(
        (p) => p.key === 'auto_archive',
      )!;
      expect(preset).toMatchObject({ mode: 'suggest', enabled: true, picksLabel: true });
      const newsletters = await label('Newsletters');
      // As the preset form writes it: the preset's fields with the picked label.
      const rule = await createAutomation(h, {
        name: preset.name,
        enabled: preset.enabled,
        trigger: preset.trigger,
        conditions: [{ kind: 'label', labelId: newsletters, negated: false }],
        steps: preset.steps,
        mode: preset.mode,
      });
      h.fake.on({ kind: 'classify' }).always({ classify: answerByName({ Newsletters: 0.95 }) });

      const first = await seed(handle, mailbox, h.clock.now);
      await emit(h, mailbox, 'mail.received', first);
      await drain(h, mailbox);
      const [proposal, ...more] = await proposalsOf(h, rule);
      expect(more).toHaveLength(0);
      expect(proposal).toMatchObject({
        state: 'pending',
        targetThreadId: first.threadId,
        action: { kind: 'command', commandType: MAIL_COMMANDS.archive },
      });
      expect(await inInbox(first.messageId)).toBe(true);
      expect(await commandsOf(h, `automation:${rule}`)).toHaveLength(0);

      expect(await h.command('ai.automation.update', { id: rule, mode: 'auto' })).toMatchObject({
        status: 'applied',
      });
      const second = await seed(handle, mailbox, h.clock.now);
      await emit(h, mailbox, 'mail.received', second);
      await drain(h, mailbox);
      expect(await inInbox(second.messageId)).toBe(false);
      const issued = await commandsOf(h, `automation:${rule}`);
      expect(issued.map((c) => [c.type, c.status])).toEqual([[MAIL_COMMANDS.archive, 'applied']]);
      expect(await changeActors(h, issued[0]!.id)).toEqual([`automation:${rule}`]);
      // Mail without the label stays.
      h.fake.reset();
      h.fake.on({ kind: 'classify' }).always({ classify: answerByName({ Newsletters: 0.1 }) });
      const third = await seed(handle, mailbox, h.clock.now);
      await emit(h, mailbox, 'mail.received', third);
      await drain(h, mailbox);
      expect(await inInbox(third.messageId)).toBe(true);
      expect(await commandsOf(h, `automation:${rule}`)).toHaveLength(1);
    });

    it("undoes an accepted proposal's command with the per-command undo", async () => {
      const team = await label('Team');
      const rule = await createAutomation(h, {
        name: 'Archive team mail',
        trigger: { kind: 'mail.received' },
        conditions: [{ kind: 'label', labelId: team, negated: false }],
        steps: [{ kind: 'archive' }],
        mode: 'suggest',
      });
      h.fake.on({ kind: 'classify' }).always({ classify: answerByName({ Team: 0.9 }) });
      const message = await seed(handle, mailbox, h.clock.now);
      await emit(h, mailbox, 'mail.received', message);
      await drain(h, mailbox);
      const [proposal] = await proposalsOf(h, rule);
      const accepted = await h.command('ai.proposal.accept', { id: proposal!.id });
      expect(accepted).toMatchObject({ status: 'applied', result: { state: 'accepted' } });
      const { commandId } = (accepted as { result: { commandId: Id<'cmd'> } }).result;
      const [inner] = await commandsOf(h, `automation:${rule}`);
      expect(inner).toMatchObject({ id: commandId, type: MAIL_COMMANDS.archive });
      expect(await inInbox(message.messageId)).toBe(false);

      // The toast's Undo: `mail.command.undo` with the accepted command's id, as the user.
      const undo = await h.command(MAIL_COMMANDS.undo, { commandIds: [commandId] });
      expect(undo).toMatchObject({ status: 'applied', result: { skipped: [] } });
      expect(await inInbox(message.messageId)).toBe(true);
      expect(await changeActors(h, undo.id)).toEqual([user()]);
      // Undoing again finds nothing left to restore and changes nothing.
      const again = await h.command(MAIL_COMMANDS.undo, { commandIds: [commandId] });
      expect(again).toMatchObject({ status: 'applied' });
      expect(await inInbox(message.messageId)).toBe(true);
      expect(await rejectedCommands()).toBe(0);
    });

    it('heals lost drain and scheduler jobs and prunes settled events after 7 days', async () => {
      const message = await seed(handle, mailbox, h.clock.now);
      await emit(h, mailbox, 'mail.received', message);
      await createAutomation(h, {
        ...presetPayload('daily_brief'),
        enabled: true,
      });
      // Both jobs lost (a crash between commit and enqueue, a deleted row).
      await handle.db.execute(sql`delete from public.jobs where kind like 'ai.%'`);
      const old = newId('evt');
      await handle.db.insert(domainEvents).values({
        id: old,
        organizationId: mailbox.organizationId,
        type: 'mail.received',
        key: `mailbox:${mailbox.id}`,
        subject: { messageId: newId('msg'), threadId: newId('thr') },
        state: 'done',
        updatedAt: new Date(h.clock.now - 8 * DAY),
      });
      const healed = await heal(handle.db, new Date(h.clock.now));
      expect(healed).toMatchObject({ drains: 1, schedulers: 1, pruned: 1 });
      const kinds = rows<{ kind: string }>(
        await handle.db.execute(
          sql`select kind from public.jobs where kind in ('ai.pipeline', 'ai.scheduler') and status = 'queued' order by kind`,
        ),
      ).map((row) => row.kind);
      expect(kinds).toEqual(['ai.pipeline', 'ai.scheduler']);
      // Nothing more to heal; the pending event is kept.
      expect(await heal(handle.db, new Date(h.clock.now))).toMatchObject({
        drains: 0,
        schedulers: 0,
        pruned: 0,
      });
      expect(await eventStates(h, mailbox)).toEqual(['pending']);
    });

    it('refuses an update whose expectedRevision is stale, and applies a current one', async () => {
      const needsReply = await label('Stale check');
      const rule = await createAutomation(h, presetPayload('auto_drafts', needsReply));
      const { revision } = await ruleRow(h, rule);
      expect(
        await h.command('ai.automation.update', {
          id: rule,
          expectedRevision: revision,
          name: 'A',
        }),
      ).toMatchObject({ status: 'applied' });
      // The editor opened at `revision`; someone saved since: refused, nothing written.
      expect(
        await h.command('ai.automation.update', {
          id: rule,
          expectedRevision: revision,
          name: 'B',
        }),
      ).toMatchObject({ status: 'rejected', error: { code: 'revision_mismatch' } });
      expect(await ruleRow(h, rule)).toMatchObject({ name: 'A', revision: revision + 1 });
      // Without it, an update applies as before.
      expect(await h.command('ai.automation.update', { id: rule, name: 'C' })).toMatchObject({
        status: 'applied',
      });
    });

    it('lists the presets with their defaults (auto-drafts off)', async () => {
      const response = await h.app.inject({ method: 'GET', url: '/v1/ai/automations/presets' });
      const { presets } = AutomationPresetList.parse(response.json());
      expect(presets.map((p) => [p.key, p.enabled, p.mode])).toEqual([
        ['auto_archive', true, 'suggest'],
        ['follow_up', true, 'auto'],
        ['auto_drafts', false, 'suggest'],
        ['daily_brief', true, 'auto'],
        ['meeting_prep', true, 'auto'],
      ]);
    });

    it('expires a pending proposal after 7 days; accept refuses it', async () => {
      const receipts = await label('Receipts');
      const rule = await createAutomation(h, {
        name: 'Archive receipts',
        trigger: { kind: 'mail.received' },
        conditions: [{ kind: 'label', labelId: receipts, negated: false }],
        steps: [{ kind: 'archive' }],
      });
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.9) });
      const message = await seed(handle, mailbox, h.clock.now);
      await emit(h, mailbox, 'mail.received', message);
      await drain(h, mailbox);
      const [proposal] = await proposalsOf(h, rule);
      expect(proposal!.state).toBe('pending');

      // Six days later the sweep leaves it alone.
      expect(await expireProposals(handle.db, new Date(h.clock.now + 6 * DAY))).toBe(0);
      h.clock.now += 7 * DAY + 1000;
      // Before the sweep, accept already refuses it.
      expect(await h.command('ai.proposal.accept', { id: proposal!.id })).toMatchObject({
        status: 'rejected',
        error: { code: 'conflict', details: { code: 'expired' } },
      });
      expect(await expireProposals(handle.db, new Date(h.clock.now))).toBe(1);
      expect((await proposalsOf(h, rule))[0]!.state).toBe('expired');
      expect(await commandsOf(h, `automation:${rule}`)).toHaveLength(0);
      const feed = rows<{ op: string }>(
        await handle.db.execute(
          sql`select op from public.changes where entity = 'ai_proposal' and entity_id = ${proposal!.id} order by seq`,
        ),
      );
      expect(feed.map((change) => change.op)).toEqual(['upsert', 'delete']);
    });

    /** A suggest-mode star automation with one pending proposal per new message. */
    async function starProposals(count: number) {
      const rule = await createAutomation(h, {
        name: 'Suggest star',
        trigger: { kind: 'mail.received' },
        steps: [{ kind: 'star', starred: true }],
      });
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.1) });
      const messages = [];
      for (let i = 0; i < count; i += 1) messages.push(await seed(handle, mailbox, h.clock.now));
      await emit(h, mailbox, 'mail.received', ...messages);
      await drain(h, mailbox);
      const proposals = await proposalsOf(h, rule);
      expect(proposals).toHaveLength(count);
      return { rule, proposals };
    }

    /** Every applied star command belongs to an accepted proposal, and vice versa. */
    async function expectNoOrphanActions(rule: Id<'rul'>) {
      const proposals = await proposalsOf(h, rule);
      const applied = new Set(
        (await commandsOf(h, `automation:${rule}`))
          .filter((c) => c.status === 'applied')
          .map((c) => c.id),
      );
      const acted = (p: (typeof proposals)[number]) =>
        p.decidedCommandId !== null && applied.has(p.decidedCommandId);
      const mismatched = proposals
        .filter((p) => acted(p) !== (p.state === 'accepted'))
        .map((p) => ({ id: p.id, state: p.state, acted: acted(p) }));
      expect(mismatched).toEqual([]);
      expect(applied.size).toBe(proposals.filter((p) => p.state === 'accepted').length);
    }

    it('claims a proposal before accepting: reject and the sweep leave a claimed one alone', async () => {
      const { rule, proposals } = await starProposals(1);
      const proposal = proposals[0]!;
      const [run] = await handle.db.select().from(aiRuns).where(eq(aiRuns.id, proposal.runId));
      const claimId = await runCommandId(hostOf(h), run!, `proposal:${proposal.id}`);
      // An accept claimed it (and may be applying its action) when a reject arrives.
      expect(
        await claimProposal(handle.db, h.ctx, proposal.id, claimId, new Date(h.clock.now)),
      ).toBe(true);
      expect(await h.command('ai.proposal.reject', { id: proposal.id })).toMatchObject({
        status: 'rejected',
        error: { code: 'conflict', details: { code: 'being_accepted' } },
      });
      // Past its expiry the sweep skips it too.
      expect(await expireProposals(handle.db, new Date(h.clock.now + 8 * DAY))).toBe(0);
      // Another claim id cannot take it; the accept itself finishes, even past the expiry.
      expect(
        await claimProposal(handle.db, h.ctx, proposal.id, newId('cmd'), new Date(h.clock.now)),
      ).toBe(false);
      h.clock.now += 8 * DAY;
      expect(await h.command('ai.proposal.accept', { id: proposal.id })).toMatchObject({
        status: 'applied',
        result: { state: 'accepted', commandId: claimId },
      });
      await expectNoOrphanActions(rule);
      // A decided proposal is not claimed again.
      expect(
        await claimProposal(handle.db, h.ctx, proposal.id, claimId, new Date(h.clock.now)),
      ).toBe(false);
    });

    it('never leaves an applied action on a rejected or expired proposal when accept races', async () => {
      const { rule, proposals } = await starProposals(8);
      const [racingReject, racingExpiry] = [proposals.slice(0, 4), proposals.slice(4)];
      // Accept races reject.
      await Promise.all(
        racingReject.flatMap((p) => [
          h.command('ai.proposal.accept', { id: p.id }),
          h.command('ai.proposal.reject', { id: p.id }),
        ]),
      );
      // Accept races the expiry sweep, a moment before the proposals expire.
      h.clock.now = racingExpiry[0]!.expiresAt.getTime() - 50;
      await Promise.all([
        ...racingExpiry.map((p) => h.command('ai.proposal.accept', { id: p.id })),
        expireProposals(handle.db, new Date(racingExpiry[0]!.expiresAt.getTime() + 1000)),
      ]);
      const settled = await proposalsOf(h, rule);
      expect(settled.every((p) => p.state !== 'pending')).toBe(true);
      await expectNoOrphanActions(rule);
      // The losers were refused as conflicts; no inner command was refused.
      const innerRejected = (await commandsOf(h, `automation:${rule}`)).filter(
        (c) => c.status === 'rejected',
      );
      expect(innerRejected).toHaveLength(0);
    });

    it('retries accept with the same id, committed or not, without applying twice', async () => {
      const rule = await createAutomation(h, {
        name: 'Suggest star',
        trigger: { kind: 'mail.received' },
        steps: [{ kind: 'star', starred: true }],
      });
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.1) });
      const message = await seed(handle, mailbox, h.clock.now);
      await emit(h, mailbox, 'mail.received', message);
      await drain(h, mailbox);
      const [proposal] = await proposalsOf(h, rule);
      const id = newId('cmd');
      const accept = () => commandWithId(h, id, 'ai.proposal.accept', { id: proposal!.id });
      const first = await accept();
      expect(first).toMatchObject({ status: 'applied', result: { state: 'accepted' } });
      // Committed: a replay.
      expect(await accept()).toEqual(first);
      // Not committed (the outer record and decision lost, the inner command applied): `prepare`
      // runs again and the inner command replays under its derived id.
      await handle.db.delete(commands).where(eq(commands.id, id));
      await handle.db.execute(
        sql`update ai.ai_proposals set state = 'pending', decided_command_id = null where id = ${proposal!.id}`,
      );
      const again = await accept();
      expect(again).toMatchObject({ status: 'applied', result: { state: 'accepted' } });
      expect((again as Extract<CommandResponse, { status: 'applied' }>).result).toEqual(
        (first as Extract<CommandResponse, { status: 'applied' }>).result,
      );
      const inner = await commandsOf(h, `automation:${rule}`);
      expect(inner.map((c) => [c.type, c.status])).toEqual([[MAIL_COMMANDS.setStarred, 'applied']]);
      expect(await rejectedCommands()).toBe(0);
    });

    it('retries run_now with the same id, committed or not, with one run and one set of commands', async () => {
      const rule = await createAutomation(h, {
        name: 'Tidy',
        trigger: { kind: 'manual' },
        steps: [{ kind: 'markRead' }, { kind: 'star', starred: true }],
        mode: 'auto',
      });
      const message = await seed(handle, mailbox, h.clock.now);
      const id = newId('cmd');
      const runNow = () =>
        commandWithId(h, id, 'ai.automation.run_now', { id: rule, threadId: message.threadId });
      const first = await runNow();
      expect(first).toMatchObject({
        status: 'applied',
        result: { runId: expect.stringMatching(/^run_/) as string },
      });
      expect(await runNow()).toEqual(first);
      await handle.db.delete(commands).where(eq(commands.id, id));
      const again = await runNow();
      expect(again).toMatchObject({
        status: 'applied',
        result: (first as Extract<CommandResponse, { status: 'applied' }>).result,
      });
      expect(await runsOf(h, rule)).toHaveLength(1);
      const inner = await commandsOf(h, `automation:${rule}`);
      expect(inner.map((c) => [c.type, c.status])).toEqual([
        [MAIL_COMMANDS.setRead, 'applied'],
        [MAIL_COMMANDS.setStarred, 'applied'],
      ]);
      // Manual runs write no domain events either.
      expect(await handle.db.select().from(domainEvents)).toHaveLength(0);
      expect(await rejectedCommands()).toBe(0);
    });

    it('keeps events pending when labeling cannot run, and drains them once it can', async () => {
      await label('Any');
      const rule = await createAutomation(h, {
        name: 'Star',
        trigger: { kind: 'mail.received' },
        steps: [{ kind: 'star', starred: true }],
        mode: 'auto',
      });
      // The provider is down: labeling defers, nothing runs, both events wait in order.
      h.fake.on({ kind: 'classify' }).always({ error: 'unreachable' });
      const a = await seed(handle, mailbox, h.clock.now);
      const b = await seed(handle, mailbox, h.clock.now);
      await emit(h, mailbox, 'mail.received', a, b);
      const deferred = await drain(h, mailbox);
      expect(deferred).toMatchObject({ deferred: true, done: 0 });
      expect(await eventStates(h, mailbox)).toEqual(['pending', 'pending']);
      expect(await commandsOf(h, `automation:${rule}`)).toHaveLength(0);

      // Back up (and resumed if the failure paused AI): both drain, in order.
      await handle.db.execute(sql`delete from ai.ai_state`);
      h.fake.reset();
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.9) });
      expect(await drain(h, mailbox)).toMatchObject({ done: 2, deferred: false });
      expect(await eventStates(h, mailbox)).toEqual(['done', 'done']);
      expect(await commandsOf(h, `automation:${rule}`)).toHaveLength(2);
    });

    it('settles events while AI is not configured: model-free steps run, skill steps fail, no backlog later', async () => {
      await label('Team');
      const star = await createAutomation(h, {
        name: 'Star',
        trigger: { kind: 'mail.received' },
        steps: [{ kind: 'star', starred: true }],
        mode: 'auto',
      });
      const drafts = await createAutomation(h, {
        name: 'Draft',
        trigger: { kind: 'mail.received' },
        steps: [{ kind: 'runSkill', skillKey: 'draft_reply', settings: {}, delivery: 'thread' }],
        mode: 'suggest',
      });
      await h.setAi(fakeAiSettings(provider, { overrides: { dataSharingAcknowledgedAt: null } }));
      const before = await seed(handle, mailbox, h.clock.now);
      await emit(h, mailbox, 'mail.received', before);
      expect(await drain(h, mailbox)).toMatchObject({ done: 1, deferred: false });
      expect(await eventStates(h, mailbox)).toEqual(['done']);
      expect(h.fake.callsOf()).toHaveLength(0);
      expect((await commandsOf(h, `automation:${star}`)).map((c) => c.type)).toEqual([
        MAIL_COMMANDS.setStarred,
      ]);
      expect(
        (await runsOf(h, drafts)).find((run) => run.initiator === `automation:${drafts}`),
      ).toMatchObject({ state: 'failed', errorCode: 'consent_required' });
      expect(await proposalsOf(h, drafts)).toHaveLength(0);

      // Set up later: the settled mail is not labeled again; new mail is.
      await h.setAi(fakeAiSettings(provider));
      h.fake.on({ kind: 'classify' }).always({ classify: answerByName({ Team: 0.9 }) });
      h.fake.on({ tier: 'standard' }).always({ text: 'Sure.' });
      h.fake.on({ tier: 'fast' }).always({ text: 'Sure.' });
      expect(await drain(h, mailbox)).toMatchObject({ done: 0 });
      const after = await seed(handle, mailbox, h.clock.now);
      await emit(h, mailbox, 'mail.received', after);
      expect(await drain(h, mailbox)).toMatchObject({ done: 1 });
      expect(h.fake.callsOf('classify')).toHaveLength(1);
      expect(await proposalsOf(h, drafts)).toHaveLength(1);
    });

    it('queues a drain on resume even beside a running one', async () => {
      await handle.db
        .execute(sql`insert into ai.ai_state (organization_id, user_id, paused_reason, paused_since)
        values (${h.identity.organizationId}, ${h.identity.userId}, 'provider_auth', now())`);
      const message = await seed(handle, mailbox, h.clock.now);
      await emit(h, mailbox, 'mail.received', message);
      // The drain that saw the pause is still finishing (a live claim).
      await handle.db.execute(sql`delete from public.jobs where kind = 'ai.pipeline'`);
      await handle.db.insert(jobs).values({
        kind: 'ai.pipeline',
        organizationId: mailbox.organizationId,
        payload: { mailboxId: mailbox.id },
        status: 'running',
        leaseOwner: 'other',
        leaseToken: 'other-token',
        leaseExpiresAt: new Date(Date.now() + 60_000),
      });
      expect(await h.command('ai.state.resume', {})).toMatchObject({ status: 'applied' });
      const states = rows<{ status: string }>(
        await handle.db.execute(
          sql`select status from public.jobs where kind = 'ai.pipeline' order by status`,
        ),
      ).map((row) => row.status);
      expect(states).toEqual(['queued', 'running']);
    });

    it('ends quietly when its automation is deleted mid-run, without failing the drain', async () => {
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.1) });
      const suggest = await createAutomation(h, {
        name: 'Suggest archive',
        trigger: { kind: 'mail.received' },
        steps: [{ kind: 'archive' }],
      });
      const message = await seed(handle, mailbox, h.clock.now);
      const target = { kind: 'mail' as const, eventType: 'mail.received' as const, ...message };
      const stale = await ruleRow(h, suggest);
      // Deleted before its run was opened (the run would name the deleted automation).
      expect(await h.command('ai.automation.delete', { id: suggest })).toMatchObject({
        status: 'applied',
      });
      expect(await executeAutomation(h.ai.deps, stale, target, { host: hostOf(h) })).toEqual({
        status: 'inactive',
        runId: null,
      });

      // Deleted after its run was opened: nothing is proposed or applied, nothing throws.
      const again = await createAutomation(h, {
        name: 'Suggest archive',
        trigger: { kind: 'mail.received' },
        steps: [{ kind: 'archive' }],
      });
      const row = await ruleRow(h, again);
      await openAutomationRun(h.ai.deps, row, target);
      await h.command('ai.automation.delete', { id: again });
      expect(await executeAutomation(h.ai.deps, row, target, { host: hostOf(h) })).toMatchObject({
        status: 'inactive',
      });
      expect(await handle.db.select().from(aiProposals)).toHaveLength(0);

      // Through the drain: the event is settled without a failed attempt.
      await emit(h, mailbox, 'mail.received', message);
      expect(await drain(h, mailbox)).toMatchObject({ done: 1 });
      const [event] = await handle.db.select().from(domainEvents);
      expect(event).toMatchObject({ state: 'done', attempts: 0 });
    });

    it('notifies with its own notification kind, as plain text', async () => {
      const rule = await createAutomation(h, {
        name: 'Tell me',
        trigger: { kind: 'mail.received' },
        steps: [{ kind: 'notify', text: '<b>Big</b> client wrote' }],
        mode: 'auto',
      });
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.1) });
      const message = await seed(handle, mailbox, h.clock.now);
      await emit(h, mailbox, 'mail.received', message);
      await drain(h, mailbox);
      expect(await notices()).toEqual([
        {
          kind: 'ai_notify',
          ruleId: rule,
          mailboxId: mailbox.id,
          threadId: message.threadId,
          text: 'Big client wrote',
        },
      ]);
      // A resumed run notifies once.
      await drain(h, mailbox);
      expect(await notices()).toHaveLength(1);
    });
  });
}
