// SPDX-License-Identifier: AGPL-3.0-only

// `GET /v1/calendar/events/:id`: one event with its description and series. Descriptions are
// untrusted provider HTML or text: HTML goes through the injected `calendar` sanitizer profile
// (none configured: no HTML is served, only text), text is served as text.
import { organizationScope } from '@cophrase/db';
import type { CalendarEventDetail } from '@cophrase/contracts';
import type { Executor, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { accessibleMailboxes } from '@cophrase/mail';
import { ServerError } from '@cophrase/server';
import { eq, inArray } from 'drizzle-orm';
import { busyOnly, endOf, liveCalendars, startOf, toCalendarEvent } from '../entities.ts';
import { events } from '../schema.ts';
import { expandSeries } from '../time/index.ts';

/**
 * Sanitizes untrusted description HTML (the `calendar` profile: text, links, basic formatting).
 * An empty result means "no HTML": the detail then serves only the text.
 */
export type DescriptionSanitizer = (html: string) => string;

/** The `calendar` sanitizer profile's shape (`createCalendarSanitizer` in `@cophrase/sanitize`). */
export interface CalendarHtmlSanitizer {
  sanitize(html: string): { ok: true; html: string } | { ok: false };
}

/**
 * The description sanitizer composition passes to the module: the `calendar` profile's HTML, or
 * no HTML at all when the profile refuses the input (too large, too deep) or throws. The event
 * detail is rendered inline in the app, so a failure must never fall back to the raw HTML.
 */
export function descriptionSanitizerFrom(profile: CalendarHtmlSanitizer): DescriptionSanitizer {
  return (html) => {
    try {
      const result = profile.sanitize(html);
      return result.ok ? result.html : '';
    } catch {
      return '';
    }
  };
}

const FORMATTING = /<(b|strong|i|em|u|ul|ol|li|h[1-6]|table|blockquote|pre|code)\b/i;

/** Text of an HTML description (tags dropped, entities for the common few decoded). */
export function htmlToText(html: string): string {
  return (
    html
      // Script, style and other non-text content is not text (served as text, never run, but
      // "alert(1)" or CSS in a description is noise).
      .replace(/<(script|style|template|noscript)\b[^>]*>[\s\S]*?(<\/\1\s*>|$)/gi, '')
      .replace(/<(br|\/p|\/div|\/li|\/h[1-6])\b[^>]*>/gi, '\n')
      .replace(/<[^>]*>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, '&')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  );
}

/** Whether local expansion can handle the series (edits as a series are offered). */
function expandable(
  master: Parameters<typeof startOf>[0] &
    Parameters<typeof endOf>[0] & { recurrence: string[] | null },
): boolean {
  if (!master.recurrence || master.recurrence.length === 0) return false;
  const start = startOf(master);
  const from = 'date' in start ? new Date(`${start.date}T00:00:00Z`) : new Date(start.instant);
  const result = expandSeries(
    { start, end: endOf(master), recurrence: master.recurrence },
    { from, to: new Date(from.getTime() + 86_400_000) },
  );
  return result.ok;
}

export async function calendarEventDetail(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  eventId: Id<'cev'>,
  sanitize: DescriptionSanitizer | undefined,
): Promise<CalendarEventDetail> {
  const mailboxIds = (await accessibleMailboxes(ctx, db)).map((mailbox) => mailbox.id);
  const [row] = await db
    .select()
    .from(events)
    .where(
      organizationScope(ctx.organizationId).where(
        events,
        eq(events.id, eventId),
        mailboxIds.length > 0
          ? inArray(events.mailboxId, mailboxIds)
          : eq(events.id, 'cev_none' as Id<'cev'>),
      ),
    );
  const calendar = row
    ? (await liveCalendars(db, ctx.organizationId, [row.mailboxId])).find(
        (c) => c.id === row.calendarId,
      )
    : undefined;
  if (!row || !calendar) throw new ServerError('not_found', 'Event not found');
  const [master] = row.recurringEventId
    ? await db
        .select()
        .from(events)
        .where(organizationScope(ctx).where(events, eq(events.id, row.recurringEventId)))
    : [];
  const seriesRow = row.kind === 'master' ? row : master;
  const hidden = busyOnly(calendar);
  let descriptionHtml: string | null = null;
  let descriptionText: string | null = null;
  let descriptionFormatted = false;
  if (!hidden && row.description) {
    if (row.descriptionType === 'html') {
      descriptionText = htmlToText(row.description);
      // An empty result (refused, failed, or nothing left after cleaning) serves no HTML.
      descriptionHtml = (sanitize ? sanitize(row.description) : '') || null;
      descriptionFormatted = FORMATTING.test(row.description);
    } else {
      descriptionText = row.description;
    }
  }
  return {
    event: toCalendarEvent(row, calendar),
    descriptionHtml,
    descriptionText,
    descriptionFormatted,
    series: master ? toCalendarEvent(master, calendar) : null,
    seriesEditable: seriesRow ? expandable(seriesRow) : false,
  };
}
