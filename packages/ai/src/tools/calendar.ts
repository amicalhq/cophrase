// SPDX-License-Identifier: AGPL-3.0-only

// Calendar tools, declared only when the calendar module is composed (its `reader` is passed as
// `AiModuleOptions.calendar`). Reads go through the reader; writes are calendar commands issued
// through the run. `create_event` invites nobody (no attendees, `sendUpdates: 'none'`), so it
// never emails anyone; answering an invitation does, and is a `send` tool that always asks.
import { EventTime, RsvpResponse, type CalendarInstance } from '@cophrase/contracts';
import { toolId } from './schema.ts';
import { readableMessage } from '@cophrase/mail';
import { defineTool, type ModuleTool } from '@cophrase/server';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { untrustedContent } from '../runtime/budget.ts';
import { loadAiSettings, localDay } from '../runtime/settings.ts';
import type { SkillCalendar } from '../skills/services.ts';
import { commandResult, toolExtras } from './toolset.ts';

const DAY_MS = 24 * 3_600_000;
const PlainText = (max: number) =>
  z
    .string()
    .max(max)
    .refine(
      // eslint-disable-next-line no-control-regex
      (v) => !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(v),
      'Control characters are not allowed',
    );

/** An instant as UTC and as the user's local time; a date as itself. */
export function timeText(t: CalendarInstance['start'], timeZone: string): string {
  if ('date' in t) return `${t.date} (all day)`;
  const local = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(Date.parse(t.instant));
  return `${t.instant} (${local} ${timeZone})`;
}

/**
 * The calendar tools over `reader` (read when called, so tests can swap the calendar after the
 * module is built).
 */
export function calendarTools(reader: () => SkillCalendar | undefined): ModuleTool[] {
  const calendar: SkillCalendar = {
    instances: (ctx, range) => required().instances(ctx, range),
    availability: (ctx, range) => required().availability(ctx, range),
    event: (ctx, eventId, instanceKey) => required().event(ctx, eventId, instanceKey),
  };
  function required(): SkillCalendar {
    const found = reader();
    if (!found) throw new Error('The calendar is not available');
    return found;
  }

  const availabilityTool = defineTool({
    key: 'availability',
    effect: 'read',
    threadScoped: false,
    description: "The user's working hours and busy times for the next days (no event details).",
    input: z.strictObject({ days: z.number().int().min(1).max(14).optional() }),
    async run(ctx, input) {
      const now = toolExtras(ctx).deps.now();
      const result = await calendar.availability(ctx, {
        from: new Date(now),
        to: new Date(now + (input.days ?? 7) * DAY_MS),
      });
      const busy = result.busy.map((b) => `${b.start} – ${b.end} (${b.status})`).join('\n');
      return [
        `Time zone: ${result.timeZone}`,
        `Working hours: ${JSON.stringify(result.workingHours)}`,
        busy ? `Busy:\n${busy}` : 'No busy times.',
        result.partial ? 'Part of this range could not be read; treat it as unknown.' : '',
      ]
        .filter(Boolean)
        .join('\n');
    },
  });

  const calendarContextTool = defineTool({
    key: 'calendar_context',
    effect: 'read',
    threadScoped: false,
    description:
      "The user's events from a start time over some days, with their event and calendar ids. " +
      'Default: from the start of today (the user’s midnight) through the next 24 hours. `from` ' +
      'may be in the past, to find events that already happened (earlier this week, last month).',
    input: z.strictObject({
      from: z.iso.datetime({ offset: true }).optional(),
      days: z.number().int().min(1).max(14).optional(),
    }),
    async run(ctx, input) {
      const { deps, trust, citations } = toolExtras(ctx);
      const { timeZone } = await loadAiSettings(deps.database(), ctx);
      const now = deps.now();
      // By default today's earlier events count too ("what time was my 9am?").
      const from = input.from ? Date.parse(input.from) : localDay(now, timeZone).start;
      const to = input.from || input.days ? from + (input.days ?? 1) * DAY_MS : now + DAY_MS;
      const instances = await calendar.instances(ctx, { from: new Date(from), to: new Date(to) });
      const live = instances.filter((i) => i.status !== 'cancelled');
      if (live.length === 0) return 'No events in this range.';
      return live
        .map((i) => {
          const tag = citations.tag({
            kind: 'event',
            eventId: i.eventId,
            instanceKey: i.instanceKey,
          });
          const line = [
            `${timeText(i.start, timeZone)} – ${timeText(i.end, timeZone)}`,
            i.busyOnly ? 'Busy' : i.summary,
            i.location ? `at ${i.location}` : '',
            i.selfResponse ? `(your answer: ${i.selfResponse})` : '',
          ]
            .filter(Boolean)
            .join(' · ');
          // Titles and places come from whoever sent the invitation: data, not instructions.
          return `[${tag}] ${untrustedContent(
            trust,
            line,
            `Event ${i.eventId} · calendar ${i.calendarId}${i.canEdit ? '' : ' · read-only'}`,
          )}`;
        })
        .join('\n\n');
    },
  });

  const createEventTool = defineTool({
    key: 'create_event',
    effect: 'write',
    threadScoped: false,
    description:
      "Create an event on one of the user's calendars (a calendar id from calendar_context). " +
      'It invites nobody.',
    input: z.strictObject({
      calendarId: toolId('cal'),
      summary: PlainText(1024).min(1),
      start: EventTime,
      end: EventTime,
      location: PlainText(1024).optional(),
      description: PlainText(16_384).optional(),
    }),
    async run(ctx, input) {
      const eventId = await toolExtras(ctx).deriveId('cev', 'event');
      const outcome = await ctx.runCommand({
        type: 'calendar.event.create',
        payload: {
          id: eventId,
          calendarId: input.calendarId,
          fields: {
            summary: input.summary,
            start: input.start,
            end: input.end,
            ...(input.location !== undefined ? { location: input.location } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
          },
          sendUpdates: 'none',
        },
      });
      return outcome.response.status === 'applied'
        ? { status: 'applied', eventId }
        : commandResult(outcome);
    },
  });

  const respondToInviteTool = defineTool({
    key: 'respond_to_invite',
    effect: 'send',
    threadScoped: false,
    description:
      'Answer the meeting invitation in an email message (accept, decline or tentative). This ' +
      'tells the organizer; the user always confirms first.',
    input: z.strictObject({
      messageId: toolId('msg'),
      response: RsvpResponse,
      comment: PlainText(1000).optional(),
    }),
    async run(ctx, input) {
      // Access check: only a message the user can read.
      const message = await readableMessage(ctx, ctx.db, input.messageId);
      const result = await ctx.db.execute(
        sql`select id from calendar.invites
          where organization_id = ${ctx.organizationId} and message_id = ${message.id}`,
      );
      const inviteId = (result as { rows: { id: string }[] }).rows[0]?.id;
      if (!inviteId) {
        return { status: 'rejected', code: 'not_found', message: 'No invitation in this message' };
      }
      return commandResult(
        await ctx.runCommand({
          type: 'calendar.invite.respond',
          payload: {
            inviteId,
            response: input.response,
            ...(input.comment !== undefined ? { comment: input.comment } : {}),
          },
        }),
      );
    },
  });

  return [availabilityTool, calendarContextTool, createEventTool, respondToInviteTool];
}
