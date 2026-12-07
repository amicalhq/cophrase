// SPDX-License-Identifier: AGPL-3.0-only

// Event descriptions are untrusted provider HTML rendered inline in the app (the inspector sets
// it as inner HTML). End to end through the route: what a provider stores reaches
// `descriptionHtml` only as the composed `calendar` sanitizer profile leaves it, with scripts,
// event handlers, `javascript:`/`data:` links, images and other remote resources, styles,
// frames and forms removed; when the profile refuses the input or fails, no HTML is served at
// all (the text still is).
import type { CalendarEventDetail } from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { createCalendarSanitizer } from '@cophrase/sanitize';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { descriptionSanitizerFrom, type DescriptionSanitizer } from '../src/index.ts';
import { events } from '../src/schema.ts';
import {
  DRIVERS,
  FIXED_NOW,
  createCalendarDatabase,
  createHarness,
  type Harness,
  type MailboxFixture,
} from './helpers.ts';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

const HOSTILE = [
  '<p>Agenda for <b>Thursday</b>: <a href="https://docs.example.org/plan" onclick="steal()">plan</a></p>',
  '<script>alert(1)</script>',
  '<p onmouseover="alert(2)" style="background:url(https://track.example/bg.png)">hover me</p>',
  '<a href="javascript:alert(3)">js link</a>',
  '<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCg0KTwvc2NyaXB0Pg==">data link</a>',
  '<a href="  JaVaScRiPt:alert(5)">spaced js link</a>',
  '<img src="https://track.example/pixel.png" onerror="alert(6)">',
  '<img src="data:image/png;base64,iVBORw0KGgo=">',
  '<link rel="stylesheet" href="https://track.example/x.css">',
  '<style>p { background: url(https://track.example/css.png) }</style>',
  '<iframe src="https://frame.example/embed"></iframe>',
  '<form action="https://phish.example/login"><input name="password"><button>Sign in</button></form>',
  '<svg onload="alert(7)"><a href="https://svg.example">svg</a></svg>',
  '<video src="https://media.example/v.mp4"></video><object data="https://media.example/o"></object>',
  '<p id="root" class="x" name="y">clobber</p>',
].join('');

/** Everything the profile must remove, as patterns over the served HTML. */
const FORBIDDEN = [
  /<script/i,
  /alert\(/i,
  /\son[a-z]+\s*=/i,
  /javascript:/i,
  /data:/i,
  /<img/i,
  /<link/i,
  /<style/i,
  /style\s*=/i,
  /<iframe/i,
  /<form/i,
  /<input/i,
  /<button/i,
  /<svg/i,
  /<video/i,
  /<object/i,
  /track\.example/i,
  /frame\.example/i,
  /phish\.example/i,
  /media\.example/i,
  /\sid\s*=/i,
  /\sclass\s*=/i,
  /\sname\s*=/i,
];

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`event description sanitizing (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness | undefined;

    beforeAll(async () => {
      handle = await createCalendarDatabase(driver);
    });
    afterAll(async () => {
      await handle?.close();
    });
    afterEach(async () => {
      await h?.close();
      h = undefined;
    });

    /** A harness whose module is composed as the server host and the desktop utility compose it. */
    async function start(sanitizeDescription: DescriptionSanitizer | undefined) {
      h = await createHarness(handle, {
        calendar: sanitizeDescription ? { sanitizeDescription } : {},
      });
      return h;
    }

    async function detailOf(
      harness: Harness,
      mailbox: MailboxFixture,
      providerId: string,
    ): Promise<CalendarEventDetail> {
      await harness.syncUntilIdle(mailbox);
      const [row] = await handle.db
        .select()
        .from(events)
        .where(and(eq(events.mailboxId, mailbox.id), eq(events.providerEventId, providerId)));
      expect(row).toBeTruthy();
      const response = await harness.get<CalendarEventDetail>(`/v1/calendar/events/${row!.id}`);
      expect(response.status).toBe(200);
      return response.body;
    }

    const composed = () => descriptionSanitizerFrom(createCalendarSanitizer());

    it('removes scripts, handlers, unsafe links, remote resources, styles, frames and forms (Google)', async () => {
      const harness = await start(composed());
      const mailbox = await harness.addMailbox('gmail');
      const id = harness.google.addEvent(harness.google.address, {
        summary: 'Planning',
        description: HOSTILE,
        start: { dateTime: iso(FIXED_NOW + DAY), timeZone: 'UTC' },
        end: { dateTime: iso(FIXED_NOW + DAY + HOUR), timeZone: 'UTC' },
      });
      const detail = await detailOf(harness, mailbox, id);
      const html = detail.descriptionHtml;
      expect(html).not.toBeNull();
      for (const pattern of FORBIDDEN) expect(html).not.toMatch(pattern);
      // What the profile keeps: text, basic formatting and safe links.
      expect(html).toContain('<b>Thursday</b>');
      expect(html).toContain('href="https://docs.example.org/plan"');
      expect(html).toContain('rel="noopener noreferrer nofollow"');
      expect(html).toContain('hover me');
      expect(detail.descriptionText).toContain('Agenda for Thursday');
      expect(detail.descriptionText).not.toMatch(/<script|alert\(|track\.example/i);
    });

    it('removes the same from an Outlook HTML body', async () => {
      const harness = await start(composed());
      const mailbox = await harness.addMailbox('microsoft');
      const id = harness.graph.addEvent(harness.graph.primaryCalendarId, {
        subject: 'Planning',
        body: { contentType: 'html', content: `<html><body>${HOSTILE}</body></html>` },
        start: { dateTime: iso(FIXED_NOW + DAY).slice(0, 19), timeZone: 'UTC' },
        end: { dateTime: iso(FIXED_NOW + DAY + HOUR).slice(0, 19), timeZone: 'UTC' },
      });
      const detail = await detailOf(harness, mailbox, id);
      const html = detail.descriptionHtml;
      expect(html).not.toBeNull();
      for (const pattern of FORBIDDEN) expect(html).not.toMatch(pattern);
      expect(html).toContain('<b>Thursday</b>');
    });

    it('serves no HTML when the profile refuses the input (nesting too deep)', async () => {
      const harness = await start(composed());
      const mailbox = await harness.addMailbox('gmail');
      const deep = `${'<div>'.repeat(80)}deep <b>text</b>${'</div>'.repeat(80)}`;
      const id = harness.google.addEvent(harness.google.address, {
        summary: 'Deep',
        description: deep,
        start: { dateTime: iso(FIXED_NOW + DAY), timeZone: 'UTC' },
        end: { dateTime: iso(FIXED_NOW + DAY + HOUR), timeZone: 'UTC' },
      });
      const detail = await detailOf(harness, mailbox, id);
      expect(detail.descriptionHtml).toBeNull();
      expect(detail.descriptionText).toBe('deep text');
    });

    it('serves no HTML when the sanitizer throws or refuses', async () => {
      const throwing = descriptionSanitizerFrom({
        sanitize: () => {
          throw new Error('DOM unavailable');
        },
      });
      const refusing = descriptionSanitizerFrom({ sanitize: () => ({ ok: false }) });
      for (const sanitizer of [throwing, refusing]) {
        const harness = await start(sanitizer);
        const mailbox = await harness.addMailbox('gmail');
        const id = harness.google.addEvent(harness.google.address, {
          summary: 'Failing',
          description: '<p>Hello <script>alert(1)</script></p>',
          start: { dateTime: iso(FIXED_NOW + DAY), timeZone: 'UTC' },
          end: { dateTime: iso(FIXED_NOW + DAY + HOUR), timeZone: 'UTC' },
        });
        const detail = await detailOf(harness, mailbox, id);
        expect(detail.descriptionHtml).toBeNull();
        expect(detail.descriptionText).not.toBeNull();
        await harness.close();
        h = undefined;
      }
    });

    it('serves no HTML without a composed sanitizer', async () => {
      const harness = await start(undefined);
      const mailbox = await harness.addMailbox('gmail');
      const id = harness.google.addEvent(harness.google.address, {
        summary: 'Unsanitized',
        description: '<p>Hi <img src="https://track.example/p.png"></p>',
        start: { dateTime: iso(FIXED_NOW + DAY), timeZone: 'UTC' },
        end: { dateTime: iso(FIXED_NOW + DAY + HOUR), timeZone: 'UTC' },
      });
      const detail = await detailOf(harness, mailbox, id);
      expect(detail.descriptionHtml).toBeNull();
      expect(detail.descriptionText).toBe('Hi');
    });
  });
}
