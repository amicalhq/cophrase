// SPDX-License-Identifier: AGPL-3.0-only

// Invitations end to end on PGlite and Postgres: capture → ingest handler → `calendar.invites`
// job (part read, bounded parse, verification, link) → the invite card, RSVP routing and "Add to
// calendar". Adversarial cases: spoofed and mismatched organizers, a forged CANCEL with a real
// UID, unreadable and oversized parts, spam and trash, URLs never fetched.
import {
  CALENDAR_COMMANDS,
  type AddInviteToCalendarResult,
  type CalendarInviteDetail,
  type RespondToInviteResult,
} from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { DkimTemporaryError, loadMailbox } from '@cophrase/mail';
import { drafts, messages } from '@cophrase/mail/schema';
import { ProviderError } from '@cophrase/mail-providers';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { lex, type ImipReplyRequest } from '../src/index.ts';
import { DKIM_RETRY_DELAY_MS, DKIM_RETRY_WINDOW_MS } from '../src/invites/job.ts';
import { calendars, eventOps, events, invites } from '../src/schema.ts';
import { DRIVERS, FIXED_NOW, changesSince, createCalendarDatabase } from './helpers.ts';
import {
  createInviteHarness,
  dkimKey,
  icsText,
  inviteMessage,
  type InviteHarness,
  type InviteMailbox,
} from './invites-helpers.ts';

const HOUR = 3_600_000;
/** Olga's domain publishes this DKIM key; DNS is this table. */
const OLGA_DKIM = dkimKey('example.com');
const ATTACKER_DKIM = dkimKey('example.com');
const DNS: Record<string, string[]> = { [OLGA_DKIM.name]: [OLGA_DKIM.record] };
let dnsDown = false;
const resolveTxt = (name: string) =>
  dnsDown
    ? Promise.reject(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' }))
    : DNS[name]
      ? Promise.resolve(DNS[name])
      : Promise.reject(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }));
const AR = (value: string) => ({ name: 'Authentication-Results', value });
/** iCloud's receiver block (as on a real message), for a From at example.com. */
const icloudBlock = (dmarc: 'pass' | 'fail') => [
  AR('bimi.icloud.com; bimi=skipped reason="insufficient dmarc"'),
  AR('arc.icloud.com; arc=none'),
  AR(`dmarc.icloud.com; dmarc=${dmarc} header.from=example.com`),
  AR('dkim-verifier.icloud.com; dkim=pass header.d=example.com header.i=@example.com'),
  AR('spf.icloud.com; spf=pass smtp.mailfrom=olga@example.com'),
];
const iso = (ms: number) => new Date(ms).toISOString();
const START = Date.parse('2026-11-10T15:00:00Z');

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`invitations (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: InviteHarness;
    const replies: ImipReplyRequest[] = [];

    beforeAll(async () => {
      handle = await createCalendarDatabase(driver);
    });
    afterAll(async () => {
      await handle?.close();
    });
    beforeEach(async () => {
      replies.length = 0;
      h = await createInviteHarness(handle, {
        invites: {
          resolveTxt,
          sendImipReply: (_tx, _ctx, request) => {
            replies.push(request);
            return Promise.resolve(newId('drf'));
          },
        },
      });
    });
    afterEach(async () => {
      await h.close();
    });

    const inviteOf = async (mailbox: InviteMailbox, providerMessageId: string) => {
      const [row] = await handle.db
        .select({ invite: invites })
        .from(invites)
        .innerJoin(messages, eq(messages.id, invites.messageId))
        .where(
          and(eq(invites.mailboxId, mailbox.id), eq(messages.providerMessageId, providerMessageId)),
        );
      return row?.invite;
    };
    const primaryCalendar = async (mailbox: InviteMailbox): Promise<Id<'cal'>> => {
      const [row] = await handle.db
        .select({ id: calendars.id })
        .from(calendars)
        .where(and(eq(calendars.mailboxId, mailbox.id), eq(calendars.isPrimary, true)));
      if (!row) throw new Error('no primary calendar (sync first)');
      return row.id;
    };
    const detail = async (id: Id<'civ'>) => {
      const response = await h.get<CalendarInviteDetail>(`/v1/calendar/invites/${id}`);
      expect(response.status).toBe(200);
      return response.body;
    };
    /** A meeting the organizer sent, as Google stored it on the user's primary calendar. */
    const googleMeeting = (organizer = 'olga@example.com', status?: 'cancelled') => {
      const id = h.google.addEvent(h.google.address, {
        summary: 'Planning (provider)',
        start: { dateTime: iso(START), timeZone: 'UTC' },
        end: { dateTime: iso(START + HOUR), timeZone: 'UTC' },
        organizer: { email: organizer },
        attendees: [
          { email: organizer, organizer: true, responseStatus: 'accepted' },
          { email: h.google.address, self: true, responseStatus: 'needsAction' },
        ],
        ...(status ? { status } : {}),
      });
      return { id, uid: h.google.event(h.google.address, id)!.iCalUID! };
    };

    describe('Gmail', () => {
      let mailbox: InviteMailbox;
      beforeEach(async () => {
        mailbox = await h.addMailbox('gmail');
      });

      it('queues the job at ingest, reads a verified REQUEST and offers an iMIP answer', async () => {
        const invite = inviteMessage(mailbox.address);
        await h.deliver(mailbox, [invite]);
        expect(await h.queuedInviteJobs(mailbox)).toBe(1);
        await h.runInvites(mailbox);
        const row = await inviteOf(mailbox, invite.message.providerMessageId);
        expect(row).toMatchObject({
          state: 'parsed',
          method: 'REQUEST',
          uid: 'uid-1@example.com',
          sequence: 0,
          summary: 'Planning',
          verified: true,
          unverifiedReasons: [],
          eventId: null,
          selfResponse: 'needsAction',
          organizer: { email: 'olga@example.com', name: 'Olga', self: false },
        });
        expect(row!.startAt?.toISOString()).toBe(iso(START));
        expect(h.notified.length).toBeGreaterThan(0);

        const card = await detail(row!.id);
        expect(card.state).toBe('invitation');
        expect(card.event).toBeNull();
        expect(card.actions).toMatchObject({ respond: 'imip', remove: false });

        // RSVP without a linked event: one REPLY To the organizer, with the invite's identity.
        const result = await h.command<RespondToInviteResult>(CALENDAR_COMMANDS.respondToInvite, {
          inviteId: row!.id,
          response: 'accepted',
          comment: 'See you',
        });
        expect(result.status).toBe('applied');
        expect(result.result?.route).toBe('imip');
        expect(replies).toHaveLength(1);
        const reply = replies[0]!;
        expect(reply.to.email).toBe('olga@example.com');
        expect(reply.from.email).toBe(mailbox.address);
        expect(reply.subject).toBe('Accepted: Planning');
        expect(reply.icalEvent.method).toBe('REPLY');
        const lexed = lex(reply.icalEvent.content);
        expect(lexed.ok).toBe(true);
        const vevent = lexed.ok ? lexed.calendar.components[0]! : null;
        const props = Object.fromEntries(vevent!.properties.map((p) => [p.name, p]));
        expect(props.UID?.value).toBe('uid-1@example.com');
        expect(props.SEQUENCE?.value).toBe('0');
        expect(props.DTSTAMP?.value).toBe('20261104T120000Z');
        expect(props.ATTENDEE?.params.get('PARTSTAT')).toEqual(['ACCEPTED']);
        expect(props.ATTENDEE?.value).toBe(`mailto:${mailbox.address}`);
        expect(vevent!.properties.filter((p) => p.name === 'ATTENDEE')).toHaveLength(1);
      });

      it('keeps an answer sent by mail on the invite, for every client', async () => {
        const invite = inviteMessage(mailbox.address);
        await h.deliver(mailbox, [invite]);
        await h.runInvites(mailbox);
        const row = await inviteOf(mailbox, invite.message.providerMessageId);
        expect(row?.repliedResponse).toBeNull();
        expect((await detail(row!.id)).invite.repliedResponse).toBeNull();

        const answer = (response: 'accepted' | 'tentative' | 'declined') =>
          h.command<RespondToInviteResult>(CALENDAR_COMMANDS.respondToInvite, {
            inviteId: row!.id,
            response,
          });
        expect((await answer('tentative')).result?.route).toBe('imip');
        const answered = await inviteOf(mailbox, invite.message.providerMessageId);
        // The answer sent; the invite's own PARTSTAT stays what the organizer's mail said.
        expect(answered).toMatchObject({
          repliedResponse: 'tentative',
          selfResponse: 'needsAction',
          revision: row!.revision + 1,
        });
        const card = await detail(row!.id);
        expect(card.invite.repliedResponse).toBe('tentative');
        expect(card.actions.respond).toBe('imip');
        // Clients following the feed read the card again at the new revision.
        const changes = await changesSince(handle, mailbox.organizationId, '0', [
          { type: 'mailbox', id: mailbox.id },
        ]);
        const last = changes.filter((c) => c.entity === 'calendar_invite').at(-1);
        expect(last).toMatchObject({ entityId: row!.id, revision: answered!.revision });
        expect(last?.commandId).toBeDefined();
        expect((last?.data as { repliedResponse?: string }).repliedResponse).toBe('tentative');

        // A changed mind replaces it.
        await answer('declined');
        expect((await detail(row!.id)).invite.repliedResponse).toBe('declined');
      });

      it('answers one occurrence with its RECURRENCE-ID', async () => {
        const invite = inviteMessage(mailbox.address, {
          ics: icsText({
            attendees: [mailbox.address],
            recurrenceId: '20261117T150000Z',
            sequence: 4,
          }),
        });
        await h.deliver(mailbox, [invite]);
        await h.runInvites(mailbox);
        const row = await inviteOf(mailbox, invite.message.providerMessageId);
        expect(row?.recurrenceId).toBe('2026-11-17T15:00:00.000Z');
        await h.command(CALENDAR_COMMANDS.respondToInvite, {
          inviteId: row!.id,
          response: 'declined',
        });
        expect(replies[0]!.icalEvent.content).toContain('\r\nRECURRENCE-ID:20261117T150000Z\r\n');
        expect(replies[0]!.icalEvent.content).toContain('\r\nSEQUENCE:4\r\n');
        expect(replies[0]!.icalEvent.content).toContain('PARTSTAT=DECLINED');
      });

      it('links to the provider event and answers through it (also when unverified)', async () => {
        const meeting = googleMeeting();
        await h.runCalendarSync(mailbox);
        const verified = inviteMessage(mailbox.address, {
          ics: icsText({ uid: meeting.uid, attendees: [mailbox.address] }),
        });
        const spoofed = inviteMessage(mailbox.address, {
          authenticated: false,
          ics: icsText({ uid: meeting.uid, attendees: [mailbox.address] }),
        });
        await h.deliver(mailbox, [verified, spoofed]);
        await h.runInvites(mailbox);
        const [event] = await handle.db
          .select()
          .from(events)
          .where(and(eq(events.mailboxId, mailbox.id), eq(events.providerEventId, meeting.id)));
        const good = await inviteOf(mailbox, verified.message.providerMessageId);
        expect(good).toMatchObject({ verified: true, eventId: event!.id });
        const bad = await inviteOf(mailbox, spoofed.message.providerMessageId);
        expect(bad).toMatchObject({
          verified: false,
          unverifiedReasons: ['unauthenticated_from'],
          eventId: event!.id,
        });

        const card = await detail(bad!.id);
        // The provider's event, not the mail's: its title comes from Google.
        expect(card.event?.summary).toBe('Planning (provider)');
        expect(card.actions).toMatchObject({ respond: 'event', remove: false });
        const result = await h.command<RespondToInviteResult>(CALENDAR_COMMANDS.respondToInvite, {
          inviteId: bad!.id,
          response: 'tentative',
        });
        expect(result.status).toBe('applied');
        expect(result.result).toMatchObject({
          route: 'event',
          draftId: null,
          event: { eventId: event!.id, undoable: true },
        });
        expect(replies).toHaveLength(0);
        // The write-back's own respond ran: one queued respond op, the answer shown at once.
        const ops = await handle.db.select().from(eventOps).where(eq(eventOps.eventId, event!.id));
        expect(ops).toHaveLength(1);
        expect(ops[0]).toMatchObject({ kind: 'respond', state: 'queued' });
        const [after] = await handle.db.select().from(events).where(eq(events.id, event!.id));
        expect(after?.selfResponse).toBe('tentative');
        expect(after?.pendingFields).toContain('response');
        // The invite command's id undoes it like the event's own respond (inside the delay).
        const undo = await h.command<{ undone: number }>(CALENDAR_COMMANDS.undo, {
          commandIds: [result.commandId],
        });
        expect(undo.result?.undone).toBe(1);
        const [undone] = await handle.db.select().from(events).where(eq(events.id, event!.id));
        expect(undone?.selfResponse).toBe('needsAction');
        expect(
          await handle.db.select().from(eventOps).where(eq(eventOps.eventId, event!.id)),
        ).toEqual([]);
      });

      it('answers the series the card showed, not an occurrence named only by the mail', async () => {
        const masterId = h.google.addEvent(h.google.address, {
          summary: 'Weekly',
          start: { dateTime: iso(START), timeZone: 'UTC' },
          end: { dateTime: iso(START + HOUR), timeZone: 'UTC' },
          recurrence: ['RRULE:FREQ=WEEKLY'],
          organizer: { email: 'olga@example.com' },
          attendees: [
            { email: 'olga@example.com', organizer: true, responseStatus: 'accepted' },
            { email: h.google.address, self: true, responseStatus: 'needsAction' },
          ],
        });
        const uid = h.google.event(h.google.address, masterId)!.iCalUID!;
        await h.runCalendarSync(mailbox);
        const spoofed = inviteMessage(mailbox.address, {
          authenticated: false,
          ics: icsText({ uid, recurrenceId: '20261117T150000Z', attendees: [mailbox.address] }),
        });
        await h.deliver(mailbox, [spoofed]);
        await h.runInvites(mailbox);
        const row = await inviteOf(mailbox, spoofed.message.providerMessageId);
        const card = await detail(row!.id);
        expect(card.event?.kind).toBe('master');
        const result = await h.command<RespondToInviteResult>(CALENDAR_COMMANDS.respondToInvite, {
          inviteId: row!.id,
          response: 'declined',
        });
        expect(result.status).toBe('applied');
        expect(result.result?.event).toMatchObject({ eventId: card.event!.id, instanceKey: null });
        // No occurrence placeholder was made for the mail's RECURRENCE-ID.
        const members = await handle.db
          .select({ id: events.id })
          .from(events)
          .where(and(eq(events.mailboxId, mailbox.id), eq(events.kind, 'exception')));
        expect(members).toEqual([]);
        const [op] = await handle.db
          .select()
          .from(eventOps)
          .where(eq(eventOps.eventId, card.event!.id));
        expect(op).toMatchObject({ kind: 'respond', scope: 'all' });
      });

      it('marks spoofed and mismatched organizers unverified and never acts on them', async () => {
        const unauthenticated = inviteMessage(mailbox.address, { authenticated: false });
        const notSender = inviteMessage(mailbox.address, { from: 'mallory@example.net' });
        await h.deliver(mailbox, [unauthenticated, notSender]);
        await h.runInvites(mailbox);
        const a = await inviteOf(mailbox, unauthenticated.message.providerMessageId);
        const b = await inviteOf(mailbox, notSender.message.providerMessageId);
        expect(a).toMatchObject({ verified: false, unverifiedReasons: ['unauthenticated_from'] });
        expect(b).toMatchObject({ verified: false, unverifiedReasons: ['organizer_not_sender'] });
        for (const row of [a!, b!]) {
          const card = await detail(row.id);
          expect(card.state).toBe('invitation');
          expect(card.actions).toEqual({
            respond: null,
            respondRefusal: 'unverified',
            remove: false,
            addToCalendar: false,
          });
          const refused = await h.command(CALENDAR_COMMANDS.respondToInvite, {
            inviteId: row.id,
            response: 'accepted',
          });
          expect(refused.status).toBe('rejected');
          expect(refused.error?.details?.reason).toBe('unverified');
          await h.runCalendarSync(mailbox);
          const add = await h.command(CALENDAR_COMMANDS.addInvite, {
            inviteId: row.id,
            calendarId: await primaryCalendar(mailbox),
          });
          expect(add.status).toBe('rejected');
          expect(add.error?.details?.reason).toBe('unverified');
        }
        expect(replies).toHaveLength(0);
      });

      it('marks an organizer other than the linked event’s as mismatched', async () => {
        const meeting = googleMeeting('olga@example.com');
        await h.runCalendarSync(mailbox);
        // An authenticated sender claiming to organize someone else's meeting.
        const claim = inviteMessage(mailbox.address, {
          from: 'mallory@example.net',
          ics: icsText({
            uid: meeting.uid,
            organizer: 'mallory@example.net',
            attendees: [mailbox.address],
          }),
        });
        await h.deliver(mailbox, [claim]);
        await h.runInvites(mailbox);
        const row = await inviteOf(mailbox, claim.message.providerMessageId);
        expect(row).toMatchObject({ verified: false, unverifiedReasons: ['organizer_mismatch'] });
      });

      it('a forged CANCEL with a real UID leaves the event alone and shows nothing cancelled', async () => {
        const meeting = googleMeeting();
        await h.runCalendarSync(mailbox);
        const forged = inviteMessage(mailbox.address, {
          method: 'CANCEL',
          authenticated: false,
          ics: icsText({
            method: 'CANCEL',
            uid: meeting.uid,
            sequence: 9,
            extra: ['STATUS:CANCELLED'],
          }),
        });
        await h.deliver(mailbox, [forged]);
        await h.runInvites(mailbox);
        const row = await inviteOf(mailbox, forged.message.providerMessageId);
        expect(row).toMatchObject({ method: 'CANCEL', verified: false });
        const card = await detail(row!.id);
        expect(card.state).toBe('invitation');
        expect(card.actions.remove).toBe(false);
        const [event] = await handle.db
          .select({ status: events.status })
          .from(events)
          .where(and(eq(events.mailboxId, mailbox.id), eq(events.providerEventId, meeting.id)));
        expect(event?.status).toBe('confirmed');
        expect(h.google.event(h.google.address, meeting.id)?.status).toBe('confirmed');
      });

      it('a verified CANCEL never shows Cancelled from mail; it only withholds a mail answer', async () => {
        const meeting = googleMeeting();
        await h.runCalendarSync(mailbox);
        const request = inviteMessage(mailbox.address, {
          ics: icsText({ uid: meeting.uid, attendees: [mailbox.address] }),
        });
        const cancel = inviteMessage(mailbox.address, {
          method: 'CANCEL',
          ics: icsText({ method: 'CANCEL', uid: meeting.uid, sequence: 1 }),
        });
        await h.deliver(mailbox, [request, cancel]);
        await h.runInvites(mailbox);
        const row = await inviteOf(mailbox, cancel.message.providerMessageId);
        expect(row?.verified).toBe(true);
        // Verified, but the provider still has the meeting: not cancelled, nothing to remove.
        expect(await detail(row!.id)).toMatchObject({
          state: 'invitation',
          actions: { remove: false },
        });
        // The organizer deletes it at Google: sync reports it deleted and the row goes away.
        h.google.updateEvent(h.google.address, meeting.id, { status: 'cancelled' });
        await h.runCalendarSync(mailbox);
        const gone = await handle.db
          .select({ id: events.id })
          .from(events)
          .where(and(eq(events.mailboxId, mailbox.id), eq(events.providerEventId, meeting.id)));
        expect(gone).toEqual([]);
        // No provider event: still no "Cancelled" from mail, and no REPLY to a cancelled meeting.
        const requestRow = await inviteOf(mailbox, request.message.providerMessageId);
        const card = await detail(requestRow!.id);
        expect(card).toMatchObject({
          state: 'invitation',
          event: null,
          actions: { respond: null, respondRefusal: 'cancelled', remove: false },
        });
      });

      it('shows Updated for a verified REQUEST with a higher SEQUENCE, with the provider event', async () => {
        const meeting = googleMeeting();
        await h.runCalendarSync(mailbox);
        const first = inviteMessage(mailbox.address, {
          ics: icsText({ uid: meeting.uid, attendees: [mailbox.address], sequence: 0 }),
        });
        const update = inviteMessage(mailbox.address, {
          ics: icsText({ uid: meeting.uid, attendees: [mailbox.address], sequence: 1 }),
        });
        const spoofedUpdate = inviteMessage(mailbox.address, {
          authenticated: false,
          ics: icsText({ uid: meeting.uid, attendees: [mailbox.address], sequence: 2 }),
        });
        await h.deliver(mailbox, [first, update, spoofedUpdate]);
        await h.runInvites(mailbox);
        const firstRow = await inviteOf(mailbox, first.message.providerMessageId);
        const updateRow = await inviteOf(mailbox, update.message.providerMessageId);
        const spoofedRow = await inviteOf(mailbox, spoofedUpdate.message.providerMessageId);
        expect((await detail(firstRow!.id)).state).toBe('invitation');
        const card = await detail(updateRow!.id);
        expect(card.state).toBe('updated');
        expect(card.event?.summary).toBe('Planning (provider)');
        expect((await detail(spoofedRow!.id)).state).toBe('invitation');
      });

      it('ignores a verified CANCEL from another organizer reusing the UID', async () => {
        const request = inviteMessage(mailbox.address, {
          ics: icsText({ uid: 'shared@example.com', attendees: [mailbox.address] }),
        });
        // Authenticated as their own domain and organizer of their own "meeting": verified.
        const hostile = inviteMessage(mailbox.address, {
          method: 'CANCEL',
          from: 'mallory@example.net',
          ics: icsText({
            method: 'CANCEL',
            uid: 'shared@example.com',
            organizer: 'mallory@example.net',
            sequence: 99,
          }),
        });
        await h.deliver(mailbox, [request, hostile]);
        await h.runInvites(mailbox);
        expect((await inviteOf(mailbox, hostile.message.providerMessageId))?.verified).toBe(true);
        const row = await inviteOf(mailbox, request.message.providerMessageId);
        expect((await detail(row!.id)).actions.respond).toBe('imip');
      });

      it('links an invite read before its event was stored, on the next read', async () => {
        const meeting = googleMeeting();
        const invite = inviteMessage(mailbox.address, {
          ics: icsText({ uid: meeting.uid, attendees: [mailbox.address] }),
        });
        await h.deliver(mailbox, [invite]);
        await h.runInvites(mailbox);
        const row = await inviteOf(mailbox, invite.message.providerMessageId);
        expect(row?.eventId).toBeNull();
        expect((await detail(row!.id)).actions.respond).toBe('imip');
        await h.runCalendarSync(mailbox);
        const card = await detail(row!.id);
        expect(card.invite.eventId).not.toBeNull();
        expect(card.actions.respond).toBe('event');
      });

      it('skips invitations in spam and trash and the user’s own mail', async () => {
        const spam = inviteMessage(mailbox.address, { folders: ['SPAM'] });
        const trash = inviteMessage(mailbox.address, { folders: ['TRASH'] });
        await h.deliver(mailbox, [spam, trash]);
        expect(await h.queuedInviteJobs(mailbox)).toBe(0);
        const own = inviteMessage(mailbox.address, { from: mailbox.address });
        await h.deliver(mailbox, [own]);
        await h.runInvites(mailbox);
        for (const message of [spam, trash, own]) {
          expect(await inviteOf(mailbox, message.message.providerMessageId)).toBeUndefined();
        }
        expect(h.mail.attachmentReads).toBe(0);
      });

      it('stores unreadable parts, never fetches an oversized one, and fetches no URL', async () => {
        const malformed = inviteMessage(mailbox.address, { ics: 'BEGIN:VCALENDAR\r\nnot ics' });
        const oversized = inviteMessage(mailbox.address, { size: 300 * 1024 });
        const mismatch = inviteMessage(mailbox.address, { method: 'CANCEL' }); // part says REQUEST
        const urls = inviteMessage(mailbox.address, {
          ics: icsText({
            attendees: [mailbox.address],
            extra: [
              'ATTACH:https://attacker.example/a.pdf',
              'URL:https://attacker.example/u',
              'IMAGE;VALUE=URI:https://attacker.example/i.png',
            ],
          }),
        });
        await h.deliver(mailbox, [malformed, oversized, mismatch, urls]);
        await h.runInvites(mailbox);
        for (const message of [malformed, oversized, mismatch]) {
          const row = await inviteOf(mailbox, message.message.providerMessageId);
          expect(row).toMatchObject({ state: 'unreadable', verified: false, uid: null });
          const card = await detail(row!.id);
          expect(card.state).toBe('unreadable');
          expect(card.actions.respond).toBeNull();
        }
        // The oversized part was not read.
        expect(h.mail.attachmentReads).toBe(3);
        expect((await inviteOf(mailbox, urls.message.providerMessageId))?.state).toBe('parsed');
        expect(h.hosts.some((host) => host.includes('attacker'))).toBe(false);
      });

      it('retries a transient part read later and keeps going after the backoff', async () => {
        const invite = inviteMessage(mailbox.address);
        await h.deliver(mailbox, [invite]);
        h.mail.failNextAttachment = new ProviderError('rate_limited', 'slow down');
        // Run once by hand: the job reschedules itself with a backoff.
        await h.invites.job!.handle({
          db: handle.db,
          job: {
            id: newId('job'),
            kind: 'calendar.invites',
            payload: { mailboxId: mailbox.id },
            attempts: 0,
          },
          signal: new AbortController().signal,
          log: { warn: () => {}, info: () => {}, debug: () => {}, error: () => {} },
          notifyChanges: () => {},
        } as never);
        expect(await inviteOf(mailbox, invite.message.providerMessageId)).toBeUndefined();
        expect(await h.queuedInviteJobs(mailbox)).toBe(1);
        await h.runInvites(mailbox);
        expect((await inviteOf(mailbox, invite.message.providerMessageId))?.state).toBe('parsed');
      });

      it('reads REPLY and COUNTER without offering an answer', async () => {
        const reply = inviteMessage(mailbox.address, {
          method: 'REPLY',
          from: 'bob@example.com',
          ics: icsText({
            method: 'REPLY',
            organizer: mailbox.address,
            attendees: ['bob@example.com'],
          }),
        });
        await h.deliver(mailbox, [reply]);
        await h.runInvites(mailbox);
        const row = await inviteOf(mailbox, reply.message.providerMessageId);
        expect(row).toMatchObject({ method: 'REPLY', verified: true });
        const card = await detail(row!.id);
        expect(card.state).toBe('reply');
        expect(card.actions).toMatchObject({ respond: null, respondRefusal: 'not_a_request' });
      });

      it('imports what was verified, not what another reader finds in the raw part', async () => {
        await h.runCalendarSync(mailbox);
        // Verified as the attacker (From and the ORGANIZER our reader takes); a line our reader
        // skips names someone else.
        const ics = icsText({
          uid: 'differential@example.com',
          organizer: 'mallory@example.net',
          attendees: [mailbox.address],
        }).replace(
          'ORGANIZER;CN=Olga:mailto:mallory@example.net',
          'ORGANIZER;X:mailto:boss@corp.example\r\nORGANIZER;CN=Olga:mailto:mallory@example.net',
        );
        const invite = inviteMessage(mailbox.address, { from: 'mallory@example.net', ics });
        await h.deliver(mailbox, [invite]);
        await h.runInvites(mailbox);
        const row = await inviteOf(mailbox, invite.message.providerMessageId);
        expect(row).toMatchObject({
          verified: true,
          organizer: { email: 'mallory@example.net' },
        });
        const added = await h.command<AddInviteToCalendarResult>(CALENDAR_COMMANDS.addInvite, {
          inviteId: row!.id,
          calendarId: await primaryCalendar(mailbox),
        });
        expect(added.status).toBe('applied');
        const [imported] = h.google
          .events(h.google.address)
          .filter((e) => e.iCalUID === 'differential@example.com');
        expect(imported?.organizer?.email).toBe('mallory@example.net');
      });

      it('refuses to import when the part re-read now names another UID or organizer', async () => {
        await h.runCalendarSync(mailbox);
        const invite = inviteMessage(mailbox.address, {
          ics: icsText({ uid: 'swap@example.com', attendees: [mailbox.address] }),
        });
        await h.deliver(mailbox, [invite]);
        await h.runInvites(mailbox);
        const row = await inviteOf(mailbox, invite.message.providerMessageId);
        expect(row?.verified).toBe(true);
        const partRef = [...invite.parts.keys()][0]!;
        const calendarId = await primaryCalendar(mailbox);
        for (const swapped of [
          icsText({ uid: 'swap@example.com', organizer: 'boss@corp.example', attendees: [] }),
          icsText({ uid: 'other@example.com', attendees: [] }),
        ]) {
          invite.parts.set(partRef, new TextEncoder().encode(swapped));
          const added = await h.command(CALENDAR_COMMANDS.addInvite, {
            inviteId: row!.id,
            calendarId,
          });
          expect(added.status).toBe('rejected');
          expect(added.error?.details?.reason).toBe('import_refused');
        }
        expect(
          h.google
            .events(h.google.address)
            .filter((e) => ['swap@example.com', 'other@example.com'].includes(e.iCalUID ?? '')),
        ).toEqual([]);
      });

      it('adds a verified invite to the Google calendar through import, once', async () => {
        await h.runCalendarSync(mailbox);
        const invite = inviteMessage(mailbox.address, {
          ics: icsText({ uid: 'import-1@example.com', attendees: [mailbox.address] }),
        });
        await h.deliver(mailbox, [invite]);
        await h.runInvites(mailbox);
        const row = await inviteOf(mailbox, invite.message.providerMessageId);
        const card = await detail(row!.id);
        expect(card.actions.addToCalendar).toBe(true);
        const calendarId = await primaryCalendar(mailbox);
        const added = await h.command<AddInviteToCalendarResult>(CALENDAR_COMMANDS.addInvite, {
          inviteId: row!.id,
          calendarId,
        });
        expect(added.status).toBe('applied');
        expect(added.result?.created).toBe(true);
        const imported = h.google
          .events(h.google.address)
          .filter((e) => e.iCalUID === 'import-1@example.com');
        expect(imported).toHaveLength(1);
        // A second click before the next sync: Google refuses a UID it already has.
        const again = await h.command(CALENDAR_COMMANDS.addInvite, {
          inviteId: row!.id,
          calendarId,
        });
        expect(again.status).toBe('rejected');
        expect(again.error?.details?.reason).toBe('import_refused');
        expect(
          h.google.events(h.google.address).filter((e) => e.iCalUID === 'import-1@example.com'),
        ).toHaveLength(1);
        // After the sync the invite is linked: the card answers through the event instead.
        await h.runCalendarSync(mailbox);
        const linked = await detail(row!.id);
        expect(linked.actions).toMatchObject({ respond: 'event', addToCalendar: false });
      });
    });

    it('queues the REPLY in the send pipeline with the default sender (Gmail)', async () => {
      // A harness with the composed default: mail's queueCalendarReply.
      const real = await createInviteHarness(handle);
      try {
        const mailbox = await real.addMailbox('gmail');
        const invite = inviteMessage(mailbox.address);
        await real.deliver(mailbox, [invite]);
        await real.runInvites(mailbox);
        const [row] = await handle.db
          .select({ invite: invites })
          .from(invites)
          .innerJoin(messages, eq(messages.id, invites.messageId))
          .where(eq(messages.providerMessageId, invite.message.providerMessageId));
        const result = await real.command<RespondToInviteResult>(
          CALENDAR_COMMANDS.respondToInvite,
          { inviteId: row!.invite.id, response: 'accepted' },
        );
        expect(result.status).toBe('applied');
        const draftId = result.result!.draftId!;
        const [draft] = await handle.db.select().from(drafts).where(eq(drafts.id, draftId));
        expect(draft).toMatchObject({
          mailboxId: mailbox.id,
          state: 'queued',
          providerSync: 'local_only',
          subject: 'Accepted: Planning',
          inReplyTo: invite.message.rfcMessageId,
          addresses: { to: [{ email: 'olga@example.com', name: 'Olga' }], cc: [], bcc: [] },
          icalEvent: { method: 'REPLY' },
        });
        expect(draft!.icalEvent!.content).toContain(`ATTENDEE;PARTSTAT=ACCEPTED`);
        const queuedSends: unknown = await handle.db.execute(
          sql`select count(*)::int as n from public.jobs where kind = 'mail.send'
            and status = 'queued' and payload->>'mailboxId' = ${mailbox.id}`,
        );
        expect((queuedSends as { rows: Array<{ n: number }> }).rows[0]!.n).toBe(1);
      } finally {
        await real.close();
      }
    });

    describe('Outlook', () => {
      let mailbox: InviteMailbox;
      beforeEach(async () => {
        mailbox = await h.addMailbox('microsoft');
      });

      it('reads an eventMessage through the calendar adapter and links by provider id', async () => {
        const eventId = h.graph.addEvent(
          h.graph.primaryCalendarId,
          {
            subject: 'Review',
            start: { dateTime: iso(START).slice(0, 19), timeZone: 'UTC' },
            end: { dateTime: iso(START + HOUR).slice(0, 19), timeZone: 'UTC' },
          },
          { organizer: 'olga@example.com' },
        );
        await h.runCalendarSync(mailbox);
        const invite = inviteMessage(mailbox.address, { graphEventMessage: 'meetingRequest' });
        h.graph.addEventMessage(invite.message.providerMessageId, eventId);
        await h.deliver(mailbox, [invite]);
        await h.runInvites(mailbox);
        const row = await inviteOf(mailbox, invite.message.providerMessageId);
        const [event] = await handle.db
          .select()
          .from(events)
          .where(and(eq(events.mailboxId, mailbox.id), eq(events.providerEventId, eventId)));
        expect(row).toMatchObject({
          state: 'parsed',
          method: 'REQUEST',
          summary: 'Review',
          eventId: event!.id,
          verified: true,
        });
        expect(h.mail.attachmentReads).toBe(0);
        const card = await detail(row!.id);
        expect(card.actions.respond).toBe('event');
      });

      it('shows Cancelled and Remove only when the provider event is cancelled', async () => {
        const eventId = h.graph.addEvent(
          h.graph.primaryCalendarId,
          {
            subject: 'Review',
            start: { dateTime: iso(START).slice(0, 19), timeZone: 'UTC' },
            end: { dateTime: iso(START + HOUR).slice(0, 19), timeZone: 'UTC' },
          },
          { organizer: 'olga@example.com' },
        );
        await h.runCalendarSync(mailbox);
        const spoofed = inviteMessage(mailbox.address, {
          method: 'CANCEL',
          authenticated: false,
          graphEventMessage: 'meetingCancelled',
        });
        const real = inviteMessage(mailbox.address, {
          method: 'CANCEL',
          graphEventMessage: 'meetingCancelled',
        });
        h.graph.addEventMessage(spoofed.message.providerMessageId, eventId);
        h.graph.addEventMessage(real.message.providerMessageId, eventId);
        await h.deliver(mailbox, [spoofed, real]);
        await h.runInvites(mailbox);
        const spoofedRow = await inviteOf(mailbox, spoofed.message.providerMessageId);
        const realRow = await inviteOf(mailbox, real.message.providerMessageId);
        // Not cancelled at the provider yet: neither shows Cancelled.
        for (const row of [spoofedRow!, realRow!]) {
          expect((await detail(row.id)).state).toBe('invitation');
        }
        h.graph.updateEvent(h.graph.primaryCalendarId, eventId, { isCancelled: true });
        await h.runCalendarSync(mailbox);
        const [event] = await handle.db
          .select({ status: events.status })
          .from(events)
          .where(and(eq(events.mailboxId, mailbox.id), eq(events.providerEventId, eventId)));
        expect(event?.status).toBe('cancelled');
        expect(await detail(realRow!.id)).toMatchObject({
          state: 'cancelled',
          actions: { remove: true, respond: null, respondRefusal: 'not_a_request' },
        });
        // An unverified invite never shows Cancelled or offers Remove, even then.
        expect(await detail(spoofedRow!.id)).toMatchObject({
          state: 'invitation',
          actions: { remove: false },
        });
      });

      it('stores an eventMessage whose event cannot be found as unreadable', async () => {
        const invite = inviteMessage(mailbox.address, { graphEventMessage: 'meetingRequest' });
        h.graph.addEventMessage(invite.message.providerMessageId, null);
        await h.deliver(mailbox, [invite]);
        await h.runInvites(mailbox);
        const row = await inviteOf(mailbox, invite.message.providerMessageId);
        expect(row?.state).toBe('unreadable');
      });
    });

    describe('IMAP', () => {
      it("verifies an iCloud invite by iCloud's receiver results", async () => {
        const icloud = await h.addMailbox('imap', { imapHost: 'imap.mail.me.com' });
        const invite = inviteMessage(icloud.address, { capturedHeaders: icloudBlock('pass') });
        await h.deliver(icloud, [invite]);
        await h.runInvites(icloud);
        const row = await inviteOf(icloud, invite.message.providerMessageId);
        expect(row).toMatchObject({ state: 'parsed', verified: true });
        // iCloud vouched: no raw read for our own check.
        expect(h.mail.rawReads).toBe(0);
        const card = await detail(row!.id);
        expect(card.invite.verified).toBe(true);
      });

      it("refuses an iCloud invite iCloud failed, even with the sender's own passing block below", async () => {
        const icloud = await h.addMailbox('imap', { imapHost: 'imap.mail.me.com' });
        const forged = inviteMessage(icloud.address, {
          capturedHeaders: [
            ...icloudBlock('fail'),
            // iCloud leaves a sender's pre-inserted copies in place, below its own block.
            ...icloudBlock('pass'),
          ],
          // A body signed by someone else: our own check is not asked to overrule iCloud.
          dkim: ATTACKER_DKIM.signer,
        });
        // A sender's block with no iCloud block above it (as on mail submitted through iCloud).
        const submitted = inviteMessage(icloud.address, {
          capturedHeaders: icloudBlock('pass').slice(0, 3),
        });
        await h.deliver(icloud, [forged, submitted]);
        await h.runInvites(icloud);
        expect(await inviteOf(icloud, forged.message.providerMessageId)).toMatchObject({
          verified: false,
          unverifiedReasons: ['unauthenticated_from'],
        });
        expect(await inviteOf(icloud, submitted.message.providerMessageId)).toMatchObject({
          verified: false,
          unverifiedReasons: ['unauthenticated_from'],
        });
      });

      it('verifies other IMAP mail by its own aligned DKIM signature, and keeps it on resync', async () => {
        const imap = await h.addMailbox('imap', { imapHost: 'imap.example.net' });
        const signed = inviteMessage(imap.address, {
          // Results a sender could have written: never read for this server.
          capturedHeaders: [AR('mx.example.net; dmarc=pass header.from=example.com')],
          dkim: OLGA_DKIM.signer,
        });
        const forged = inviteMessage(imap.address, { dkim: ATTACKER_DKIM.signer });
        const tampered = inviteMessage(imap.address, { dkim: OLGA_DKIM.signer });
        tampered.raw = tampered.raw!.replace('SUMMARY:Planning', 'SUMMARY:Pay now');
        const unsigned = inviteMessage(imap.address);
        await h.deliver(imap, [signed, forged, tampered, unsigned]);
        await h.runInvites(imap);
        const row = await inviteOf(imap, signed.message.providerMessageId);
        expect(row).toMatchObject({ state: 'parsed', verified: true });
        for (const other of [forged, tampered, unsigned]) {
          expect(await inviteOf(imap, other.message.providerMessageId)).toMatchObject({
            verified: false,
            unverifiedReasons: ['unauthenticated_from'],
          });
        }
        const stored = async () =>
          (
            await handle.db
              .select({ fromAuthenticated: messages.fromAuthenticated })
              .from(messages)
              .where(
                and(
                  eq(messages.mailboxId, imap.id),
                  eq(messages.providerMessageId, signed.message.providerMessageId),
                ),
              )
          )[0]?.fromAuthenticated;
        // The pass is the message's judgement now, so the card's re-check agrees.
        expect(await stored()).toBe(true);
        expect((await detail(row!.id)).invite.verified).toBe(true);
        // A later sync with the same (untrusted) headers does not undo it.
        await h.deliver(imap, [signed]);
        expect(await stored()).toBe(true);
      });

      it('retries our own check later when a key lookup fails transiently, that message only', async () => {
        const imap = await h.addMailbox('imap');
        const signed = inviteMessage(imap.address, { dkim: OLGA_DKIM.signer });
        // No raw source to check: decided without DNS (unverified).
        const unsigned = inviteMessage(imap.address);
        await h.deliver(imap, [signed, unsigned]);
        const mailbox = (await loadMailbox(handle.db, imap.id))!;
        const [message] = await handle.db
          .select({ id: messages.id, fromAuthenticated: messages.fromAuthenticated })
          .from(messages)
          .where(eq(messages.providerMessageId, signed.message.providerMessageId));
        const row = {
          id: message!.id,
          providerMessageId: signed.message.providerMessageId,
          calendarMethod: 'REQUEST' as const,
          fromAuthenticated: message!.fromAuthenticated,
          fromEmail: 'olga@example.com',
          storedAgeMs: 60_000,
        };
        dnsDown = true;
        try {
          // Recent: retried.
          await expect(
            h.invites.job!.authenticated(handle.db, mailbox, row),
          ).rejects.toBeInstanceOf(DkimTemporaryError);
          // Past the window: fail closed, so a sender's DNS cannot keep it pending.
          const old = { ...row, storedAgeMs: DKIM_RETRY_WINDOW_MS + 1 };
          await expect(h.invites.job!.authenticated(handle.db, mailbox, old)).resolves.not.toBe(
            true,
          );
          // One run: the rest of the batch is stored, the deferred message waits for a later run.
          await h.runInvitesOnce(imap);
          expect(await inviteOf(imap, signed.message.providerMessageId)).toBeUndefined();
          expect(await inviteOf(imap, unsigned.message.providerMessageId)).toMatchObject({
            verified: false,
          });
          expect(await h.queuedInviteJobs(imap)).toBe(1);
        } finally {
          dnsDown = false;
        }
        // Until the retry delay passes, the deferred message stays out of the batch.
        await h.runInvitesOnce(imap);
        expect(await inviteOf(imap, signed.message.providerMessageId)).toBeUndefined();
        h.advanceClock(DKIM_RETRY_DELAY_MS);
        await h.runInvites(imap);
        expect(await inviteOf(imap, signed.message.providerMessageId)).toMatchObject({
          verified: true,
        });
      });

      it('adds a verified invite to a linked Outlook calendar as a plain event, idempotently', async () => {
        const outlook = await h.addMailbox('microsoft');
        await h.runCalendarSync(outlook);
        const imap = await h.addMailbox('imap');
        const invite = inviteMessage(imap.address, {
          ics: icsText({ uid: 'imap-1@example.com', attendees: [imap.address] }),
        });
        await h.deliver(imap, [invite]);
        await h.runInvites(imap);
        const row = await inviteOf(imap, invite.message.providerMessageId);
        // IMAP authentication results are not trusted by default: unverified.
        expect(row).toMatchObject({ state: 'parsed', verified: false });
        const card = await detail(row!.id);
        expect(card.actions).toMatchObject({
          respond: null,
          respondRefusal: 'unverified',
          addToCalendar: false,
        });
        // Trusted (an IMAP host whose results the user configured): verified.
        await handle.db
          .update(messages)
          .set({ fromAuthenticated: true })
          .where(eq(messages.mailboxId, imap.id));
        const trusted = await detail(row!.id);
        expect(trusted.invite.verified).toBe(true);
        expect(trusted.actions).toMatchObject({ respond: 'imip', addToCalendar: true });
        const primary = { id: await primaryCalendar(outlook) };
        // The stored row still says unverified; the job's next run re-checks, as the card did.
        await handle.db
          .update(invites)
          .set({ verified: true, unverifiedReasons: [] })
          .where(eq(invites.id, row!.id));
        const first = await h.command<AddInviteToCalendarResult>(CALENDAR_COMMANDS.addInvite, {
          inviteId: row!.id,
          calendarId: primary.id,
        });
        expect(first.status).toBe('applied');
        expect(first.result?.created).toBe(true);
        const second = await h.command<AddInviteToCalendarResult>(CALENDAR_COMMANDS.addInvite, {
          inviteId: row!.id,
          calendarId: primary.id,
        });
        expect(second.result).toMatchObject({
          created: false,
          providerEventId: first.result!.providerEventId,
        });
        const created = h.graph.event(first.result!.providerEventId);
        expect(created?.subject).toBe('Planning');
        expect(created?.attendees ?? []).toEqual([]);
      });
    });

    it('reports mailboxes with unread invitations and no job (scheduler self-heal)', async () => {
      const mailbox = await h.addMailbox('gmail');
      await h.deliver(mailbox, [inviteMessage(mailbox.address)]);
      await handle.db.execute(
        sql`delete from public.jobs where kind = 'calendar.invites'
          and payload->>'mailboxId' = ${mailbox.id}`,
      );
      const orphaned = await h.invites.job!.orphaned(handle.db, new Date(FIXED_NOW));
      expect(orphaned.map((o) => o.key.value)).toContain(mailbox.id);
      await h.runInvites(mailbox);
      const after = await h.invites.job!.orphaned(handle.db, new Date(FIXED_NOW));
      expect(after.map((o) => o.key.value)).not.toContain(mailbox.id);
    });
  });
}
