// SPDX-License-Identifier: AGPL-3.0-only

// Exactly-once interleavings of the calendar write-back job: a crash after the provider accepted
// a call and before the commit, a lease lost mid-call, a lost response, a sync page applied
// between the write and its settle (and a stale page applied after it), calendar turned off
// mid-op and a purge mid-op. Each checks the provider saw no duplicate create, RSVP, update
// email or delete, and that the outbox invariant holds.
import type { DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { ProviderError } from '@cophrase/mail-providers';
import { CalendarScopeError } from '@cophrase/mail-providers/google-calendar';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { accountStates, calendars, eventOps, events } from '../src/schema.ts';
import {
  DRIVERS,
  FIXED_NOW,
  createCalendarDatabase,
  createHarness,
  deferred,
  type Harness,
  type MailboxFixture,
} from './helpers.ts';
import {
  C,
  DAY,
  HOUR,
  apply,
  callsOver,
  crash,
  notices,
  eventsOf,
  expectInvariant,
  flush,
  iso,
  liveJob,
  loseLease,
  makeDue,
  opsOf,
  rowOf,
  runWriteback,
} from './writeback-helpers.ts';

for (const driver of DRIVERS) {
  for (const provider of ['gmail', 'microsoft'] as const) {
    describe.skipIf(!driver.enabled)(
      `write-back interleavings, ${provider} (${driver.name})`,
      () => {
        let handle: DatabaseHandle;
        let h: Harness;
        let mailbox: MailboxFixture;
        let calendarId: string;

        beforeAll(async () => {
          handle = await createCalendarDatabase(driver);
        });
        afterAll(async () => {
          await handle?.close();
        });
        beforeEach(async () => {
          h = await createHarness(handle, { calendar: { writeback: { random: () => 0.5 } } });
          mailbox = await h.addMailbox(provider);
          await h.syncUntilIdle(mailbox);
          const [calendar] = await handle.db
            .select({ id: calendars.id })
            .from(calendars)
            .where(eq(calendars.mailboxId, mailbox.id));
          calendarId = calendar!.id;
        });
        afterEach(async () => {
          await expectInvariant(h, mailbox);
          await h.close();
        });

        const graph = provider === 'microsoft';
        /** Events at the provider with this summary. */
        const providerEvents = (summary: string) =>
          graph
            ? h.graph.requests.filter(
                (r) =>
                  r.method === 'POST' &&
                  /\/events$/.test(r.path) &&
                  (r.body as { subject?: string }).subject === summary,
              ).length
            : h.google.events(h.google.address).filter((e) => e.summary === summary).length;
        const inserts = () =>
          graph
            ? h.graph.requests.filter((r) => r.method === 'POST' && /\/events$/.test(r.path)).length
            : h.google.requests.filter((r) => r.method === 'POST').length;
        const patches = () =>
          (graph ? h.graph.requests : h.google.requests).filter((r) => r.method === 'PATCH').length;
        const create = (summary: string, extra: Record<string, unknown> = {}) =>
          apply(h, C.createEvent, {
            id: newId('cev'),
            calendarId,
            fields: {
              summary,
              start: { instant: iso(FIXED_NOW + DAY), timeZone: 'UTC' },
              end: { instant: iso(FIXED_NOW + DAY + HOUR), timeZone: 'UTC' },
              ...extra,
            },
          });

        it('a crash after the provider accepted a create makes it once', async () => {
          const result = await create('Once');
          let first = true;
          h.hooks.around = async (method, _args, call) => {
            const out = await call();
            if (method === 'insert' && first) {
              first = false;
              throw crash();
            }
            return out;
          };
          await makeDue(h, mailbox);
          await expect(runWriteback(h, mailbox, { token: 'dead' })).rejects.toThrow(
            'process killed',
          );
          const [op] = await opsOf(h, mailbox);
          expect(op).toMatchObject({ state: 'in_flight', leaseToken: 'dead' });
          // The next run takes over the op the dead run left in flight and recovers it.
          await callsOver(h, mailbox);
          await runWriteback(h, mailbox, { token: 'next' });
          expect(await opsOf(h, mailbox)).toEqual([]);
          const row = await rowOf(h, result.eventId);
          expect(row?.providerEventId).not.toBeNull();
          expect(row?.pendingFields).toEqual([]);
          if (graph) {
            // The second attempt found the first by its client id: one POST in all.
            expect(inserts()).toBe(1);
          } else {
            expect(providerEvents('Once')).toBe(1);
          }
          h.clock.now += 1000;
          await h.syncUntilIdle(mailbox);
          expect((await eventsOf(h, mailbox)).filter((e) => e.summary === 'Once')).toHaveLength(1);
        });

        it('a lost response is retried without a second create', async () => {
          await create('Lost');
          if (graph) h.graph.loseNextResponse();
          else h.google.loseNextResponse();
          await flush(h, mailbox);
          expect(await opsOf(h, mailbox)).toEqual([]);
          if (graph) expect(inserts()).toBe(1);
          else expect(providerEvents('Lost')).toBe(1);
        });

        it('a lease lost mid-call writes nothing; the next run recovers once', async () => {
          const result = await create('Leased');
          const a = await liveJob(h, mailbox);
          const pause = deferred();
          const reached = deferred();
          h.hooks.around = async (method, _args, call) => {
            const out = await call();
            if (method === 'insert' && h.hooks.around) {
              h.hooks.around = undefined;
              reached.resolve();
              await pause.promise;
            }
            return out;
          };
          await makeDue(h, mailbox);
          const runA = runWriteback(h, mailbox, { token: a.token, jobId: a.jobId });
          await reached.promise;
          // A's lease expires and another claim owns the job; run B takes the op over.
          await loseLease(h, a.jobId);
          const b = await liveJob(h, mailbox);
          // A's call may still be in progress: B waits lease + grace before taking the op.
          await runWriteback(h, mailbox, { token: b.token, jobId: b.jobId });
          expect((await opsOf(h, mailbox))[0]?.leaseToken).toBe(a.token);
          await callsOver(h, mailbox);
          await runWriteback(h, mailbox, { token: b.token, jobId: b.jobId });
          expect(await opsOf(h, mailbox)).toEqual([]);
          const settled = await rowOf(h, result.eventId);
          pause.resolve();
          // A wakes up after the provider answered: its completion finds its lease gone.
          await expect(runA).rejects.toThrow('lease lost');
          expect(await rowOf(h, result.eventId)).toEqual(settled);
          if (graph) expect(inserts()).toBe(1);
          else expect(providerEvents('Leased')).toBe(1);
        });

        it('a crash after an update reached the provider sends no second update (read before replay)', async () => {
          const result = await create('Meeting', { attendees: [{ email: 'guest@example.com' }] });
          await flush(h, mailbox);
          await apply(h, C.updateEvent, {
            eventId: result.eventId,
            scope: 'all',
            patch: { location: 'Room 7' },
            sendUpdates: 'all',
          });
          h.hooks.around = async (method, _args, call) => {
            const out = await call();
            if (method === 'patch') {
              h.hooks.around = undefined;
              throw crash();
            }
            return out;
          };
          await makeDue(h, mailbox);
          await expect(runWriteback(h, mailbox, { token: 'dead' })).rejects.toThrow(
            'process killed',
          );
          const before = patches();
          await callsOver(h, mailbox);
          await runWriteback(h, mailbox, { token: 'next' });
          expect(patches()).toBe(before);
          expect((await rowOf(h, result.eventId))?.location).toBe('Room 7');
          expect(await opsOf(h, mailbox)).toEqual([]);
        });

        it('a crash after a response reached the provider answers once', async () => {
          const providerId = graph
            ? h.graph.addEvent(
                h.graph.primaryCalendarId,
                {
                  subject: 'Invite',
                  start: { dateTime: iso(FIXED_NOW + DAY).slice(0, 19), timeZone: 'UTC' },
                  end: { dateTime: iso(FIXED_NOW + DAY + HOUR).slice(0, 19), timeZone: 'UTC' },
                  attendees: [{ emailAddress: { address: h.graph.address }, type: 'required' }],
                },
                { organizer: 'boss@example.com' },
              )
            : h.google.addEvent(h.google.address, {
                summary: 'Invite',
                start: { dateTime: iso(FIXED_NOW + DAY), timeZone: 'UTC' },
                end: { dateTime: iso(FIXED_NOW + DAY + HOUR), timeZone: 'UTC' },
                organizer: { email: 'boss@example.com' },
                attendees: [
                  { email: 'boss@example.com', organizer: true, responseStatus: 'accepted' },
                  { email: h.google.address, responseStatus: 'needsAction' },
                ],
              });
          h.clock.now += 1000;
          await h.syncUntilIdle(mailbox);
          const row = (await eventsOf(h, mailbox)).find((e) => e.providerEventId === providerId)!;
          await apply(h, C.respond, {
            eventId: row.id,
            scope: 'all',
            response: 'accepted',
            sendResponse: true,
            // Graph keeps no comment to compare: the replay must still not answer again.
            comment: 'See you there',
          });
          h.hooks.around = async (method, _args, call) => {
            const out = await call();
            if (method === 'respond') {
              h.hooks.around = undefined;
              throw crash();
            }
            return out;
          };
          await makeDue(h, mailbox);
          await expect(runWriteback(h, mailbox, { token: 'dead' })).rejects.toThrow(
            'process killed',
          );
          const answers = () =>
            graph ? h.graph.responses.length : h.google.sentUpdates.filter((u) => u.rsvp).length;
          // The dead run's call may still be in progress: within lease + grace nobody takes over.
          await runWriteback(h, mailbox, { token: 'early' });
          expect((await opsOf(h, mailbox))[0]).toMatchObject({
            state: 'in_flight',
            leaseToken: 'dead',
          });
          expect(answers()).toBe(1);
          await callsOver(h, mailbox);
          await runWriteback(h, mailbox, { token: 'next' });
          expect(await opsOf(h, mailbox)).toEqual([]);
          expect(answers()).toBe(1);
          expect((await rowOf(h, row.id))?.selfResponse).toBe('accepted');
        });

        it('a crash after a delete reached the provider completes it once', async () => {
          const result = await create('Doomed');
          await flush(h, mailbox);
          await apply(h, C.deleteEvent, { eventId: result.eventId, scope: 'all' });
          h.hooks.around = async (method, _args, call) => {
            const out = await call();
            if (method === 'delete') {
              h.hooks.around = undefined;
              throw crash();
            }
            return out;
          };
          await makeDue(h, mailbox);
          await expect(runWriteback(h, mailbox, { token: 'dead' })).rejects.toThrow(
            'process killed',
          );
          await callsOver(h, mailbox);
          await runWriteback(h, mailbox, { token: 'next' });
          expect(await opsOf(h, mailbox)).toEqual([]);
          expect(await rowOf(h, result.eventId)).toBeUndefined();
        });

        it('a sync page applied between the write and its settle keeps the edit; a stale page after it too', async () => {
          const result = await create('Original');
          await flush(h, mailbox);
          await h.syncUntilIdle(mailbox);
          // A sync page applied while the update is in flight: the pending field is ignored.
          await apply(h, C.updateEvent, {
            eventId: result.eventId,
            scope: 'all',
            patch: { summary: 'Edited' },
          });
          h.hooks.around = async (method, _args, call) => {
            const out = await call();
            if (method === 'patch') {
              h.hooks.around = undefined;
              h.clock.now += 1000;
              await h.runSync(mailbox);
              expect((await rowOf(h, result.eventId))?.summary).toBe('Edited');
            }
            return out;
          };
          h.clock.now += 1000;
          await flush(h, mailbox);
          expect((await rowOf(h, result.eventId))?.summary).toBe('Edited');

          // A page fetched before the next write, applied after its settle, is older: only seen.
          await apply(h, C.updateEvent, {
            eventId: result.eventId,
            scope: 'all',
            patch: { summary: 'Newest' },
          });
          const fetched = deferred();
          const release = deferred();
          h.hooks.afterSync = async (_calendar, _cursor, page) => {
            if (page.upserts.some((e) => e.summary === 'Edited')) {
              h.hooks.afterSync = undefined;
              fetched.resolve();
              await release.promise;
            }
          };
          // The provider changes something else so the incremental page carries the event.
          h.clock.now += 1000;
          if (graph)
            h.graph.updateEvent(
              h.graph.primaryCalendarId,
              (await rowOf(h, result.eventId))!.providerEventId!,
              { location: { displayName: 'Elsewhere' } },
            );
          else
            h.google.updateEvent(
              h.google.address,
              (await rowOf(h, result.eventId))!.providerEventId!,
              { location: 'Elsewhere' },
            );
          const stale = h.runSync(mailbox);
          await fetched.promise;
          h.clock.now += 1000;
          await flush(h, mailbox);
          release.resolve();
          await stale;
          expect((await rowOf(h, result.eventId))?.summary).toBe('Newest');
        });

        it('calendar turned off mid-op: the call completes once, queued ops are cancelled, rows purged', async () => {
          const first = await create('In flight');
          await create('Queued');
          await makeDue(h, mailbox);
          // Only the first op is due; the second waits.
          await handle.db.execute(
            sql`update calendar.event_ops set due_at = now() + interval '1 hour' where event_id <> ${first.eventId}`,
          );
          h.hooks.around = async (method, _args, call) => {
            if (method === 'insert') {
              h.hooks.around = undefined;
              await h.setServices(mailbox, ['mail']);
              await h.runSync(mailbox);
            }
            return call();
          };
          const run = await runWriteback(h, mailbox);
          expect(run.nextAt).toBeNull();
          expect(await opsOf(h, mailbox)).toEqual([]);
          expect(inserts()).toBe(1);
          await h.syncUntilIdle(mailbox);
          expect(await eventsOf(h, mailbox)).toEqual([]);
          const [state] = await handle.db
            .select()
            .from(accountStates)
            .where(eq(accountStates.mailboxId, mailbox.id));
          expect(state?.purgeRequestedAt ?? null).toBeNull();
        });

        it('a refusal that arrives after calendar was turned off writes no change and no notice', async () => {
          const result = await create('Refused late');
          await makeDue(h, mailbox);
          const before = (await rowOf(h, result.eventId))!.revision;
          h.hooks.around = async (method, _args, call) => {
            if (method === 'insert') {
              h.hooks.around = undefined;
              await h.setServices(mailbox, ['mail']);
              await h.runSync(mailbox);
              throw new ProviderError('invalid_request', 'refused');
            }
            return call();
          };
          await runWriteback(h, mailbox);
          expect(await opsOf(h, mailbox)).toEqual([]);
          expect(await notices(h)).toEqual([]);
          // The in-flight op held the row from the purge; its completion left it untouched.
          expect((await rowOf(h, result.eventId))?.revision).toBe(before);
          await h.syncUntilIdle(mailbox);
          expect(await eventsOf(h, mailbox)).toEqual([]);
        });

        it('calendar off before the call: the queued op is cancelled and never sent', async () => {
          await create('Never sent');
          await makeDue(h, mailbox);
          await h.setServices(mailbox, ['mail']);
          await h.runSync(mailbox);
          expect(await opsOf(h, mailbox)).toEqual([]);
          await runWriteback(h, mailbox);
          expect(inserts()).toBe(0);
        });

        it('a purge requested after the claim drops the claimed op before any call', async () => {
          await create('Claimed');
          await makeDue(h, mailbox);
          // The purge is requested while the run builds its adapter (after the claim).
          const original = h.credentials.getCredentials.bind(h.credentials);
          h.credentials.getCredentials = async (id) => {
            h.credentials.getCredentials = original;
            await handle.db
              .update(accountStates)
              .set({ purgeRequestedAt: sql`now()` })
              .where(eq(accountStates.mailboxId, mailbox.id));
            return original(id);
          };
          await runWriteback(h, mailbox);
          expect(inserts()).toBe(0);
          expect(await opsOf(h, mailbox)).toEqual([]);
          await handle.db
            .update(accountStates)
            .set({ purgeRequestedAt: null })
            .where(eq(accountStates.mailboxId, mailbox.id));
        });

        it('auth_revoked pauses the queue; a re-link resumes it', async () => {
          await create('Paused');
          h.hooks.around = async (method, _args, call) => {
            if (method === 'insert') {
              h.hooks.around = undefined;
              throw new ProviderError('auth_revoked', 'revoked');
            }
            return call();
          };
          await makeDue(h, mailbox);
          const run = await runWriteback(h, mailbox);
          expect(run.paused).toBe(true);
          const [op] = await opsOf(h, mailbox);
          expect(op?.state).toBe('queued');
          const [state] = await handle.db
            .select()
            .from(accountStates)
            .where(eq(accountStates.mailboxId, mailbox.id));
          expect(state?.writebackPaused).toBe('auth_revoked');
          // The scheduler's next tick does not resume it while nothing proved the grant works.
          expect(await h.calendar.writeback!.orphaned(handle.db)).not.toContainEqual(
            expect.objectContaining({ key: { field: 'mailboxId', value: mailbox.id } }),
          );
          h.credentials.invalid.delete(mailbox.id);
          expect((await runWriteback(h, mailbox)).paused).toBe(true);
          expect(inserts()).toBe(0);
          // Re-linked: a calendar sync succeeds and resumes the queue.
          await h.runSync(mailbox);
          await flush(h, mailbox);
          expect(await opsOf(h, mailbox)).toEqual([]);
          expect(inserts()).toBe(1);
          const [after] = await handle.db
            .select()
            .from(accountStates)
            .where(eq(accountStates.mailboxId, mailbox.id));
          expect(after?.writebackPaused).toBeNull();
        });

        it.skipIf(provider !== 'gmail')(
          'a calendar scope refusal turns calendar off, not mail',
          async () => {
            await create('Scope');
            h.hooks.around = async (method, _args, call) => {
              if (method === 'insert') {
                h.hooks.around = undefined;
                throw new CalendarScopeError('insufficientPermissions');
              }
              return call();
            };
            await makeDue(h, mailbox);
            await runWriteback(h, mailbox);
            const mailboxRow = await handle.db.execute(
              sql`select services, status from mail.mailboxes where id = ${mailbox.id}`,
            );
            const [mb] = (mailboxRow as { rows: Array<{ services: string[]; status: string }> })
              .rows;
            expect(mb?.services).toEqual(['mail']);
            expect(mb?.status).toBe('ready');
            await h.syncUntilIdle(mailbox);
            expect(await opsOf(h, mailbox)).toEqual([]);
          },
        );

        it('a purge waits for an op in flight by the database clock, not the app clock', async () => {
          const result = await create('Held by a call');
          await makeDue(h, mailbox);
          const a = await liveJob(h, mailbox);
          await handle.db
            .update(eventOps)
            .set({ state: 'in_flight', leaseToken: a.token, updatedAt: sql`now()` })
            .where(eq(eventOps.mailboxId, mailbox.id));
          await h.setServices(mailbox, ['mail']);
          // The app clock runs an hour ahead of the database's: the op still holds its row.
          h.clock.now = Date.now() + HOUR;
          await h.runSync(mailbox);
          expect(await rowOf(h, result.eventId)).toBeDefined();
          // Ten minutes later by the database clock (its run is gone), the purge goes on.
          await loseLease(h, a.jobId);
          await handle.db
            .update(eventOps)
            .set({ updatedAt: sql`now() - interval '11 minutes'` })
            .where(eq(eventOps.mailboxId, mailbox.id));
          await h.syncUntilIdle(mailbox);
          expect(await eventsOf(h, mailbox)).toEqual([]);
          expect(await opsOf(h, mailbox)).toEqual([]);
        });

        it('an op a live run holds is never taken over', async () => {
          await create('Held');
          await makeDue(h, mailbox);
          const a = await liveJob(h, mailbox);
          const [op] = await opsOf(h, mailbox);
          await handle.db
            .update(eventOps)
            .set({ state: 'in_flight', leaseToken: a.token })
            .where(eq(eventOps.id, op!.id));
          const run = await runWriteback(h, mailbox);
          expect(inserts()).toBe(0);
          expect(run.completed).toBe(0);
          const [still] = await opsOf(h, mailbox);
          expect(still).toMatchObject({ state: 'in_flight', leaseToken: a.token });
          // Once that job's lease expires, the op is recovered.
          await loseLease(h, a.jobId);
          await runWriteback(h, mailbox);
          expect(await opsOf(h, mailbox)).toEqual([]);
          expect(inserts()).toBe(1);
        });

        it.skipIf(provider !== 'microsoft')(
          'a create sync already stored (an echo it could not link) is adopted, with its queued ops',
          async () => {
            const result = await create('Echo');
            h.hooks.around = async (method, _args, call) => {
              const out = (await call()) as { event: { providerId: string } };
              if (method === 'insert') {
                h.hooks.around = undefined;
                // Sync stored the echo as a row of its own meanwhile, and the user edited the
                // local row again before the create settled.
                const [local] = await handle.db
                  .select()
                  .from(events)
                  .where(eq(events.id, result.eventId));
                await handle.db.insert(events).values({
                  ...local!,
                  id: newId('cev'),
                  providerEventId: out.event.providerId,
                  clientId: null,
                  transactionId: null,
                  pendingFields: [],
                });
                await apply(h, C.updateEvent, {
                  eventId: result.eventId,
                  scope: 'all',
                  patch: { location: 'Room 9' },
                });
              }
              return out;
            };
            await makeDue(h, mailbox);
            await runWriteback(h, mailbox);
            const echoes = (await eventsOf(h, mailbox)).filter((e) => e.summary === 'Echo');
            expect(echoes).toHaveLength(1);
            expect(echoes[0]!.id).not.toBe(result.eventId);
            expect(echoes[0]!.location).toBe('Room 9');
            expect(echoes[0]!.pendingFields).toEqual(['location']);
            const [op] = await opsOf(h, mailbox);
            expect(op?.eventId).toBe(echoes[0]!.id);
            await flush(h, mailbox);
            expect(h.graph.event(echoes[0]!.providerEventId!)?.location?.displayName).toBe(
              'Room 9',
            );
            expect(inserts()).toBe(1);
          },
        );
      },
    );
  }
}
