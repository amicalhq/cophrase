// SPDX-License-Identifier: AGPL-3.0-only

// IMAP write cases against Greenmail, registered from imap.greenmail.test.ts so they share its
// container. Capabilities are masked in the adapter to run the fallback paths: Greenmail itself
// advertises MOVE and UIDPLUS but no CONDSTORE (UNCHANGEDSINCE is covered by writes.test.ts).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PinnedPlacement, ProviderMessage, WriteOp, WriteResult } from '../adapter.ts';
import type { TestMessageInput } from '../mime.ts';
import type { ImapAdapterOptions, ImapMailAdapter } from './adapter.ts';
import { GREENMAIL_USER, GreenmailDriver } from './testing/greenmail.ts';
import type { Greenmail } from './testing/greenmail.ts';

const alice = { name: 'Alice', email: 'alice@example.test' };

function message(n: number, extra: Partial<TestMessageInput> = {}): TestMessageInput {
  return {
    from: alice,
    to: [{ email: GREENMAIL_USER }],
    subject: `Write ${n}`,
    date: new Date(Date.UTC(2026, 2, 1) + n * 60_000),
    text: `Write body ${n}`,
    ...extra,
  };
}

let opCount = 0;
const op = <T extends Omit<WriteOp, 'id'>>(value: T) =>
  ({ ...value, id: `w-${(opCount += 1)}` }) as unknown as WriteOp;

const statuses = (results: WriteResult[]) =>
  results.flatMap((r) => r.items.map((item) => item.status));

export function registerImapWriteCases(
  server: () => Greenmail,
  newAdapter: (options?: ImapAdapterOptions) => ImapMailAdapter,
): void {
  describe('IMAP writes', () => {
    let driver: GreenmailDriver;
    let adapter: ImapMailAdapter;

    beforeEach(async () => {
      driver = new GreenmailDriver(server());
      await driver.reset();
      adapter = newAdapter();
    });
    afterEach(async () => {
      await adapter.close();
      await driver.close();
    });

    const listed = async (a: ImapMailAdapter, folder = 'INBOX') =>
      (await a.listMessages({ limit: 50 }, folder)).messages;

    /** The pinned placement of a listed message in `folder`. */
    const pinOf = async (
      a: ImapMailAdapter,
      m: ProviderMessage,
      folder = 'INBOX',
    ): Promise<PinnedPlacement> => {
      const placement = m.placements.find((p) => p.folderProviderId === folder);
      expect(placement?.uid).toBeDefined();
      return {
        folderProviderId: folder,
        uidValidity: await driver.uidValidity(folder),
        uid: placement!.uid!,
        rfcMessageId: m.rfcMessageId,
      };
    };

    const byId = (messages: ProviderMessage[], id: string) => {
      const found = messages.find((m) => m.providerMessageId === id);
      expect(found, id).toBeDefined();
      return found!;
    };

    const archive = (a: ImapMailAdapter, id: string, placement: PinnedPlacement) =>
      a.applyChanges([
        op({
          kind: 'move',
          targets: [{ providerMessageId: id, placement }],
          fromFolderProviderId: placement.folderProviderId,
          toFolderProviderId: 'Archive',
        }),
      ]);

    it('reports write and move capabilities from CAPABILITY on first connect', async () => {
      const features = await adapter.serverFeatures();
      // Greenmail advertises both, so the masked cases below really switch paths.
      expect(features).toMatchObject({ gmail: false, move: true, uidplus: true });
      expect(adapter.capabilities).toMatchObject({
        write: true,
        move: features.move || features.uidplus,
      });

      const moveOnly = newAdapter({ maskCapabilities: ['UIDPLUS'] });
      await moveOnly.serverFeatures();
      expect(moveOnly.capabilities.move).toBe(true);
      const uidplusOnly = newAdapter({ maskCapabilities: ['MOVE'] });
      await uidplusOnly.serverFeatures();
      expect(uidplusOnly.capabilities.move).toBe(true);
      const neither = newAdapter({ maskCapabilities: ['MOVE', 'UIDPLUS'] });
      await neither.serverFeatures();
      expect(neither.capabilities).toMatchObject({ write: true, move: false });
    });

    it('without MOVE and UIDPLUS, flags work and moves answer not_supported', async () => {
      const neither = newAdapter({ maskCapabilities: ['MOVE', 'UIDPLUS'] });
      const id = await driver.addMessage(message(1));
      const pin = await pinOf(neither, byId(await listed(neither), id));
      const flagged = await neither.applyChanges([
        op({
          kind: 'set_flags',
          targets: [{ providerMessageId: id, placement: pin }],
          starred: true,
        }),
      ]);
      expect(statuses(flagged)).toEqual(['ok']);
      const [moved] = await archive(neither, id, pin);
      expect(moved?.items[0]).toMatchObject({ status: 'error' });
      expect(moved?.items[0]?.status === 'error' && moved.items[0].error.code).toBe(
        'not_supported',
      );
      expect((await driver.inspect(id))?.folderProviderIds).toEqual(['INBOX']);
    });

    for (const [name, mask] of [
      ['UID MOVE', [] as const],
      ['UID MOVE without UIDPLUS', ['UIDPLUS'] as const],
      ['UID COPY + UID EXPUNGE', ['MOVE'] as const],
    ] as const) {
      it(`moves with ${name} and its inverse, reporting the destination UID`, async () => {
        const a = newAdapter({ maskCapabilities: [...mask] });
        const id = await driver.addMessage(message(1));
        const pin = await pinOf(a, byId(await listed(a), id));
        const [result] = await archive(a, id, pin);
        const item = result?.items[0];
        expect(item?.status).toBe('ok');
        const placed = await driver.find(id);
        expect(placed.map((p) => p.folder)).toEqual(['Archive']);
        expect(item?.status === 'ok' && item.placement).toMatchObject({
          folderProviderId: 'Archive',
          uidValidity: await driver.uidValidity('Archive'),
          uid: String(placed[0]!.uid),
          rfcMessageId: id,
        });
        // The index follows: the message now lives in Archive only.
        const [meta] = await a.getMessages([id]);
        expect(meta?.placements).toEqual([
          { folderProviderId: 'Archive', uid: String(placed[0]!.uid) },
        ]);

        const back = item?.status === 'ok' ? item.placement! : pin;
        const [restored] = await a.applyChanges([
          op({
            kind: 'move',
            targets: [{ providerMessageId: id, placement: back }],
            fromFolderProviderId: 'Archive',
            toFolderProviderId: 'INBOX',
          }),
        ]);
        expect(restored?.items[0]?.status).toBe('ok');
        expect((await driver.find(id)).map((p) => p.folder)).toEqual(['INBOX']);
      });
    }

    it('finds the new copy above the captured UIDNEXT when an older identical copy exists', async () => {
      // MOVE without UIDPLUS: no COPYUID, so the destination UID comes from a search.
      const a = newAdapter({ maskCapabilities: ['UIDPLUS'] });
      const id = await driver.addMessage(message(1));
      await driver.copy(id, 'Archive'); // an identical copy already in Archive
      const older = (await driver.find(id)).find((p) => p.folder === 'Archive')!.uid;
      const pin = await pinOf(a, byId(await listed(a), id));
      const [result] = await archive(a, id, pin);
      const item = result?.items[0];
      const archived = (await driver.find(id)).filter((p) => p.folder === 'Archive');
      expect(archived).toHaveLength(2);
      const newer = archived.find((p) => p.uid !== older)!.uid;
      expect(item?.status === 'ok' && item.placement?.uid).toBe(String(newer));
    });

    it('a retried move after success reports its copy above the bound, else gone', async () => {
      const id = await driver.addMessage(message(1));
      const pin = await pinOf(adapter, byId(await listed(adapter), id));
      const prepared = await preparedArchive(adapter, id, pin);
      expect(statuses(await adapter.applyChanges([prepared]))).toEqual(['ok']);
      const fresh = newAdapter(); // as after a restart: nothing in the index
      const [again] = await fresh.applyChanges([prepared]);
      const uid = (await driver.find(id))[0]!.uid;
      expect(again?.items[0]).toMatchObject({
        status: 'ok',
        placement: { folderProviderId: 'Archive', uid: String(uid) },
      });
      // Without the persisted bound a copy in the destination proves nothing: gone.
      expect(statuses(await archive(newAdapter(), id, pin))).toEqual(['gone']);
      expect((await driver.find(id)).map((p) => p.folder)).toEqual(['Archive']);
    });

    /** A COPY-path adapter that throws at `when` while `crash.on` is set (a simulated crash). */
    const crashingAdapter = (when: 'beforeCopy' | 'afterCopy', crash: { on: boolean }) =>
      newAdapter({
        maskCapabilities: ['MOVE'],
        writeHooks: {
          [when]: () => {
            if (crash.on) throw new Error('simulated crash');
          },
        },
      });

    /** The archive op as the write-back core would persist it after `prepareWrites`. */
    const preparedArchive = async (a: ImapMailAdapter, id: string, placement: PinnedPlacement) => {
      const [prepared] = await a.prepareWrites!([
        op({
          kind: 'move',
          targets: [{ providerMessageId: id, placement }],
          fromFolderProviderId: placement.folderProviderId,
          toFolderProviderId: 'Archive',
        }),
      ]);
      expect(prepared?.kind === 'move' && prepared.destinationBound).toMatchObject({
        uidValidity: await driver.uidValidity('Archive'),
      });
      expect(prepared?.kind === 'move' && prepared.destinationBound?.uidNext).toMatch(/^\d+$/);
      return prepared!;
    };

    it('a crash after COPY and before UID EXPUNGE: the retry expunges the source once, no duplicate', async () => {
      const crash = { on: true };
      const crashing = crashingAdapter('afterCopy', crash);
      const id = await driver.addMessage(message(1));
      const pin = await pinOf(crashing, byId(await listed(crashing), id));
      const prepared = await preparedArchive(crashing, id, pin);
      await expect(crashing.applyChanges([prepared])).rejects.toThrow();
      // The copy landed, the source is untouched (not even flagged \Deleted).
      const between = await driver.find(id);
      expect(between.map((p) => p.folder)).toEqual(['Archive', 'INBOX']);
      expect(between.find((p) => p.folder === 'INBOX')?.flags.has('\\Deleted')).toBe(false);
      await crashing.close();

      const restarted = newAdapter({ maskCapabilities: ['MOVE'] });
      const [result] = await restarted.applyChanges([prepared]);
      const after = await driver.find(id);
      expect(after.map((p) => p.folder)).toEqual(['Archive']);
      expect(result?.items[0]).toMatchObject({
        status: 'ok',
        placement: { folderProviderId: 'Archive', uid: String(after[0]!.uid) },
      });
      // Re-sent once more after success: nothing changes.
      expect(statuses(await restarted.applyChanges([prepared]))).toEqual(['ok']);
      expect((await driver.find(id)).map((p) => p.folder)).toEqual(['Archive']);
    });

    it('a duplicate already in the destination and a crash before COPY: the source is copied, never just expunged', async () => {
      const crash = { on: true };
      const crashing = crashingAdapter('beforeCopy', crash);
      const id = await driver.addMessage(message(1));
      await driver.copy(id, 'Archive'); // an identical copy that predates the op
      const older = (await driver.find(id)).find((p) => p.folder === 'Archive')!.uid;
      const pin = await pinOf(crashing, byId(await listed(crashing), id));
      const prepared = await preparedArchive(crashing, id, pin);
      await expect(crashing.applyChanges([prepared])).rejects.toThrow();
      expect((await driver.find(id)).map((p) => p.folder)).toEqual(['Archive', 'INBOX']);
      await crashing.close();

      const restarted = newAdapter({ maskCapabilities: ['MOVE'] });
      const [result] = await restarted.applyChanges([prepared]);
      const archived = (await driver.find(id)).filter((p) => p.folder === 'Archive');
      // Our own copy exists next to the older one; only then did the source go.
      expect(archived.map((p) => p.uid)).toEqual([older, expect.any(Number)]);
      expect((await driver.find(id)).some((p) => p.folder === 'INBOX')).toBe(false);
      const ours = archived.find((p) => p.uid !== older)!.uid;
      expect(result?.items[0]).toMatchObject({
        status: 'ok',
        placement: { folderProviderId: 'Archive', uid: String(ours) },
      });
    });

    it('a different body under the same Message-ID above the bound is not taken for our copy', async () => {
      const crash = { on: true };
      const crashing = crashingAdapter('beforeCopy', crash);
      const id = await driver.addMessage(message(1));
      const pin = await pinOf(crashing, byId(await listed(crashing), id));
      const prepared = await preparedArchive(crashing, id, pin);
      await expect(crashing.applyChanges([prepared])).rejects.toThrow();
      await crashing.close();
      // Another message reusing the Message-ID lands in Archive after the bound was captured.
      await driver.addMessage(message(2, { messageId: id, text: 'an unrelated body' }), 'Archive');
      const impostor = (await driver.find(id)).find((p) => p.folder === 'Archive')!.uid;

      const restarted = newAdapter({ maskCapabilities: ['MOVE'] }); // knows no content hashes
      const [result] = await restarted.applyChanges([prepared]);
      const archived = (await driver.find(id)).filter((p) => p.folder === 'Archive');
      expect(archived.map((p) => p.uid)).toEqual([impostor, expect.any(Number)]);
      expect((await driver.find(id)).some((p) => p.folder === 'INBOX')).toBe(false);
      const ours = archived.find((p) => p.uid !== impostor)!.uid;
      expect(result?.items[0]).toMatchObject({
        status: 'ok',
        placement: { folderProviderId: 'Archive', uid: String(ours) },
      });
    });

    it('without a persisted bound, a retry after a crash copies again: a duplicate, never a loss', async () => {
      const crash = { on: true };
      const crashing = crashingAdapter('afterCopy', crash);
      const id = await driver.addMessage(message(1));
      const pin = await pinOf(crashing, byId(await listed(crashing), id));
      await expect(archive(crashing, id, pin)).rejects.toThrow();
      await crashing.close();
      const restarted = newAdapter({ maskCapabilities: ['MOVE'] });
      expect(statuses(await archive(restarted, id, pin))).toEqual(['ok']);
      expect((await driver.find(id)).map((p) => p.folder)).toEqual(['Archive', 'Archive']);
    });

    it('a flag op pinned to a folder the message has left is gone, not ok', async () => {
      const id = await driver.addMessage(message(1));
      const pin = await pinOf(adapter, byId(await listed(adapter), id));
      await driver.move(id, 'Archive'); // another client moved it
      const results = await adapter.applyChanges([
        op({
          kind: 'set_flags',
          targets: [{ providerMessageId: id, placement: pin }],
          starred: true,
        }),
      ]);
      expect(statuses(results)).toEqual(['gone']);
      expect(await driver.inspect(id)).toMatchObject({
        starred: false,
        folderProviderIds: ['Archive'],
      });
    });

    it("expunges only its own UIDs: another client's \\Deleted message survives", async () => {
      const a = newAdapter({ maskCapabilities: ['MOVE'] });
      const ours = await driver.addMessage(message(1));
      const theirs = await driver.addMessage(message(2));
      const theirUid = (await driver.find(theirs))[0]!.uid;
      await driver.markDeleted('INBOX', theirUid);
      const pin = await pinOf(a, byId(await listed(a), ours));
      expect(statuses(await archive(a, ours, pin))).toEqual(['ok']);
      const survivor = await driver.find(theirs);
      expect(survivor).toHaveLength(1);
      expect(survivor[0]).toMatchObject({ folder: 'INBOX', uid: theirUid });
      expect(survivor[0]!.flags.has('\\Deleted')).toBe(true);
    });

    it('a UIDVALIDITY change between queue and apply never touches another message', async () => {
      await driver.createFolder('Work');
      const id = await driver.addMessage(message(1), 'Work');
      const pin = await pinOf(adapter, byId(await listed(adapter, 'Work'), id), 'Work');
      await driver.recreateFolder('Work');
      const other = await driver.addMessage(message(2), 'Work'); // likely the same UID
      const flag = op({
        kind: 'set_flags',
        targets: [{ providerMessageId: id, placement: pin }],
        starred: true,
      });
      expect(statuses(await adapter.applyChanges([flag]))).toEqual(['gone']);
      expect(await driver.inspect(other)).toMatchObject({ starred: false });
      expect(statuses(await archive(adapter, id, pin))).toEqual(['gone']);
      expect((await driver.find(other)).map((p) => p.folder)).toEqual(['Work']);

      // The same message back in the reset folder is found again by Message-ID.
      await driver.addMessage(message(1, { messageId: id }), 'Work');
      expect(statuses(await adapter.applyChanges([flag]))).toEqual(['ok']);
      expect(await driver.inspect(id)).toMatchObject({ starred: true });
      expect(await driver.inspect(other)).toMatchObject({ starred: false });
    });

    it('a pinned UID naming another message re-resolves by Message-ID, else is gone', async () => {
      const a = await driver.addMessage(message(1));
      const b = await driver.addMessage(message(2));
      const messages = await listed(adapter);
      const pinB = await pinOf(adapter, byId(messages, b));
      // A's identity pinned at B's UID.
      const wrong = { ...pinB, rfcMessageId: a };
      const results = await adapter.applyChanges([
        op({
          kind: 'set_flags',
          targets: [{ providerMessageId: a, placement: wrong }],
          starred: true,
        }),
      ]);
      expect(statuses(results)).toEqual(['ok']);
      expect(await driver.inspect(a)).toMatchObject({ starred: true });
      expect(await driver.inspect(b)).toMatchObject({ starred: false });

      // An identity that is nowhere in the folder: gone, and B is untouched.
      const missing = '<missing.1@example.test>';
      const gone = await adapter.applyChanges([
        op({
          kind: 'move',
          targets: [{ providerMessageId: missing, placement: { ...pinB, rfcMessageId: missing } }],
          fromFolderProviderId: 'INBOX',
          toFolderProviderId: 'Archive',
        }),
      ]);
      expect(statuses(gone)).toEqual(['gone']);
      expect((await driver.find(b)).map((p) => p.folder)).toEqual(['INBOX']);
    });

    it('writes one of two messages sharing a Message-ID, never the other', async () => {
      const shared = '<shared.write@example.test>';
      await driver.addMessage(message(1, { messageId: shared, text: 'first copy' }));
      await driver.addMessage(message(2, { messageId: shared, text: 'second copy' }));
      const messages = (await listed(adapter)).filter((m) => m.rfcMessageId === shared);
      expect(messages).toHaveLength(2);
      const [first, second] = messages.sort((x, y) => uidOf(x) - uidOf(y)) as [
        ProviderMessage,
        ProviderMessage,
      ];
      expect(first.providerMessageId).not.toBe(second.providerMessageId);
      const pinFirst = await pinOf(adapter, first);
      // Pinned at the second copy's UID: the content check refuses it and finds the first.
      const crossed = { ...(await pinOf(adapter, second)) };
      await adapter.applyChanges([
        op({
          kind: 'set_flags',
          targets: [{ providerMessageId: first.providerMessageId, placement: crossed }],
          starred: true,
        }),
      ]);
      const flags = await driver.find(shared);
      expect(flags.map((f) => [f.uid, f.flags.has('\\Flagged')])).toEqual([
        [uidOf(first), true],
        [uidOf(second), false],
      ]);

      const [moved] = await archive(adapter, first.providerMessageId, pinFirst);
      expect(moved?.items[0]?.status).toBe('ok');
      const after = await driver.find(shared);
      expect(after.map((p) => [p.folder, p.uid])).toEqual([
        ['Archive', expect.any(Number)],
        ['INBOX', uidOf(second)],
      ]);
    });

    it('resolves Archive, Trash and Junk by top-level name, else by preference', async () => {
      const admin = await driver.admin();
      await admin.mailboxDelete('Archive');
      await driver.createFolder('Projects');
      await driver.createFolder('Projects/Archive');
      await driver.createFolder('Saved');
      const roles = async (a: ImapMailAdapter) =>
        Object.fromEntries(
          (await a.listFolders()).flatMap((f) => (f.systemId ? [[f.systemId, f.providerId]] : [])),
        );
      expect(await roles(adapter)).toMatchObject({ trash: 'Trash', spam: 'Junk' });
      expect((await roles(adapter)).archive).toBeUndefined();
      const preferring = newAdapter({ systemFolders: { archive: 'Saved', trash: 'Saved' } });
      // A preference fills a missing role only; name matches stand.
      expect(await roles(preferring)).toMatchObject({
        archive: 'Saved',
        trash: 'Trash',
        spam: 'Junk',
      });
    });

    it('reports a missing destination folder as missing_target', async () => {
      const id = await driver.addMessage(message(1));
      const pin = await pinOf(adapter, byId(await listed(adapter), id));
      const [result] = await adapter.applyChanges([
        op({
          kind: 'move',
          targets: [{ providerMessageId: id, placement: pin }],
          fromFolderProviderId: 'INBOX',
          toFolderProviderId: 'Nowhere',
        }),
      ]);
      const item = result?.items[0];
      expect(item?.status === 'error' && item.error.code).toBe('missing_target');
      expect((await driver.find(id)).map((p) => p.folder)).toEqual(['INBOX']);
    });

    it('keeps the shared index consistent, and sync echoes the move and settles', async () => {
      const id = await driver.addMessage(message(1));
      const pin = await pinOf(adapter, byId(await listed(adapter), id));
      const inboxCursor = await adapter.getStartCursor('INBOX');
      const archiveCursor = await adapter.getStartCursor('Archive');
      const [result] = await archive(adapter, id, pin);
      const placement = result?.items[0]?.status === 'ok' ? result.items[0].placement : undefined;
      expect(placement).toBeDefined();

      // Settle: the write state at the new placement, covering Archive only.
      const [state] = await adapter.getWriteState([{ providerMessageId: id, placement }]);
      expect(state).toMatchObject({
        providerMessageId: id,
        placementsComplete: false,
        placements: [{ folderProviderId: 'Archive', uid: placement!.uid }],
      });
      // The source pin is no longer valid anywhere the index knows.
      expect(await adapter.getWriteState([{ providerMessageId: id, placement: pin }])).toEqual([
        state,
      ]);

      const inbox = await adapter.sync(inboxCursor, 'INBOX');
      expect(inbox.status === 'ok' && inbox.changes).toEqual([
        { type: 'expunge', folderProviderId: 'INBOX', uidValidity: pin.uidValidity, uid: pin.uid },
      ]);
      const arrived = await adapter.sync(archiveCursor, 'Archive');
      const upsert =
        arrived.status === 'ok' ? arrived.changes.find((c) => c.type === 'upsert') : undefined;
      expect(upsert?.type === 'upsert' && upsert.message).toMatchObject({
        providerMessageId: id,
        placements: [{ folderProviderId: 'Archive', uid: placement!.uid }],
      });
    });
  });
}

function uidOf(m: ProviderMessage): number {
  return Number(m.placements.find((p) => p.folderProviderId === 'INBOX')?.uid);
}
