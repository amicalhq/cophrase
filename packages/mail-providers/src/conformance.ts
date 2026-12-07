// SPDX-License-Identifier: AGPL-3.0-only

// Shared adapter conformance suite. Each adapter runs it against its fake (Gmail, Graph) or
// Greenmail (IMAP) through a scenario driver that manipulates the provider directly.
import { describe, expect, it, beforeEach, afterAll } from 'vitest';
import type { Address, DraftKind } from '@cophrase/contracts';
import {
  SendRefusedError,
  type MailAdapter,
  type OutgoingMessage,
  type PinnedPlacement,
  type ProviderChange,
  type ProviderDraftRef,
  type ProviderMessage,
  type SendReceipt,
  type WriteOp,
  type WriteResult,
  type WriteTarget,
} from './adapter.ts';
import type { TestMessageInput } from './mime.ts';
import type { ContactPhotoEntry, ContactPhotoRef } from './adapter.ts';
import type { TestPhotoKind } from './photo-fixtures.ts';

/** Manipulates provider state behind the adapter's back. */
export interface ScenarioDriver {
  /** Empties the account and recreates the system folders/labels. */
  reset(): Promise<void>;
  /** Provider ID of the inbox folder/label. */
  inboxId(): Promise<string>;
  /** Creates a user folder or label; returns its provider ID. */
  createFolder(name: string): Promise<string>;
  /** Adds a message to a folder/label (inbox when omitted); returns the adapter-visible ID. */
  addMessage(input: TestMessageInput, folderProviderId?: string): Promise<string>;
  setFlags(
    providerMessageId: string,
    flags: { unread?: boolean; starred?: boolean },
  ): Promise<void>;
  /** Folder providers: moves the message. Label providers: adds the label and removes the inbox. */
  move(providerMessageId: string, toFolderProviderId: string): Promise<void>;
  /** Permanently deletes (expunge / hard delete). */
  remove(providerMessageId: string): Promise<void>;
  /** Soft delete as the provider's own clients do it: Gmail TRASH label, a move to Trash. */
  trash(providerMessageId: string): Promise<void>;
  /** Makes every outstanding cursor invalid (history expiry, delta 410, UIDVALIDITY change). */
  expireCursors(): Promise<void>;
  /**
   * Write cases only: the provider's own view of a message, read behind the adapter's back.
   * Null when the message no longer exists.
   */
  inspect?(
    providerMessageId: string,
  ): Promise<{ unread: boolean; starred: boolean; folderProviderIds: string[] } | null>;

  // Compose cases only (`runAdapterComposeConformance`).

  /** The drafts the provider's own clients would show (one entry per visible draft). */
  drafts?(): Promise<Array<{ subject: string; rfcMessageId: string | null }>>;
  /** Copies of a sent message in Sent, with the Bcc addresses each copy carries. */
  sentCopies?(rfcMessageId: string): Promise<Array<{ providerMessageId: string; bcc: string[] }>>;
  /**
   * The message as it was delivered to recipients: header recipients, whether a Bcc header was
   * present, and the envelope recipients. Null when nothing was delivered.
   */
  delivered?(rfcMessageId: string): Promise<{
    to: string[];
    cc: string[];
    bccHeader: boolean;
    envelope: string[];
  } | null>;
  /** Deletes a draft as another client would (by its Message-ID). */
  discardDraftElsewhere?(rfcMessageId: string): Promise<void>;
  /** Lowers the provider's per-message size limit (bytes), so size refusals stay small. */
  setMaxMessageBytes?(bytes: number): Promise<void>;
}

export interface ConformanceSetup {
  adapter: MailAdapter;
  driver: ScenarioDriver;
  teardown(): Promise<void>;
}

export interface ConformanceOptions {
  /** `folders` providers sync per folder; `labels` (Gmail) sync per mailbox. */
  model: 'labels' | 'folders';
  /** Account address the fake/Greenmail user has. */
  address: string;
  /**
   * Runs the write cases (`applyChanges`, `getWriteState`). Off until the adapter implements
   * writes; the driver must then implement `inspect`.
   */
  writes?: boolean;
  /**
   * Runs the compose cases (`saveDraft`, `getDraft`, `deleteDraft`, `listDrafts`, `send`,
   * `findSent`). Off
   * until the adapter implements them; the driver must then implement the compose methods.
   */
  compose?: ComposeConformance;
}

/** What a message to compose is made of, before the adapter's MIME or JSON form. */
export interface ComposeInput {
  kind: DraftKind;
  rfcMessageId: string;
  from: Address;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  subject: string;
  html: string;
  text: string;
  inReplyTo: string | null;
  references: string[];
  parent: { providerMessageId: string; providerThreadId: string } | null;
  attachments: Array<{
    filename: string;
    mimeType: string;
    inline: boolean;
    contentId: string | null;
    content: Uint8Array;
  }>;
}

export interface ComposeConformance {
  /** Builds the adapter's `OutgoingMessage` (with the shared MIME builder where it needs raw forms). */
  outgoing(input: ComposeInput): OutgoingMessage | Promise<OutgoingMessage>;
  /** The provider keeps drafts (Gmail, Graph, IMAP Drafts); sends then go through the draft. */
  providerDrafts: boolean;
  /** The adapter implements `listDrafts` (Gmail: adoption reconciles against `drafts.list`). */
  listsDrafts?: boolean;
}

const me = { name: 'Test User', email: 'user@cophrase.test' };
const alice = { name: 'Alice', email: 'alice@example.test' };

function message(n: number, extra: Partial<TestMessageInput> = {}): TestMessageInput {
  return {
    from: alice,
    to: [me],
    subject: `Message ${n}`,
    date: new Date(Date.UTC(2026, 0, 1) + n * 60_000),
    text: `Plain body ${n}`,
    html: `<p>HTML body <b>${n}</b></p>`,
    ...extra,
  };
}

async function collectChanges(
  adapter: MailAdapter,
  cursor: string,
  folder: string | undefined,
): Promise<{ changes: ProviderChange[]; cursor: string }> {
  const changes: ProviderChange[] = [];
  let current = cursor;
  for (let page = 0; page < 20; page += 1) {
    const result = await adapter.sync(current, folder);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') break;
    changes.push(...result.changes);
    current = result.cursor;
    if (!result.hasMore) break;
  }
  return { changes, cursor: current };
}

/** Folder IDs a change places the message in, or null when the change says nothing about it. */
function placementsOf(change: ProviderChange): string[] | null {
  if (change.type === 'upsert') return change.message.placements.map((p) => p.folderProviderId);
  if (change.type === 'update' && change.placements)
    return change.placements.map((p) => p.folderProviderId);
  return null;
}

/** The last placement set the changes report for a message. */
function lastPlacements(changes: ProviderChange[]): string[] | null {
  return (
    changes
      .map(placementsOf)
      .filter((p) => p !== null)
      .at(-1) ?? null
  );
}

function touched(changes: ProviderChange[], id: string): ProviderChange[] {
  return changes.filter((change) =>
    'providerMessageId' in change
      ? change.providerMessageId === id
      : change.type === 'upsert' && change.message.providerMessageId === id,
  );
}

export function runAdapterConformance(
  name: string,
  setup: () => Promise<ConformanceSetup>,
  options: ConformanceOptions,
): void {
  describe(`${name} adapter conformance`, () => {
    let ctx: ConformanceSetup;
    const folderScope = async () =>
      options.model === 'folders' ? ctx.driver.inboxId() : undefined;

    beforeEach(async () => {
      await ctx?.teardown();
      ctx = await setup();
      await ctx.driver.reset();
    });
    afterAll(async () => {
      await ctx?.teardown();
    });

    it('reports the profile', async () => {
      const profile = await ctx.adapter.getProfile();
      expect(profile.address.toLowerCase()).toBe(options.address.toLowerCase());
    });

    it('lists system and user folders', async () => {
      const userFolder = await ctx.driver.createFolder('Projects');
      const folders = await ctx.adapter.listFolders();
      expect(folders.find((f) => f.systemId === 'inbox')?.providerId).toBe(
        await ctx.driver.inboxId(),
      );
      expect(folders.find((f) => f.providerId === userFolder)).toMatchObject({
        name: 'Projects',
        type: 'user',
      });
      expect(folders.some((f) => f.systemId === 'sent')).toBe(true);
    });

    it('lists the initial window newest first, paged, and honours since', async () => {
      for (let n = 1; n <= 25; n += 1) await ctx.driver.addMessage(message(n));
      const folder = await folderScope();
      const first = await ctx.adapter.listMessages({ limit: 10 }, folder);
      expect(first.messages).toHaveLength(10);
      expect(first.messages.map((m) => m.subject)).toEqual(
        Array.from({ length: 10 }, (_, i) => `Message ${25 - i}`),
      );
      const seen = new Set(first.messages.map((m) => m.providerMessageId));
      let token = first.nextPageToken;
      while (token) {
        const page = await ctx.adapter.listMessages({ limit: 10, pageToken: token }, folder);
        page.messages.forEach((m) => seen.add(m.providerMessageId));
        token = page.nextPageToken;
      }
      expect(seen.size).toBe(25);
      const recent = await ctx.adapter.listMessages(
        { limit: 50, since: new Date(Date.UTC(2026, 0, 1) + 20 * 60_000) },
        folder,
      );
      expect(recent.messages.map((m) => m.subject).sort()).toEqual(
        ['Message 20', 'Message 21', 'Message 22', 'Message 23', 'Message 24', 'Message 25'].sort(),
      );
    });

    it('returns metadata, threading, body and attachments', async () => {
      const rootId = '<root.1@example.test>';
      const root = await ctx.driver.addMessage(message(1, { messageId: rootId, subject: 'Plans' }));
      const attachment = new TextEncoder().encode('hello attachment');
      const reply = await ctx.driver.addMessage(
        message(2, {
          subject: 'Re: Plans',
          messageId: '<reply.1@example.test>',
          inReplyTo: rootId,
          references: [rootId],
          attachments: [{ filename: 'notes.txt', mimeType: 'text/plain', content: attachment }],
        }),
      );
      const [a, b] = (await ctx.adapter.getMessages([root, reply])) as [
        ProviderMessage,
        ProviderMessage,
      ];
      expect(a.providerThreadId).toBe(b.providerThreadId);
      expect(a.from).toMatchObject({ email: alice.email });
      expect(a.to.map((t) => t.email)).toContain(me.email);
      expect(b.attachments).toHaveLength(1);
      expect(b.attachments[0]).toMatchObject({ filename: 'notes.txt', inline: false });
      const bytes = await ctx.adapter.getAttachment(b.providerMessageId, b.attachments[0]!);
      expect(new TextDecoder().decode(bytes)).toBe('hello attachment');
      const body = await ctx.adapter.getBody(a.providerMessageId);
      expect(body.html).toContain('HTML body');
      expect(body.text).toContain('Plain body 1');
    });

    it('reports additions, flag changes, moves and deletions incrementally', async () => {
      const folder = await folderScope();
      const target = await ctx.driver.createFolder('Archive-ish');
      const existing = await ctx.driver.addMessage(message(1));
      const cursor = await ctx.adapter.getStartCursor(folder);

      const added = await ctx.driver.addMessage(message(2));
      await ctx.driver.setFlags(existing, { unread: false, starred: true });
      let round = await collectChanges(ctx.adapter, cursor, folder);
      expect(touched(round.changes, added).length).toBeGreaterThan(0);
      const flagChange = touched(round.changes, existing).at(-1);
      expect(flagChange).toBeDefined();
      const flagged =
        flagChange?.type === 'upsert'
          ? { unread: flagChange.message.unread, starred: flagChange.message.starred }
          : flagChange;
      expect(flagged).toMatchObject({ unread: false, starred: true });

      const targetCursor =
        options.model === 'folders' ? await ctx.adapter.getStartCursor(target) : null;
      await ctx.driver.move(added, target);
      round = await collectChanges(ctx.adapter, round.cursor, folder);
      const moved = touched(round.changes, added);
      expect(moved.length).toBeGreaterThan(0);
      if (options.model === 'labels') {
        // Label model: the message's full label set now has the target and not the inbox.
        const labels = lastPlacements(moved);
        expect(labels).toContain(target);
        expect(labels).not.toContain(await ctx.driver.inboxId());
        expect(moved.some((c) => c.type === 'delete')).toBe(false);
      } else {
        // Folder model: the inbox loses only its membership; the destination reports the message.
        expect(moved).toContainEqual({
          type: 'delete',
          providerMessageId: added,
          folderProviderId: folder,
        });
        const arrived = await collectChanges(ctx.adapter, targetCursor!, target);
        expect(lastPlacements(touched(arrived.changes, added))).toContain(target);
        const listed = await ctx.adapter.listMessages({ limit: 10 }, target);
        expect(listed.messages.map((m) => m.providerMessageId)).toContain(added);
      }

      await ctx.driver.remove(existing);
      round = await collectChanges(ctx.adapter, round.cursor, folder);
      expect(touched(round.changes, existing).some((c) => c.type === 'delete')).toBe(true);
    });

    it('tells a soft delete (trash) from a hard delete', async () => {
      const folder = await folderScope();
      const id = await ctx.driver.addMessage(message(1));
      const trashId = (await ctx.adapter.listFolders()).find(
        (f) => f.systemId === 'trash',
      )?.providerId;
      expect(trashId).toBeDefined();
      // The engine has listed the message before it changes (so IMAP can name its UID).
      await ctx.adapter.listMessages({ limit: 10 }, folder);
      const cursor = await ctx.adapter.getStartCursor(folder);
      const trashCursor =
        options.model === 'folders' ? await ctx.adapter.getStartCursor(trashId) : null;

      await ctx.driver.trash(id);
      const round = await collectChanges(ctx.adapter, cursor, folder);
      const trashed = touched(round.changes, id);
      if (options.model === 'labels') {
        // Still a message, now carrying the trash label: not a deletion.
        expect(trashed.some((c) => c.type === 'delete')).toBe(false);
        expect(lastPlacements(trashed)).toContain(trashId);
      } else {
        // The inbox membership goes; the message lives on in Trash.
        expect(trashed).toContainEqual({
          type: 'delete',
          providerMessageId: id,
          folderProviderId: folder,
        });
        const inTrash = await collectChanges(ctx.adapter, trashCursor!, trashId);
        expect(lastPlacements(touched(inTrash.changes, id))).toContain(trashId);
      }

      // A hard delete of the trashed message is a deletion.
      const scope = options.model === 'folders' ? trashId : undefined;
      const before =
        options.model === 'folders' ? await ctx.adapter.getStartCursor(scope) : round.cursor;
      await ctx.driver.remove(id);
      const purged = await collectChanges(ctx.adapter, before, scope);
      const deletes = touched(purged.changes, id).filter((c) => c.type === 'delete');
      expect(deletes.length).toBeGreaterThan(0);
      if (options.model === 'labels')
        expect(deletes[0]).toEqual({ type: 'delete', providerMessageId: id });
      expect((await ctx.adapter.getMessages([id])).length).toBe(0);
    });

    it('reports an expired cursor instead of throwing', async () => {
      const folder = await folderScope();
      await ctx.driver.addMessage(message(1));
      const cursor = await ctx.adapter.getStartCursor(folder);
      await ctx.driver.expireCursors();
      await ctx.driver.addMessage(message(2));
      const result = await ctx.adapter.sync(cursor, folder);
      expect(result.status).toBe('expired');
    });
  });
}

/** The write target for a message the adapter listed (IMAP needs its pinned placement). */
function targetOf(
  message: ProviderMessage,
  folderProviderId: string | undefined,
  uidValidities: ReadonlyMap<string, string>,
): WriteTarget {
  const placement = message.placements.find(
    (p) => folderProviderId === undefined || p.folderProviderId === folderProviderId,
  );
  const pinned: PinnedPlacement | undefined =
    placement?.uid !== undefined
      ? {
          folderProviderId: placement.folderProviderId,
          uidValidity: uidValidities.get(placement.folderProviderId) ?? '',
          uid: placement.uid,
          rfcMessageId: message.rfcMessageId,
        }
      : undefined;
  return { providerMessageId: message.providerMessageId, ...(pinned ? { placement: pinned } : {}) };
}

function statuses(results: WriteResult[]): string[] {
  return results.flatMap((result) => result.items.map((item) => item.status));
}

/**
 * Write cases, shared by every adapter that implements writes. Each op and its inverse, batching,
 * a retried op after success, gone messages, the echo through `sync`, and `getWriteState`.
 */
export function runAdapterWriteConformance(
  name: string,
  setup: () => Promise<ConformanceSetup>,
  options: ConformanceOptions,
): void {
  describe.skipIf(!options.writes)(`${name} adapter write conformance`, () => {
    let ctx: ConformanceSetup;
    let opCount = 0;
    const op = <T extends Omit<WriteOp, 'id'>>(value: T) =>
      ({ ...value, id: `op-${(opCount += 1)}` }) as unknown as WriteOp;

    beforeEach(async () => {
      await ctx?.teardown();
      ctx = await setup();
      await ctx.driver.reset();
    });
    afterAll(async () => {
      await ctx?.teardown();
    });

    const inspect = async (id: string) => {
      expect(typeof ctx.driver.inspect, 'write cases need driver.inspect').toBe('function');
      return ctx.driver.inspect!.call(ctx.driver, id);
    };
    const folderId = async (systemId: string) => {
      const folder = (await ctx.adapter.listFolders()).find((f) => f.systemId === systemId);
      expect(folder, `${systemId} folder`).toBeDefined();
      return folder!.providerId;
    };
    /** Re-lists the inbox (or `folder`) so targets carry current placements. */
    const listed = async (folder?: string): Promise<ProviderMessage[]> => {
      const scope =
        folder ?? (options.model === 'folders' ? await ctx.driver.inboxId() : undefined);
      return (await ctx.adapter.listMessages({ limit: 50 }, scope)).messages;
    };
    const pin = async (message: ProviderMessage, folder?: string) => {
      const folders = await ctx.adapter.listFolders();
      const validities = new Map(
        folders.flatMap((f) => (f.uidValidity ? [[f.providerId, f.uidValidity] as const] : [])),
      );
      return targetOf(message, folder, validities);
    };
    const find = (messages: ProviderMessage[], id: string) => {
      const found = messages.find((m) => m.providerMessageId === id);
      expect(found, `listed ${id}`).toBeDefined();
      return found!;
    };

    it('sets flags and their inverse, in one batch for several messages', async () => {
      const ids = [
        await ctx.driver.addMessage(message(1)),
        await ctx.driver.addMessage(message(2)),
        await ctx.driver.addMessage(message(3)),
      ];
      const messages = await listed();
      const targets = await Promise.all(ids.map((id) => pin(find(messages, id))));
      const done = await ctx.adapter.applyChanges([
        op({ kind: 'set_flags', targets, unread: false, starred: true }),
      ]);
      expect(statuses(done)).toEqual(['ok', 'ok', 'ok']);
      for (const id of ids)
        expect(await inspect(id)).toMatchObject({ unread: false, starred: true });

      await ctx.adapter.applyChanges([
        op({ kind: 'set_flags', targets, unread: true, starred: false }),
      ]);
      for (const id of ids)
        expect(await inspect(id)).toMatchObject({ unread: true, starred: false });
    });

    it('re-sending a set-state op is harmless', async () => {
      const id = await ctx.driver.addMessage(message(1));
      const target = await pin(find(await listed(), id));
      const write = op({ kind: 'set_flags', targets: [target], starred: true });
      expect(statuses(await ctx.adapter.applyChanges([write]))).toEqual(['ok']);
      expect(statuses(await ctx.adapter.applyChanges([write]))).toEqual(['ok']);
      expect(await inspect(id)).toMatchObject({ starred: true });
    });

    it('archives and unarchives', async () => {
      const inbox = await ctx.driver.inboxId();
      const id = await ctx.driver.addMessage(message(1));
      const target = await pin(
        find(await listed(), id),
        options.model === 'folders' ? inbox : undefined,
      );
      const archived =
        options.model === 'labels'
          ? op({ kind: 'remove_labels', targets: [target], labelProviderIds: [inbox] })
          : op({
              kind: 'move',
              targets: [target],
              fromFolderProviderId: inbox,
              toFolderProviderId: await folderId('archive'),
            });
      const [result] = await ctx.adapter.applyChanges([archived]);
      expect(result?.items[0]?.status).toBe('ok');
      expect((await inspect(id))?.folderProviderIds).not.toContain(inbox);

      // A retried move after success still completes (IMAP: the source UID is gone).
      expect(statuses(await ctx.adapter.applyChanges([archived]))[0]).toMatch(/^(ok|gone)$/);

      const back =
        options.model === 'labels'
          ? op({ kind: 'add_labels', targets: [target], labelProviderIds: [inbox] })
          : op({
              kind: 'move',
              targets: [
                await pin(
                  find(await listed(await folderId('archive')), id),
                  await folderId('archive'),
                ),
              ],
              fromFolderProviderId: await folderId('archive'),
              toFolderProviderId: inbox,
            });
      expect(statuses(await ctx.adapter.applyChanges([back]))).toEqual(['ok']);
      expect((await inspect(id))?.folderProviderIds).toContain(inbox);
    });

    it('trashes and restores', async () => {
      const inbox = await ctx.driver.inboxId();
      const trash = await folderId('trash');
      const id = await ctx.driver.addMessage(message(1));
      const target = await pin(
        find(await listed(), id),
        options.model === 'folders' ? inbox : undefined,
      );
      const trashed =
        options.model === 'labels'
          ? op({ kind: 'trash', targets: [target] })
          : op({
              kind: 'move',
              targets: [target],
              fromFolderProviderId: inbox,
              toFolderProviderId: trash,
            });
      expect(statuses(await ctx.adapter.applyChanges([trashed]))).toEqual(['ok']);
      const state = await inspect(id);
      expect(state?.folderProviderIds).toContain(trash);
      expect(state?.folderProviderIds).not.toContain(inbox);

      const restored =
        options.model === 'labels'
          ? op({ kind: 'untrash', targets: [target] })
          : op({
              kind: 'move',
              targets: [await pin(find(await listed(trash), id), trash)],
              fromFolderProviderId: trash,
              toFolderProviderId: inbox,
            });
      expect(statuses(await ctx.adapter.applyChanges([restored]))).toEqual(['ok']);
      expect((await inspect(id))?.folderProviderIds).not.toContain(trash);
    });

    it.skipIf(options.model !== 'labels')('adds and removes labels', async () => {
      const label = await ctx.driver.createFolder('Projects');
      const id = await ctx.driver.addMessage(message(1));
      const target = await pin(find(await listed(), id));
      await ctx.adapter.applyChanges([
        op({ kind: 'add_labels', targets: [target], labelProviderIds: [label] }),
      ]);
      expect((await inspect(id))?.folderProviderIds).toContain(label);
      await ctx.adapter.applyChanges([
        op({ kind: 'remove_labels', targets: [target], labelProviderIds: [label] }),
      ]);
      expect((await inspect(id))?.folderProviderIds).not.toContain(label);
    });

    it('reports a message deleted at the provider as gone', async () => {
      const id = await ctx.driver.addMessage(message(1));
      const target = await pin(find(await listed(), id));
      await ctx.driver.remove(id);
      const results = await ctx.adapter.applyChanges([
        op({ kind: 'set_flags', targets: [target], starred: true }),
      ]);
      expect(statuses(results)).toEqual(['gone']);
      expect(await ctx.adapter.getWriteState([target])).toEqual([]);
    });

    it('reads write state and sees its own write echoed by sync', async () => {
      const folder = options.model === 'folders' ? await ctx.driver.inboxId() : undefined;
      const id = await ctx.driver.addMessage(message(1));
      const target = await pin(find(await listed(), id), folder);
      const cursor = await ctx.adapter.getStartCursor(folder);
      await ctx.adapter.applyChanges([op({ kind: 'set_flags', targets: [target], unread: false })]);

      const [state] = await ctx.adapter.getWriteState([target]);
      expect(state).toMatchObject({ providerMessageId: id, flags: { unread: false } });
      expect(state?.placementsComplete).toBe(options.model === 'labels');
      expect(state?.placements.map((p) => p.folderProviderId)).toContain(
        await ctx.driver.inboxId(),
      );

      const round = await collectChanges(ctx.adapter, cursor, folder);
      const change = touched(round.changes, id).at(-1);
      const unread =
        change?.type === 'upsert'
          ? change.message.unread
          : change && 'unread' in change
            ? change.unread
            : undefined;
      expect(unread).toBe(false);
    });
  });
}

const recipient = { name: 'Bob', email: 'bob@example.test' };
const hidden = { name: 'Carol', email: 'carol@example.test' };

/** Bytes that are the same on every run (and compress badly, like real attachments). */
function filler(size: number, seed = 7): Uint8Array {
  const bytes = new Uint8Array(size);
  let state = seed;
  for (let i = 0; i < size; i += 1) {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    bytes[i] = state & 0xff;
  }
  return bytes;
}

/** A 1x1 transparent PNG. */
const PIXEL_PNG = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  ),
  (char) => char.charCodeAt(0),
);

let composeCount = 0;

/**
 * Compose cases, shared by every adapter that implements drafts and sending: draft create,
 * replace and delete; sending new mail, replies and forwards with threading; small and large
 * attachments; inline images; Bcc absent from the delivered copy and present in Sent; `findSent`
 * for each outcome; the size-limit refusal.
 */
export function runAdapterComposeConformance(
  name: string,
  setup: () => Promise<ConformanceSetup>,
  options: ConformanceOptions,
): void {
  const compose = options.compose;
  describe.skipIf(!compose)(`${name} adapter compose conformance`, () => {
    let ctx: ConformanceSetup;

    beforeEach(async () => {
      await ctx?.teardown();
      ctx = await setup();
      await ctx.driver.reset();
    });
    afterAll(async () => {
      await ctx?.teardown();
    });

    const from = { name: 'Test User', email: options.address };
    const input = (extra: Partial<ComposeInput> = {}): ComposeInput => {
      composeCount += 1;
      return {
        kind: 'new',
        rfcMessageId: `<compose.${composeCount}.${Date.now().toString(36)}@cophrase.test>`,
        from,
        to: [recipient],
        cc: [],
        bcc: [],
        subject: `Compose ${composeCount}`,
        html: `<p>Hello <b>${composeCount}</b></p>`,
        text: `Hello ${composeCount}`,
        inReplyTo: null,
        references: [],
        parent: null,
        attachments: [],
        ...extra,
      };
    };
    const outgoing = async (value: ComposeInput) => compose!.outgoing(value);
    const method = <K extends keyof MailAdapter>(key: K): NonNullable<MailAdapter[K]> => {
      const fn = ctx.adapter[key];
      expect(typeof fn, `compose cases need adapter.${String(key)}`).toBe('function');
      return (fn as (...args: unknown[]) => unknown).bind(ctx.adapter) as NonNullable<
        MailAdapter[K]
      >;
    };
    const driver = <K extends keyof ScenarioDriver>(key: K): NonNullable<ScenarioDriver[K]> => {
      const fn = ctx.driver[key];
      expect(typeof fn, `compose cases need driver.${String(key)}`).toBe('function');
      return (fn as (...args: unknown[]) => unknown).bind(ctx.driver) as NonNullable<
        ScenarioDriver[K]
      >;
    };
    /** Sends as the product does: through the provider draft where the provider keeps drafts. */
    const sendMessage = async (value: ComposeInput): Promise<SendReceipt> => {
      const message = await outgoing(value);
      if (!compose!.providerDrafts) return method('send')(message);
      const { ref } = await method('saveDraft')(message);
      return method('send')(message, { draft: ref });
    };
    const sentMessage = async (receipt: SendReceipt): Promise<ProviderMessage> => {
      const [message] = await ctx.adapter.getMessages([receipt.providerMessageId]);
      expect(message, 'the sent message is readable').toBeDefined();
      return message!;
    };

    it.skipIf(!compose?.providerDrafts)('creates, replaces and deletes a draft', async () => {
      const first = input({ subject: 'Draft v1' });
      const saved = await method('saveDraft')(await outgoing(first));
      expect(await method('getDraft')(saved.ref)).toMatchObject({ version: saved.version });
      expect(await driver('drafts')()).toEqual([expect.objectContaining({ subject: 'Draft v1' })]);

      const replaced = await method('saveDraft')(
        await outgoing({ ...first, subject: 'Draft v2' }),
        saved.ref,
      );
      expect(replaced.version).not.toBe(saved.version);
      expect(await method('getDraft')(replaced.ref)).toMatchObject({ version: replaced.version });
      // Exactly one visible draft after a replace, carrying the new content.
      expect(await driver('drafts')()).toEqual([expect.objectContaining({ subject: 'Draft v2' })]);

      await method('deleteDraft')(replaced.ref);
      expect(await method('getDraft')(replaced.ref)).toBeNull();
      expect(await driver('drafts')()).toEqual([]);
      // Deleting again is harmless.
      await method('deleteDraft')(replaced.ref);
    });

    it.skipIf(!compose?.listsDrafts)('lists drafts with their current message, paged', async () => {
      const saved = [];
      for (let n = 0; n < 3; n += 1) {
        saved.push(await method('saveDraft')(await outgoing(input({ subject: `Listed ${n}` }))));
      }
      // A replace changes the draft's message; the list reports the current one.
      saved[0] = await method('saveDraft')(
        await outgoing(input({ subject: 'Listed 0 again' })),
        saved[0]!.ref,
      );
      const listed: Array<{ messageId: string }> = [];
      let token: string | undefined;
      for (let page = 0; page < 20; page += 1) {
        const result = await method('listDrafts')(token);
        listed.push(...result.drafts);
        if (!result.nextPageToken) break;
        token = result.nextPageToken;
      }
      // Gmail's draft version is its current message ID.
      expect(listed.map((entry) => entry.messageId).sort()).toEqual(
        saved.map((entry) => entry.version).sort(),
      );
    });

    it('sends new mail with one Sent copy and no draft left', async () => {
      const value = input({ subject: 'Fresh mail' });
      const receipt = await sendMessage(value);
      expect(receipt.providerMessageId).toBeTruthy();
      expect(receipt.sentAt).toBeInstanceOf(Date);
      expect(await driver('sentCopies')(receipt.rfcMessageId ?? value.rfcMessageId)).toHaveLength(
        1,
      );
      expect(await driver('delivered')(receipt.rfcMessageId ?? value.rfcMessageId)).toMatchObject({
        to: [recipient.email],
      });
      if (compose?.providerDrafts) expect(await driver('drafts')()).toEqual([]);
    });

    it('threads a reply and a forward with the parent', async () => {
      const rootId = '<root.compose@example.test>';
      const parentId = await ctx.driver.addMessage({
        from: recipient,
        to: [from],
        subject: 'Plans',
        date: new Date(Date.UTC(2026, 0, 2)),
        text: 'Shall we?',
        messageId: rootId,
      });
      const [parent] = await ctx.adapter.getMessages([parentId]);
      expect(parent).toBeDefined();
      const ref = {
        providerMessageId: parent!.providerMessageId,
        providerThreadId: parent!.providerThreadId,
      };

      const reply = await sendMessage(
        input({
          kind: 'reply',
          subject: 'Re: Plans',
          inReplyTo: rootId,
          references: [rootId],
          parent: ref,
        }),
      );
      expect(reply.providerThreadId).toBe(parent!.providerThreadId);
      const stored = await sentMessage(reply);
      expect(stored.inReplyTo).toBe(rootId);

      const forward = await sendMessage(
        input({
          kind: 'forward',
          to: [hidden],
          subject: 'Fwd: Plans',
          inReplyTo: rootId,
          references: [rootId],
          parent: ref,
          attachments: [
            {
              filename: 'notes.txt',
              mimeType: 'text/plain',
              inline: false,
              contentId: null,
              content: new TextEncoder().encode('forwarded notes'),
            },
          ],
        }),
      );
      const forwarded = await sentMessage(forward);
      expect(forwarded.attachments).toEqual([
        expect.objectContaining({ filename: 'notes.txt', inline: false }),
      ]);
      const bytes = await ctx.adapter.getAttachment(
        forwarded.providerMessageId,
        forwarded.attachments[0]!,
      );
      expect(new TextDecoder().decode(bytes)).toBe('forwarded notes');
    });

    it('sends small and large attachments and inline images', async () => {
      const large = filler(6 * 1024 * 1024);
      const receipt = await sendMessage(
        input({
          html: '<p>See <img src="cid:pixel@cophrase.test" alt=""></p>',
          attachments: [
            {
              filename: 'small.bin',
              mimeType: 'application/octet-stream',
              inline: false,
              contentId: null,
              content: filler(10_000, 3),
            },
            {
              filename: 'large.bin',
              mimeType: 'application/octet-stream',
              inline: false,
              contentId: null,
              content: large,
            },
            {
              filename: 'pixel.png',
              mimeType: 'image/png',
              inline: true,
              contentId: 'pixel@cophrase.test',
              content: PIXEL_PNG,
            },
          ],
        }),
      );
      const sent = await sentMessage(receipt);
      const byName = new Map(sent.attachments.map((a) => [a.filename, a]));
      expect(byName.get('small.bin')?.size).toBe(10_000);
      expect(byName.get('pixel.png')).toMatchObject({
        inline: true,
        contentId: 'pixel@cophrase.test',
      });
      const bytes = await ctx.adapter.getAttachment(
        sent.providerMessageId,
        byName.get('large.bin')!,
      );
      expect(bytes.byteLength).toBe(large.byteLength);
      expect(bytes.subarray(0, 64)).toEqual(large.subarray(0, 64));
    });

    it('keeps Bcc out of the delivered copy and in the Sent copy', async () => {
      const value = input({ bcc: [hidden] });
      const receipt = await sendMessage(value);
      const id = receipt.rfcMessageId ?? value.rfcMessageId;
      const delivered = await driver('delivered')(id);
      expect(delivered?.bccHeader).toBe(false);
      expect(delivered?.envelope).toContain(hidden.email);
      const copies = await driver('sentCopies')(id);
      expect(copies).toHaveLength(1);
      expect(copies[0]!.bcc).toContain(hidden.email);
    });

    it('finds the outcome of a send: not sent, sent, unknown', async () => {
      const value = input({ subject: 'Recover me' });
      const message = await outgoing(value);
      let draft: ProviderDraftRef | undefined;
      if (compose?.providerDrafts) {
        draft = (await method('saveDraft')(message)).ref;
        expect(await method('findSent')({ rfcMessageId: value.rfcMessageId, draft })).toBe(
          'not_sent',
        );
      }
      const receipt = await method('send')(message, draft ? { draft } : {});
      const found = await method('findSent')({
        rfcMessageId: value.rfcMessageId,
        ...(draft ? { draft } : {}),
      });
      expect(found).toMatchObject({ providerMessageId: receipt.providerMessageId });

      // Never sent and no draft left (discarded elsewhere): never read as sent.
      const lost = input({ subject: 'Lost' });
      let lostDraft: ProviderDraftRef | undefined;
      if (compose?.providerDrafts) {
        lostDraft = (await method('saveDraft')(await outgoing(lost))).ref;
        await driver('discardDraftElsewhere')(lost.rfcMessageId);
      }
      expect(
        await method('findSent')({
          rfcMessageId: lost.rfcMessageId,
          ...(lostDraft ? { draft: lostDraft } : {}),
        }),
      ).toBe('unknown');
    });

    it('refuses a message over the size limit permanently', async () => {
      await driver('setMaxMessageBytes')(256 * 1024);
      const refused = sendMessage(
        input({
          attachments: [
            {
              filename: 'big.bin',
              mimeType: 'application/octet-stream',
              inline: false,
              contentId: null,
              content: filler(512 * 1024),
            },
          ],
        }),
      );
      await expect(refused).rejects.toBeInstanceOf(SendRefusedError);
      await expect(refused).rejects.toMatchObject({ reason: 'too_large' });
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Contact photos (`listContactPhotos`, `getContactPhoto`, `getOwnPhoto`).

/** A photo a scenario serves: a test image, Google's placeholder, or none. */
export type ScenarioPhoto = TestPhotoKind | 'placeholder' | null;

/** Manipulates the provider's contacts, directory and profile photo behind the adapter's back. */
export interface PhotoScenarioDriver {
  reset(): Promise<void>;
  /** Adds a person to a source; returns the entry `id` the adapter reports for it. */
  addPerson(input: {
    source: ContactPhotoEntry['source'];
    addresses: string[];
    photo: ScenarioPhoto;
  }): Promise<string>;
  /** Changes a contact's photo (`source: 'contact'` entries). */
  setPhoto(id: string, photo: ScenarioPhoto): Promise<void>;
  /** Deletes a contact (`source: 'contact'` entries). */
  removePerson(id: string): Promise<void>;
  setOwnPhoto(photo: ScenarioPhoto): Promise<void>;
  /** Every outstanding sync cursor becomes invalid (Google token expiry, Graph 410). */
  expireCursors(): Promise<void>;
  /** The next `count` provider requests answer 429 with `Retry-After`. */
  throttle(count: number, retryAfterSeconds: number): Promise<void>;
}

export interface PhotoConformanceSetup {
  adapter: MailAdapter;
  driver: PhotoScenarioDriver;
  teardown(): Promise<void>;
}

export interface PhotoConformanceOptions {
  /** Sources the account has (a personal Graph account: contacts only). */
  sources: ReadonlyArray<ContactPhotoEntry['source']>;
  /** The adapter's contacts page size, so the suite can make a listing span pages. */
  pageSize: number;
}

/** A photo reference with a non-empty locator and version. */
function expectRef(photo: ContactPhotoRef | null | undefined): void {
  expect(typeof photo?.ref).toBe('string');
  expect(typeof photo?.version).toBe('string');
  expect(photo!.ref.length * photo!.version.length).toBeGreaterThan(0);
}

async function listAll(
  adapter: MailAdapter,
  cursor: string | null,
): Promise<{ entries: ContactPhotoEntry[]; syncCursor: string; pages: number }> {
  const entries: ContactPhotoEntry[] = [];
  let pages = 0;
  let current = cursor;
  for (;;) {
    const page = await adapter.listContactPhotos!(current);
    pages += 1;
    entries.push(...page.entries);
    if (page.nextCursor === null) {
      expect(page.syncCursor).toEqual(expect.any(String));
      return { entries, syncCursor: page.syncCursor!, pages };
    }
    expect(page.syncCursor).toBeNull();
    current = page.nextCursor;
    expect(pages).toBeLessThan(500);
  }
}

export function runAdapterPhotoConformance(
  name: string,
  setup: () => Promise<PhotoConformanceSetup>,
  options: PhotoConformanceOptions,
): void {
  describe(`${name} adapter contact photo conformance`, () => {
    let ctx: PhotoConformanceSetup;
    const add = (photo: ScenarioPhoto, source: ContactPhotoEntry['source'] = 'contact', n = 0) =>
      ctx.driver.addPerson({
        source,
        addresses: [`${source.replace('_', '-')}-${n}@Example.test`],
        photo,
      });
    const byId = (entries: ContactPhotoEntry[]) => new Map(entries.map((e) => [e.id, e]));

    beforeEach(async () => {
      await ctx?.teardown();
      ctx = await setup();
      await ctx.driver.reset();
    });
    afterAll(async () => {
      await ctx?.teardown();
    });

    it('lists every source in full across pages, real photos only', async () => {
      const expected = new Set<string>();
      for (let n = 0; n < options.pageSize + 2; n += 1) {
        expected.add(await add('png', 'contact', n));
      }
      for (const source of options.sources.filter((s) => s !== 'contact')) {
        expected.add(await add('jpeg', source, 1));
        await add('placeholder', source, 2);
      }
      const placeholder = await add('placeholder', 'contact', 900);
      const none = await add(null, 'contact', 901);

      const { entries, pages } = await listAll(ctx.adapter, null);
      expect(pages).toBeGreaterThan(1);
      expect(new Set(entries.map((e) => e.id))).toEqual(expected);
      expect(entries.map((e) => e.id)).not.toContain(placeholder);
      expect(entries.map((e) => e.id)).not.toContain(none);
      for (const entry of entries) {
        expectRef(entry.photo);
        expect(entry.addresses).toEqual([entry.addresses[0]!.toLowerCase()]);
        expect(options.sources).toContain(entry.source);
      }
    });

    it('a changes listing reports new, changed, removed and deleted photos only', async () => {
      const kept = await add('png', 'contact', 1);
      const changed = await add('png', 'contact', 2);
      const unphotographed = await add('png', 'contact', 3);
      const deleted = await add('png', 'contact', 4);
      const full = await listAll(ctx.adapter, null);
      const before = byId(full.entries);

      const added = await add('jpeg', 'contact', 5);
      await ctx.driver.setPhoto(changed, 'jpeg');
      await ctx.driver.setPhoto(unphotographed, null);
      await ctx.driver.removePerson(deleted);

      const changes = await listAll(ctx.adapter, full.syncCursor);
      const seen = byId(changes.entries);
      expect(seen.has(kept)).toBe(false);
      expectRef(seen.get(added)?.photo);
      expectRef(seen.get(changed)?.photo);
      expect(seen.get(changed)?.photo?.version).not.toBe(before.get(changed)?.photo?.version);
      expect(seen.get(unphotographed)).toMatchObject({ photo: null });
      expect(seen.get(deleted)).toMatchObject({ photo: null, addresses: [] });

      // The next changes listing starts after these.
      const quiet = await listAll(ctx.adapter, changes.syncCursor);
      expect(quiet.entries.filter((e) => e.source === 'contact')).toEqual([]);
    });

    it('an expired or unreadable sync cursor throws cursor_expired', async () => {
      await add('png');
      const { syncCursor } = await listAll(ctx.adapter, null);
      await ctx.driver.expireCursors();
      await expect(ctx.adapter.listContactPhotos!(syncCursor)).rejects.toMatchObject({
        code: 'cursor_expired',
      });
      await expect(ctx.adapter.listContactPhotos!('not-a-cursor')).rejects.toMatchObject({
        code: 'cursor_expired',
      });
    });

    it('surfaces throttling at once as rate_limited with Retry-After', async () => {
      await add('png');
      await ctx.driver.throttle(1, 3);
      await expect(ctx.adapter.listContactPhotos!(null)).rejects.toMatchObject({
        code: 'rate_limited',
        retryAfterMs: 3000,
      });
      // The same call succeeds once the provider lets it.
      expect((await listAll(ctx.adapter, null)).entries).toHaveLength(1);
    });

    it('returns sniffed photo bytes and refuses oversize, animated and non-images', async () => {
      const kinds = ['png', 'jpeg', 'gif', 'webp'] as const;
      const refused = ['oversize', 'not_image', 'animated_gif', 'animated_png'] as const;
      const ids = new Map<string, string>();
      for (const [n, kind] of [...kinds, ...refused].entries()) {
        ids.set(kind, await add(kind, 'contact', n));
      }
      const entries = byId((await listAll(ctx.adapter, null)).entries);
      for (const kind of kinds) {
        const photo = await ctx.adapter.getContactPhoto!(entries.get(ids.get(kind))!.photo!);
        expect(photo?.mimeType).toBe(`image/${kind}`);
        expect(photo!.bytes.byteLength).toBeLessThanOrEqual(256 * 1024);
      }
      for (const kind of refused) {
        expect(await ctx.adapter.getContactPhoto!(entries.get(ids.get(kind))!.photo!)).toBeNull();
      }
    });

    it('a deleted photo answers null', async () => {
      const id = await add('png');
      const entry = byId((await listAll(ctx.adapter, null)).entries).get(id)!;
      await ctx.driver.setPhoto(id, null);
      expect(await ctx.adapter.getContactPhoto!(entry.photo!)).toBeNull();
    });

    it("returns the owner's own photo, and null for none or a placeholder", async () => {
      await ctx.driver.setOwnPhoto(null);
      expect(await ctx.adapter.getOwnPhoto!()).toBeNull();
      await ctx.driver.setOwnPhoto('placeholder');
      expect(await ctx.adapter.getOwnPhoto!()).toBeNull();
      await ctx.driver.setOwnPhoto('png');
      const own = await ctx.adapter.getOwnPhoto!();
      expectRef(own);
      expect((await ctx.adapter.getContactPhoto!(own!))?.mimeType).toBe('image/png');
    });
  });
}
