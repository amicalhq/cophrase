// SPDX-License-Identifier: AGPL-3.0-only

// Activity for a calendar event created by a run, with the calendar module composed, on PGlite and
// Postgres: an automation run and a chat run's tool call create events through
// `calendar.event.create` (issued through the run); Activity lists each with its trigger (and the
// rule's name), the command and the thread it is linked to, and the event exists.
import { CALENDAR_COMMANDS, ActivityPage as ActivityPageSchema } from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { calendarMigrations, createCalendarModule } from '@cophrase/calendar';
import { calendars, events } from '@cophrase/calendar/schema';
import { newId, type Id } from '@cophrase/ids';
import { mailboxes } from '@cophrase/mail/schema';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createRun,
  issueRunCommand,
  setRunState,
  type RunRow,
  type RunScope,
} from '../src/runs/index.ts';
import {
  createAiDatabase,
  createHarness,
  DRIVERS,
  fakeAiSettings,
  type Harness,
} from './helpers.ts';
import {
  createRule,
  createTestMailbox,
  getJson,
  mailWithCommands,
  type Mailbox,
} from './run-helpers.ts';

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`Activity for calendar events (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let mailbox: Mailbox;
    let scope: RunScope;
    let calendarId: Id<'cal'>;
    const now = () => new Date(h.clock.now);

    beforeAll(async () => {
      handle = await createAiDatabase(driver, [calendarMigrations]);
      const calendar = createCalendarModule();
      h = await createHarness(handle, {
        mail: mailWithCommands(),
        modules: [calendar.module],
        module: { calendar: calendar.reader },
      });
      const provider = await h.addProvider('openai');
      await h.setAi(fakeAiSettings(provider));
      mailbox = await createTestMailbox(handle, h.identity);
      // Calendar on for the account, with write access and one owned calendar (as sync leaves it).
      const [row] = await handle.db.select().from(mailboxes).where(eq(mailboxes.id, mailbox.id));
      await handle.db
        .update(mailboxes)
        .set({
          services: ['mail', 'calendar'],
          capabilities: {
            ...row!.capabilities,
            calendar: { read: true, write: true, conference: null, sendUpdatesChoice: true },
          },
        })
        .where(eq(mailboxes.id, mailbox.id));
      calendarId = newId('cal');
      await handle.db.insert(calendars).values({
        id: calendarId,
        organizationId: h.identity.organizationId,
        mailboxId: mailbox.id,
        providerCalendarId: 'primary',
        name: 'Work',
        accessRole: 'owner',
        isPrimary: true,
        status: 'ready',
      });
      scope = { organizationId: h.identity.organizationId, userId: h.identity.userId };
    });
    afterAll(async () => {
      await h?.close();
      await handle?.close();
    });

    const createEvent = (
      run: RunRow,
      step: string,
      summary: string,
      threadIds: Id<'thr'>[],
      mode?: 'tool',
    ) => {
      const eventId = newId('cev');
      return issueRunCommand(
        h.ai.deps.api(),
        handle.db,
        run,
        {
          step,
          type: CALENDAR_COMMANDS.createEvent,
          payload: {
            id: eventId,
            calendarId,
            fields: {
              summary,
              start: { date: '2026-12-01' },
              end: { date: '2026-12-02' },
            },
            sendUpdates: 'none',
          },
          threadIds,
          mode,
          deployment: 'embedded',
        },
        now,
      ).then((outcome) => ({ outcome, eventId }));
    };

    it('lists a calendar event a run created with its trigger, command and thread', async () => {
      const invitation = await mailbox.seed('Offsite planning');
      const asked = await mailbox.seed('Can we meet on Dec 1?');
      const ruleId = await createRule(handle, h.identity, 'Hold offsite dates');

      // An automation on new mail.
      const { run: automation } = await createRun(
        handle.db,
        scope,
        { initiator: `automation:${ruleId}` },
        now(),
      );
      const fromAutomation = await createEvent(automation, 'event', 'Offsite', [
        invitation.threadId,
      ]);
      expect(
        fromAutomation.outcome.response,
        JSON.stringify(fromAutomation.outcome.response),
      ).toMatchObject({ status: 'applied' });
      await setRunState(handle.db, scope, automation.id, 'succeeded', now());

      // A chat run's `create_event` tool call, invoked on a thread.
      const { run: chat } = await createRun(
        handle.db,
        scope,
        { initiator: 'user', trigger: 'user', skill: { key: 'ask' } },
        now(),
      );
      const fromTool = await createEvent(chat, 'call-1', 'Meet Alice', [asked.threadId], 'tool');
      expect(fromTool.outcome.response).toMatchObject({ status: 'applied' });
      await setRunState(handle.db, scope, chat.id, 'succeeded', now());

      // Both events exist on the calendar.
      for (const { eventId, summary } of [
        { eventId: fromAutomation.eventId, summary: 'Offsite' },
        { eventId: fromTool.eventId, summary: 'Meet Alice' },
      ]) {
        const [event] = await handle.db.select().from(events).where(eq(events.id, eventId));
        expect(event).toMatchObject({ calendarId, summary });
      }

      const response = await getJson(h.app, '/v1/ai/activity');
      expect(response.status).toBe(200);
      const page = ActivityPageSchema.parse(response.body);
      const automationEntry = page.runs.find((run) => run.id === automation.id)!;
      expect(automationEntry).toMatchObject({
        trigger: { kind: 'mail.received', ruleName: 'Hold offsite dates' },
        ruleId,
        commands: [
          {
            id: fromAutomation.outcome.response.id,
            type: CALENDAR_COMMANDS.createEvent,
            status: 'applied',
            threadIds: [invitation.threadId],
          },
        ],
        threads: [{ id: invitation.threadId, subject: 'Offsite planning' }],
      });
      const chatEntry = page.runs.find((run) => run.id === chat.id)!;
      expect(chatEntry).toMatchObject({
        trigger: { kind: 'user', ruleName: null },
        skillKey: 'ask',
        commands: [
          {
            id: fromTool.outcome.response.id,
            type: CALENDAR_COMMANDS.createEvent,
            status: 'applied',
            threadIds: [asked.threadId],
          },
        ],
        threads: [{ id: asked.threadId, subject: 'Can we meet on Dec 1?' }],
      });

      // Linked from the thread: its per-thread Activity lists the run.
      const perThread = await getJson(h.app, `/v1/ai/threads/${invitation.threadId}/activity`);
      expect(ActivityPageSchema.parse(perThread.body).runs.map((r) => r.id)).toEqual([
        automation.id,
      ]);
    });
  });
}
