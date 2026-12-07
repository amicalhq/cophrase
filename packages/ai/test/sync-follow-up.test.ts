// SPDX-License-Identifier: AGPL-3.0-only

// Mail sent outside the app, seen by incremental sync in Sent, through the real sync engine on the
// Gmail and Graph fakes with the ai module's domain-event sink, on PGlite and Postgres: exactly
// one `mail.sent` event per message (also after later syncs), the follow-up nudge labelling it
// Expects reply through the fake provider and setting an AI reminder with `ifNoReply`, and a reply
// from someone else clearing that reminder. IMAP needs a real server (Greenmail) and is covered by
// the mail package's IMAP suites, not here.
import { LabelPresetList, MAIL_COMMANDS } from '@cophrase/contracts';
import { domainEvents, type DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import {
  createMailbox,
  createMailModule,
  createMailSync,
  type CredentialProvider,
  type MailboxCredentials,
  type MailSync,
} from '@cophrase/mail';
import { messages, threadStates } from '@cophrase/mail/schema';
import { REQUESTED_SCOPES } from '@cophrase/mail-providers';
import { FAKE_ACCESS_TOKEN, GmailFake } from '@cophrase/mail-providers/gmail/fake';
import { FAKE_GRAPH_TOKEN, GraphFake } from '@cophrase/mail-providers/graph/fake';
import { and, asc, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { presetPayload } from '../src/automations/index.ts';
import { aiDomainEventSink } from '../src/domain-events.ts';
import {
  createAiDatabase,
  createHarness,
  DRIVERS,
  fakeAiSettings,
  type Harness,
} from './helpers.ts';
import { answerByName, type Mailbox } from './labeling-helpers.ts';
import { commandsOf, createAutomation, drain } from './pipeline-helpers.ts';

const DAY = 86_400_000;
const BOB = { name: 'Bob', email: 'bob@example.test' };

class MemoryCredentials implements CredentialProvider {
  readonly current = new Map<Id<'mbx'>, MailboxCredentials>();
  getCredentials(mailboxId: Id<'mbx'>): Promise<MailboxCredentials> {
    const value = this.current.get(mailboxId);
    return value ? Promise.resolve(value) : Promise.reject(new Error('no credential'));
  }
  refresh(mailboxId: Id<'mbx'>): Promise<MailboxCredentials> {
    return this.getCredentials(mailboxId);
  }
  markInvalid(): Promise<void> {
    return Promise.resolve();
  }
  remove(mailboxId: Id<'mbx'>): Promise<void> {
    this.current.delete(mailboxId);
    return Promise.resolve();
  }
}

for (const driver of DRIVERS) {
  for (const provider of ['gmail', 'microsoft'] as const) {
    describe.skipIf(!driver.enabled)(`mail sent elsewhere on ${provider} (${driver.name})`, () => {
      let handle: DatabaseHandle;
      let h: Harness;
      let sync: MailSync;
      let gmail: GmailFake;
      let graph: GraphFake;
      let mailbox: Mailbox;
      let replies = 0;

      beforeEach(async () => {
        handle = await createAiDatabase(driver);
        const address = `${newId('usr').slice(4, 14)}@cophrase.test`;
        gmail = new GmailFake({ address, quota: undefined });
        graph = new GraphFake({ address, now: () => Date.now() });
        const credentials = new MemoryCredentials();
        sync = createMailSync({
          credentials,
          adapters: {
            fetch: (input, init) => {
              const url =
                typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
              return url.startsWith(graph.baseUrl)
                ? graph.fetch(input, init)
                : gmail.fetch(input, init);
            },
            gmail: { sleep: () => Promise.resolve() },
            graph: { baseUrl: graph.baseUrl, sleep: () => Promise.resolve() },
          },
          pollIntervalMs: 60_000,
        });
        h = await createHarness(handle, {
          mail: createMailModule({ sync, domainEvents: aiDomainEventSink }),
        });
        h.clock.now = Date.now();
        h.ai.deps.adapters = h.fake.adapters({ nativeClassify: true });
        const providerId = await h.addProvider('openai');
        await h.setAi(fakeAiSettings(providerId));
        const id = await handle.db.transaction((tx) =>
          createMailbox(tx, {
            organizationId: h.identity.organizationId,
            ownerUserId: h.identity.userId,
            provider,
            address,
            capabilities: {
              multiLabel: provider === 'gmail',
              categories: provider === 'microsoft',
              folders: provider === 'microsoft',
              serverSearch: true,
              write: true,
            },
            authMethod: 'oauth',
            status: 'syncing',
          }),
        );
        credentials.current.set(id, {
          kind: 'oauth',
          accessToken: provider === 'gmail' ? FAKE_ACCESS_TOKEN : FAKE_GRAPH_TOKEN,
          expiresAt: null,
          scope: REQUESTED_SCOPES[provider].join(' '),
        });
        mailbox = { id, organizationId: h.identity.organizationId, address };
        await syncNow();
      });
      afterEach(async () => {
        await h?.close();
        await sync?.close();
        await handle?.close();
      });

      async function syncNow() {
        for (let run = 0; run < 50; run += 1) {
          const result = await sync.engine.syncMailbox(handle.db, mailbox.id);
          if (result.delayMs !== 0) return;
        }
        throw new Error('mailbox never became idle');
      }

      const events = async () =>
        (await handle.db.select().from(domainEvents).orderBy(asc(domainEvents.id))).map((row) => ({
          type: row.type,
          subject: row.subject as { messageId: Id<'msg'>; threadId: Id<'thr'> },
        }));

      /** A message the user sent from another client, filed in Sent at the provider. */
      async function sentElsewhere(rfcMessageId: string) {
        const input = {
          from: { name: 'Me', email: mailbox.address },
          to: [BOB],
          subject: 'Contract draft',
          date: new Date(Date.now() - 60_000),
          text: 'Could you review the contract and reply by Friday?',
          messageId: rfcMessageId,
        };
        if (provider === 'gmail') gmail.insertMessage(input, { labelIds: ['SENT'] });
        else await graph.addMessage(input, graph.wellKnownId('sentitems'), { isRead: true });
        await syncNow();
      }

      /** A reply in the sent thread from `from`, synced. */
      async function replyFrom(from: { name?: string; email: string }, rfcMessageId: string) {
        const input = {
          from,
          to: [{ email: mailbox.address }],
          subject: 'Re: Contract draft',
          date: new Date(Date.now() + 60_000 * (replies += 1)),
          text: 'Looks good to me.',
          inReplyTo: rfcMessageId,
          references: [rfcMessageId],
        };
        // Both fakes thread a reply by its In-Reply-To.
        if (provider === 'gmail') gmail.insertMessage(input);
        else await graph.addMessage(input);
        await syncNow();
      }

      const stateOf = async (threadId: Id<'thr'>) =>
        (
          await handle.db
            .select()
            .from(threadStates)
            .where(
              and(eq(threadStates.threadId, threadId), eq(threadStates.userId, h.identity.userId)),
            )
        )[0];

      it('writes one mail.sent event, labels it Expects reply, reminds, and a reply clears it', async () => {
        const presets = LabelPresetList.parse(
          (await h.app.inject({ method: 'GET', url: '/v1/ai/labels/presets' })).json(),
        );
        const preset = presets.presets.find((p) => p.key === 'expects_reply')!;
        const labelId = newId('lbl');
        expect(
          await h.command('mail.label.create', {
            id: labelId,
            name: preset.name,
            definition: preset.definition,
          }),
        ).toMatchObject({ status: 'applied' });
        const rule = await createAutomation(h, presetPayload('follow_up', labelId));
        h.fake
          .on({ kind: 'classify' })
          .always({ classify: answerByName({ 'Expects reply': 0.92 }) });
        // The first sync wrote no events.
        expect(await events()).toEqual([]);

        const rfcMessageId = `<elsewhere-${newId('msg').slice(-10)}@cophrase.test>`;
        await sentElsewhere(rfcMessageId);
        const [copy] = await handle.db
          .select()
          .from(messages)
          .where(and(eq(messages.mailboxId, mailbox.id), eq(messages.rfcMessageId, rfcMessageId)));
        expect(copy).toBeDefined();
        expect(await events()).toEqual([
          { type: 'mail.sent', subject: { messageId: copy!.id, threadId: copy!.threadId } },
        ]);
        // A later sync sees the message as existing: still one event.
        await syncNow();
        expect(await events()).toHaveLength(1);

        await drain(h, mailbox);
        const classify = h.fake.callsOf('classify');
        expect(classify).toHaveLength(1);
        expect(classify[0]!.request!.questions.map((q) => q.name)).toEqual(['Expects reply']);
        const issued = await commandsOf(h, `automation:${rule}`);
        expect(issued.map((c) => [c.type, c.status])).toEqual([
          [MAIL_COMMANDS.setReminder, 'applied'],
        ]);
        const reminder = await stateOf(copy!.threadId!);
        expect(reminder).toMatchObject({ remindSetBy: 'ai', remindIfNoReply: true });
        expect(reminder!.remindAt!.getTime()).toBe(h.clock.now + 3 * DAY);

        // The user's own reply (from another client) keeps it; someone else's clears it.
        await replyFrom({ name: 'Me', email: mailbox.address }, rfcMessageId);
        expect((await stateOf(copy!.threadId!))?.remindAt).not.toBeNull();
        await replyFrom(BOB, rfcMessageId);
        expect(await stateOf(copy!.threadId!)).toMatchObject({ remindAt: null });
        // Still exactly one mail.sent for the message sent elsewhere.
        expect(
          (await events()).filter(
            (e) => e.type === 'mail.sent' && e.subject.messageId === copy!.id,
          ),
        ).toHaveLength(1);
      });
    });
  }
}
