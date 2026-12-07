// SPDX-License-Identifier: AGPL-3.0-only

// App label commands on PGlite and Postgres: create, update and delete with definitions; the 31st
// AI label refused; at most 10 stored examples (an 11th refused, Teach keeping the newest 10); provider and other users' labels refused; delete removing memberships and
// recomputing threads (views naming it then match nothing); the label entity serving app labels
// in their owner's scope only; saved views over app labels respecting ownership.
import {
  MAX_LABEL_EXAMPLES,
  type CommandResponse,
  type SnapshotResponse,
  type ThreadListResponse,
} from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { labelEntity } from '../src/entities.ts';
import { addLabelExample } from '../src/labels/commands.ts';
import { labels, messageLabels, threads } from '../src/schema.ts';
import { createMailbox } from '../src/repository.ts';
import { DRIVERS, GMAIL_CAPABILITIES, colleagueIdentity, createMailDatabase } from './helpers.ts';
import { harness, type Harness } from './writeback-helpers.ts';

const ai = (instruction: string) => ({
  kind: 'ai' as const,
  instruction,
  threshold: 0.7,
  examples: [],
  appliesTo: 'received' as const,
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`app label commands on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let h: Harness;

    beforeEach(async () => {
      handle = await createMailDatabase(driver);
      h = await harness(handle, 'labels');
    });
    afterEach(async () => {
      await h?.close();
      await handle?.close();
    });

    const post = async (type: string, payload: object) =>
      (
        await h.app.inject({
          method: 'POST',
          url: '/v1/commands',
          payload: { id: newId('cmd'), type, payload },
        })
      ).json<CommandResponse>();

    const create = async (name: string, definition: object | null = null) => {
      const id = newId('lbl');
      expect(await post('mail.label.create', { id, name, definition })).toMatchObject({
        status: 'applied',
      });
      return id;
    };

    it('creates, updates and deletes app labels owned by the caller', async () => {
      const id = await create('Receipts', ai('Receipts?'));
      const [row] = await handle.db.select().from(labels).where(eq(labels.id, id));
      expect(row).toMatchObject({
        ownerType: 'user',
        ownerId: h.identity.userId,
        source: 'app',
        mailboxId: null,
        definition: ai('Receipts?'),
      });
      const updated = await post('mail.label.update', {
        id,
        name: 'Bills',
        definition: { kind: 'filter', match: [{ kind: 'listMail', negated: false }] },
      });
      expect(updated).toMatchObject({
        status: 'applied',
        result: { name: 'Bills', definition: { kind: 'filter' } },
      });

      // A membership on a message, then delete: the thread no longer carries it.
      const seeded = await h.seed();
      await h.command('mail.thread.set_labels', { threadIds: [seeded.threadId], add: [id] });
      const [before] = await handle.db
        .select()
        .from(threads)
        .where(eq(threads.id, seeded.threadId));
      expect(before!.labelIds).toContain(id);
      expect(await post('mail.label.delete', { id })).toMatchObject({ status: 'applied' });
      expect(await handle.db.select().from(labels).where(eq(labels.id, id))).toEqual([]);
      expect(
        await handle.db.select().from(messageLabels).where(eq(messageLabels.labelId, id)),
      ).toEqual([]);
      const [after] = await handle.db.select().from(threads).where(eq(threads.id, seeded.threadId));
      expect(after!.labelIds).not.toContain(id);
      const view = await h.app.inject({ method: 'GET', url: `/v1/mail/threads?view=label:${id}` });
      expect(view.statusCode).toBe(404);
    });

    it('refuses the 31st AI label, counting only AI labels', async () => {
      for (let i = 0; i < 30; i += 1) await create(`AI ${i}`, ai(`Label ${i}?`));
      await create('Plain', null);
      const filter = await create('Filter', {
        kind: 'filter',
        match: [{ kind: 'toMe', negated: false }],
      });
      expect(
        await post('mail.label.create', {
          id: newId('lbl'),
          name: 'More',
          definition: ai('More?'),
        }),
      ).toMatchObject({
        status: 'rejected',
        error: { code: 'conflict', details: { code: 'ai_label_limit' } },
      });
      // Turning a filter label into an AI label is refused too.
      expect(
        await post('mail.label.update', { id: filter, definition: ai('Now AI?') }),
      ).toMatchObject({ status: 'rejected', error: { code: 'conflict' } });
    });

    it('stores at most 10 examples: an 11th is refused, and Teach keeps the newest 10', async () => {
      const example = (i: number) => ({
        verdict: i % 2 === 0 ? ('yes' as const) : ('no' as const),
        from: `sender${i}@example.test`,
        subject: `Example ${i}`,
        excerpt: `Excerpt ${i}`,
        ref: { mailboxId: h.mailbox.id, providerMessageId: `example-${i}` },
        addedAt: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString(),
      });
      const withExamples = (count: number) => ({
        ...ai('Receipts?'),
        examples: Array.from({ length: count }, (_, i) => example(i)),
      });
      expect(MAX_LABEL_EXAMPLES).toBe(10);
      expect(
        await post('mail.label.create', {
          id: newId('lbl'),
          name: 'Too many',
          definition: withExamples(11),
        }),
      ).toMatchObject({
        code: 'bad_request',
        details: { issues: [{ path: 'definition.examples' }] },
      });
      const id = await create('Receipts', withExamples(10));
      expect(await post('mail.label.update', { id, definition: withExamples(11) })).toMatchObject({
        code: 'bad_request',
        details: { issues: [{ path: 'definition.examples' }] },
      });

      // Teach's path adds an 11th: the oldest is dropped, the new one kept.
      const added = await handle.db.transaction((tx) =>
        addLabelExample(tx, { ...h.identity, recordChange: () => undefined }, id, example(10)),
      );
      expect(added).toMatchObject({ ok: true });
      const [row] = await handle.db.select().from(labels).where(eq(labels.id, id));
      const stored = (row!.definition as { examples: { subject: string }[] }).examples;
      expect(stored).toHaveLength(10);
      expect(stored.map((e) => e.subject)).toEqual(
        Array.from({ length: 10 }, (_, i) => `Example ${i + 1}`),
      );
    });

    it('refuses an instruction that would make the question set too large', async () => {
      const ids: string[] = [];
      for (let i = 0; i < 15; i += 1) ids.push(await create(`Q${i}`, ai('"'.repeat(500))));
      // Growing one more instruction past the budget is refused on update too.
      let refused: CommandResponse | undefined;
      for (let i = 15; i < 30 && !refused; i += 1) {
        const response = await post('mail.label.create', {
          id: newId('lbl'),
          name: `Q${i}`,
          definition: ai('"'.repeat(500)),
        });
        if (response.status === 'rejected') refused = response;
      }
      expect(refused).toMatchObject({
        error: { code: 'conflict', details: { code: 'classify_request_too_large' } },
      });
      expect(
        await post('mail.label.update', { id: ids[0], definition: ai('short') }),
      ).toMatchObject({ status: 'applied' });
    });

    it('skips a deleted app label in set_app_labels and still refuses provider labels', async () => {
      const seeded = await h.seed();
      const kept = await create('Kept');
      const deleted = await create('Deleted');
      await post('mail.label.delete', { id: deleted });
      const runId = newId('run');
      const context = {
        deployment: 'embedded' as const,
        userId: h.identity.userId,
        organizationId: h.identity.organizationId,
        actor: `user:${h.identity.userId}`,
        authMethod: 'local' as const,
        role: 'owner' as const,
      };
      const run = (labelIds: string[], purpose: string) =>
        h.app.cophrase
          .deriveCommandId(h.identity.organizationId, 'label', runId, purpose)
          .then((id) =>
            h.app.cophrase.runCommand(
              {
                id,
                type: 'mail.message.set_app_labels',
                payload: {
                  runId,
                  messages: [
                    {
                      messageId: seeded.messageId,
                      add: labelIds.map((labelId) => ({
                        labelId,
                        assignedBy: 'ai',
                        confidence: 0.9,
                      })),
                    },
                  ],
                },
              },
              context,
              { origin: `run:${runId}`, changeActor: `system:${runId}` },
            ),
          );
      const outcome = await run([kept, deleted], 'a');
      expect(outcome.response).toMatchObject({
        status: 'applied',
        result: { affected: 1, skipped: [{ id: deleted, reason: 'not_found' }] },
      });
      const inbox = await h.labelId('INBOX');
      expect((await run([inbox], 'b')).response).toMatchObject({
        status: 'rejected',
        error: { code: 'forbidden' },
      });
    });

    it('refuses provider labels and other users’ labels', async () => {
      const inbox = await h.labelId('INBOX');
      for (const [type, payload] of [
        ['mail.label.update', { id: inbox, name: 'Mine now' }],
        ['mail.label.update', { id: inbox, definition: ai('Never') }],
        ['mail.label.delete', { id: inbox }],
      ] as const) {
        expect(await post(type, payload)).toMatchObject({
          status: 'rejected',
          error: { code: 'forbidden' },
        });
      }
      const bob = await colleagueIdentity(handle, h.identity.organizationId);
      const bobLabel = newId('lbl');
      await handle.db.insert(labels).values({
        id: bobLabel,
        organizationId: bob.organizationId,
        ownerType: 'user',
        ownerId: bob.userId,
        source: 'app',
        type: 'user',
        name: 'Bob only',
      });
      expect(await post('mail.label.update', { id: bobLabel, name: 'Taken' })).toMatchObject({
        status: 'rejected',
        error: { code: 'not_found' },
      });
      expect(await post('mail.label.delete', { id: bobLabel })).toMatchObject({
        status: 'rejected',
        error: { code: 'not_found' },
      });
    });

    it('refuses filter conditions naming a label the caller cannot use', async () => {
      const filter = (labelId: string) => ({
        kind: 'filter' as const,
        match: [{ kind: 'label' as const, labelId, negated: false }],
      });
      const refused = { status: 'rejected', error: { code: 'not_found' } };
      const bob = await colleagueIdentity(handle, h.identity.organizationId);
      const bobLabel = newId('lbl');
      await handle.db.insert(labels).values({
        id: bobLabel,
        organizationId: bob.organizationId,
        ownerType: 'user',
        ownerId: bob.userId,
        source: 'app',
        type: 'user',
        name: 'Bob only',
      });
      const bobMailbox = await handle.db.transaction((tx) =>
        createMailbox(tx, {
          organizationId: bob.organizationId,
          ownerUserId: bob.userId,
          provider: 'gmail',
          address: `${newId('usr')}@example.com`,
          capabilities: GMAIL_CAPABILITIES,
          authMethod: 'oauth',
          status: 'ready',
        }),
      );
      const bobInbox = newId('lbl');
      await handle.db.insert(labels).values({
        id: bobInbox,
        organizationId: bob.organizationId,
        ownerType: 'mailbox',
        ownerId: bobMailbox,
        mailboxId: bobMailbox,
        source: 'provider',
        type: 'user',
        name: 'Bob folder',
        providerId: 'Label_bob',
      });
      const unknown = newId('lbl');
      for (const labelId of [bobLabel, bobInbox, unknown]) {
        expect(
          await post('mail.label.create', {
            id: newId('lbl'),
            name: 'F',
            definition: filter(labelId),
          }),
        ).toMatchObject(refused);
      }
      // Its own id, and an update naming a private label, are refused too.
      const selfId = newId('lbl');
      expect(
        await post('mail.label.create', { id: selfId, name: 'Self', definition: filter(selfId) }),
      ).toMatchObject(refused);
      const mine = await create('Mine');
      expect(
        await post('mail.label.update', { id: mine, definition: filter(bobLabel) }),
      ).toMatchObject(refused);
      expect(await post('mail.label.update', { id: mine, definition: filter(mine) })).toMatchObject(
        refused,
      );
      // Usable: the caller's own app label and a provider label of their own mailbox.
      const [ownInbox] = await handle.db
        .select({ id: labels.id })
        .from(labels)
        .where(eq(labels.mailboxId, h.mailbox.id))
        .limit(1);
      const other = await create('Other');
      expect(
        await post('mail.label.update', { id: mine, definition: filter(other) }),
      ).toMatchObject({ status: 'applied' });
      await create('Inbox filter', filter(ownInbox!.id));
    });

    it('serves app labels in their owner’s scope, never in the organization’s', async () => {
      const mine = await create('Mine', ai('Mine?'));
      const orgLabel = newId('lbl');
      await handle.db.insert(labels).values({
        id: orgLabel,
        organizationId: h.identity.organizationId,
        ownerType: 'organization',
        ownerId: h.identity.organizationId,
        source: 'app',
        type: 'user',
        name: 'Shared',
      });
      const snapshot = async (scope: string) =>
        (
          await h.app.inject({
            method: 'GET',
            url: `/v1/snapshot?entity=label&scopeType=${scope.split(':')[0]}&scopeId=${scope.split(':')[1]}`,
          })
        ).json<SnapshotResponse>();
      const user = await snapshot(`user:${h.identity.userId}`);
      expect(user.rows.map((row) => row.entityId)).toEqual([mine]);
      const org = await snapshot(`organization:${h.identity.organizationId}`);
      expect(org.rows.map((row) => row.entityId)).toEqual([orgLabel]);

      const bob = await colleagueIdentity(handle, h.identity.organizationId);
      const ctx = {
        deployment: 'embedded' as const,
        userId: bob.userId,
        organizationId: bob.organizationId,
        actor: `user:${bob.userId}`,
        authMethod: 'local' as const,
        role: 'owner' as const,
      };
      // Asking for another user's scope yields nothing (the server also refuses the scope).
      const other = await labelEntity.read(
        ctx,
        { type: 'user', id: h.identity.userId },
        undefined,
        100,
        handle.db as never,
      );
      expect(other.rows).toEqual([]);
    });

    it('compiles saved views over app labels, respecting ownership', async () => {
      const mine = await create('Mine');
      const seeded = await h.seed();
      const other = await h.seed();
      await h.command('mail.thread.set_labels', { threadIds: [seeded.threadId], add: [mine] });
      const bob = await colleagueIdentity(handle, h.identity.organizationId);
      const bobLabel = newId('lbl');
      await handle.db.insert(labels).values({
        id: bobLabel,
        organizationId: bob.organizationId,
        ownerType: 'user',
        ownerId: bob.userId,
        source: 'app',
        type: 'user',
        name: 'Mine', // the same name as the caller's label: never matched for the caller
      });
      await handle.db.insert(messageLabels).values({
        messageId: other.messageId,
        labelId: bobLabel,
        mailboxId: h.mailbox.id,
        providerState: 'synced',
        assignedBy: 'user',
      });
      const list = async (clauses: object[]) => {
        const id = newId('vw');
        expect(
          await post('mail.view.create', { id, name: 'V', query: { raw: 'v', clauses } }),
        ).toMatchObject({ status: 'applied' });
        const response = await h.app.inject({
          method: 'GET',
          url: `/v1/mail/threads?view=view:${id}`,
        });
        return response.json<ThreadListResponse>().threads.map((thread) => thread.id);
      };
      expect(await list([{ kind: 'label_id', value: mine, negated: false }])).toEqual([
        seeded.threadId,
      ]);
      expect(await list([{ kind: 'label', value: 'mine', negated: false }])).toEqual([
        seeded.threadId,
      ]);
      expect(await list([{ kind: 'label_id', value: bobLabel, negated: false }])).toEqual([]);
      expect(
        await list([
          { kind: 'in', value: 'inbox', negated: false },
          { kind: 'label_id', value: mine, negated: true },
        ]),
      ).toEqual([other.threadId]);
      const membership = await handle.db
        .select()
        .from(messageLabels)
        .where(and(eq(messageLabels.labelId, mine), eq(messageLabels.messageId, seeded.messageId)));
      expect(membership).toHaveLength(1);
    });
  });
}
