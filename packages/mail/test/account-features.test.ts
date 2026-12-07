// SPDX-License-Identifier: AGPL-3.0-only

// Account features the provider holds (automatic replies, contacts) through the real server,
// sync engine and adapters on the Gmail and Graph fakes: owner only, refusals for a grant
// without the scope, each write reaches the provider, and a saved contact's name in suggestions.
import { CommandResponse, type MailboxCapabilities } from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { REQUESTED_SCOPES } from '@cophrase/mail-providers';
import { FAKE_ACCESS_TOKEN, GmailFake } from '@cophrase/mail-providers/gmail/fake';
import { GraphFake } from '@cophrase/mail-providers/graph/fake';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mailboxes } from '../src/schema.ts';
import { DRIVERS, addMailbox, createMailDatabase, otherIdentity } from './helpers.ts';
import { CAPABILITIES, syncHarness, type SyncHarness } from './sync-helpers.ts';

const FEATURES: Partial<MailboxCapabilities> = { autoReplies: true, contactsWrite: true };

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`account features (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let harness: SyncHarness;
    let gmail: GmailFake;
    let graph: GraphFake;
    let gmailBox: Id<'mbx'>;
    let graphBox: Id<'mbx'>;

    beforeEach(async () => {
      handle = await createMailDatabase(driver);
      gmail = new GmailFake({ address: 'user@gmail.test' });
      graph = new GraphFake({ address: 'user@outlook.test' });
      const fetch: typeof globalThis.fetch = (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        return url.startsWith(graph.baseUrl) ? graph.fetch(input, init) : gmail.fetch(input, init);
      };
      harness = await syncHarness(handle, {
        adapters: {
          fetch,
          gmail: { sleep: () => Promise.resolve() },
          graph: { baseUrl: graph.baseUrl, sleep: () => Promise.resolve() },
        },
      });
      gmailBox = await harness.addMailbox('gmail', { address: gmail.address });
      graphBox = await harness.addMailbox('microsoft', { address: graph.address });
      for (const [id, provider] of [
        [gmailBox, 'gmail'],
        [graphBox, 'microsoft'],
      ] as const) {
        await handle.db
          .update(mailboxes)
          .set({ capabilities: { ...CAPABILITIES[provider], ...FEATURES } })
          .where(eq(mailboxes.id, id));
      }
      harness.credentials.current.set(gmailBox, {
        kind: 'oauth',
        accessToken: FAKE_ACCESS_TOKEN,
        expiresAt: null,
        scope: REQUESTED_SCOPES.gmail.join(' '),
      });
      harness.credentials.current.set(graphBox, {
        kind: 'oauth',
        accessToken: graph.accessToken,
        expiresAt: null,
        scope: REQUESTED_SCOPES.microsoft.join(' '),
      });
    });
    afterEach(async () => {
      await harness.close();
      await harness.sync.close();
      await handle.close();
    });

    async function command(type: string, payload: unknown, id: string = newId('cmd')) {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: { id, type, payload },
      });
      return CommandResponse.parse(response.json()) as {
        status: string;
        result?: Record<string, unknown>;
        error?: { code: string; details?: Record<string, unknown> };
      };
    }

    async function get(url: string) {
      const response = await harness.app.inject({ method: 'GET', url });
      return { status: response.statusCode, body: response.json<Record<string, unknown>>() };
    }

    const schedule = {
      enabled: true,
      subject: null,
      message: 'Away until Monday.',
      startAt: '2026-12-20T09:00:00.000Z',
      endAt: '2026-12-28T09:00:00.000Z',
      contactsOnly: true,
    };

    it('reads and writes automatic replies at Gmail', async () => {
      const before = await get(`/v1/mail/mailboxes/${gmailBox}/auto-reply`);
      expect(before.status).toBe(200);
      expect(before.body).toMatchObject({
        autoReply: { enabled: false },
        supports: { subject: true, contactsOnly: true, openSchedule: true },
      });
      const saved = await command('mail.auto_reply.set', {
        mailboxId: gmailBox,
        autoReply: { ...schedule, subject: 'Out of office' },
      });
      expect(saved.status).toBe('applied');
      expect(saved.result).toMatchObject({
        autoReply: { enabled: true, subject: 'Out of office', contactsOnly: true },
      });
      expect(gmail.vacation()).toMatchObject({
        enableAutoReply: true,
        responseSubject: 'Out of office',
        restrictToContacts: true,
        startTime: String(Date.parse(schedule.startAt)),
      });
      const after = await get(`/v1/mail/mailboxes/${gmailBox}/auto-reply`);
      expect(after.body).toMatchObject({ autoReply: { enabled: true, message: schedule.message } });
    });

    it('reads and writes automatic replies at Graph', async () => {
      const saved = await command('mail.auto_reply.set', {
        mailboxId: graphBox,
        autoReply: schedule,
      });
      expect(saved.status).toBe('applied');
      expect(graph.autoReplies).toMatchObject({
        status: 'scheduled',
        externalAudience: 'contactsOnly',
      });
      const after = await get(`/v1/mail/mailboxes/${graphBox}/auto-reply`);
      expect(after.body).toMatchObject({
        autoReply: { enabled: true, startAt: schedule.startAt, endAt: schedule.endAt },
        supports: { subject: false, openSchedule: false },
      });
    });

    it('refuses a grant without the scope as not granted, never as an error', async () => {
      await handle.db
        .update(mailboxes)
        .set({ capabilities: CAPABILITIES.gmail })
        .where(eq(mailboxes.id, gmailBox));
      const read = await get(`/v1/mail/mailboxes/${gmailBox}/auto-reply`);
      expect(read.body).toMatchObject({
        code: 'capability_unavailable',
        details: { reason: 'not_granted' },
      });
      // Stored capabilities say yes but the provider refuses (a grant narrowed since).
      graph.mailboxSettingsRefused = true;
      const write = await command('mail.auto_reply.set', {
        mailboxId: graphBox,
        autoReply: schedule,
      });
      expect(write.error).toMatchObject({
        code: 'capability_unavailable',
        details: { reason: 'not_granted' },
      });
      // The mailbox keeps syncing: a refused feature is not a revoked grant.
      const [row] = await handle.db.select().from(mailboxes).where(eq(mailboxes.id, graphBox));
      expect(row!.status).not.toBe('reconnect_required');
    });

    it('answers only the owner', async () => {
      const stranger = await otherIdentity(handle);
      const theirs = await addMailbox(handle, stranger, {
        provider: 'gmail',
        address: 'them@gmail.test',
      });
      await handle.db
        .update(mailboxes)
        .set({ capabilities: { ...CAPABILITIES.gmail, ...FEATURES } })
        .where(eq(mailboxes.id, theirs.id));
      const read = await get(`/v1/mail/mailboxes/${theirs.id}/auto-reply`);
      expect(read.status).toBe(404);
      const write = await command('mail.auto_reply.set', {
        mailboxId: theirs.id,
        autoReply: schedule,
      });
      expect(write.error).toMatchObject({ code: 'not_found' });
    });

    it('creates and then updates a Google contact, and suggests its saved name', async () => {
      const address = 'ada@example.test';
      const none = await get(`/v1/mail/mailboxes/${gmailBox}/contacts/lookup?address=${address}`);
      expect(none.body).toEqual({ contact: null });
      const contact = {
        name: 'Ada Lovelace',
        emails: [address],
        phones: [{ number: '+1 555 0100', type: 'mobile' }],
        company: 'Analytical',
        note: null,
      };
      const created = await command('mail.contact.save', {
        mailboxId: gmailBox,
        contactId: null,
        contact,
      });
      expect(created.status).toBe('applied');
      const id = (created.result!.contact as { id: string }).id;
      expect(gmail.people.person(id)).toMatchObject({ name: 'Ada Lovelace', emails: [address] });

      const found = await get(`/v1/mail/mailboxes/${gmailBox}/contacts/lookup?address=${address}`);
      expect(found.body).toMatchObject({ contact: { id, name: 'Ada Lovelace' } });

      const updated = await command('mail.contact.save', {
        mailboxId: gmailBox,
        contactId: id,
        contact: { ...contact, name: 'Ada King' },
      });
      expect(updated.status).toBe('applied');
      expect(gmail.people.person(id)?.name).toBe('Ada King');

      const suggest = await get('/v1/mail/contacts/suggest?q=king&limit=5');
      expect(suggest.body).toMatchObject({ suggestions: [{ address, name: 'Ada King' }] });
    });

    it('creates and updates a Graph contact; a replay does not create twice', async () => {
      const contact = {
        name: 'Grace Hopper',
        emails: ['grace@example.test'],
        phones: [],
        company: null,
        note: 'Met at the conference',
      };
      const commandId = newId('cmd');
      const first = await command(
        'mail.contact.save',
        { mailboxId: graphBox, contactId: null, contact },
        commandId,
      );
      const again = await command(
        'mail.contact.save',
        { mailboxId: graphBox, contactId: null, contact },
        commandId,
      );
      const id = (first.result!.contact as { id: string }).id;
      expect((again.result!.contact as { id: string }).id).toBe(id);
      expect(graph.contacts.contact(id)).toMatchObject({ givenName: 'Grace', surname: 'Hopper' });
      const updated = await command('mail.contact.save', {
        mailboxId: graphBox,
        contactId: id,
        contact: { ...contact, company: 'Navy' },
      });
      expect(updated.status).toBe('applied');
      expect(graph.contacts.contact(id)).toMatchObject({ companyName: 'Navy' });
    });

    it('refuses contact writes the provider refuses', async () => {
      gmail.people.refuseContactWrites();
      const refused = await command('mail.contact.save', {
        mailboxId: gmailBox,
        contactId: null,
        contact: { name: null, emails: ['x@example.test'], phones: [], company: null, note: null },
      });
      expect(refused.error).toMatchObject({
        code: 'capability_unavailable',
        details: { reason: 'not_granted' },
      });
    });
  });
}
