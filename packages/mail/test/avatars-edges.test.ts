// SPDX-License-Identifier: AGPL-3.0-only

// Edge cases of the avatar pipeline: the photo index per entry, brand evidence that moves on,
// unlinking and account removal, retirement and caps, switch changes (key types, the settings
// trigger, the chip route and image route reading current settings), throttling inside a batch,
// resumed listings, blob collection of replaced photos, the feed's per-user scope, a chip
// request racing the job. Fakes only, never the network.
import type { PublicAvatarKey, PublicAvatarLookupResponse } from '@cophrase/contracts';
import {
  blobs as blobsTable,
  jobs,
  trustedScope,
  userSettings,
  type DatabaseHandle,
  type LocalIdentity,
} from '@cophrase/db';
import { newId } from '@cophrase/ids';
import type {
  ContactPhotoBytes,
  ContactPhotoPage,
  ContactPhotoRef,
  ProviderMessage,
} from '@cophrase/mail-providers';
import { ProviderError } from '@cophrase/mail-providers';
import {
  BlobService,
  FilesystemBlobStore,
  collectBlobs,
  createPlatformModule,
} from '@cophrase/server';
import { and, eq, getTableName, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AVATAR_JOB_LIMITS, retireEntries, runAvatarJob } from '../src/avatars/job.ts';
import { AvatarFetchLimiter } from '../src/avatars/limiter.ts';
import { AVATARS_ACTOR } from '../src/avatars/map.ts';
import { pngBytes } from '../src/avatars/public/fixtures.ts';
import type { AvatarDeps, AvatarPhotoAdapter } from '../src/avatars/resolve.ts';
import { AVATAR_JOB_KIND, type PublicAvatarLookup } from '../src/avatars/source.ts';
import { ChangeBuffer } from '../src/change-buffer.ts';
import { mailLifecycle } from '../src/lifecycle.ts';
import { MAIL_TABLES } from '../src/lifecycle/tables.ts';
import { localOnlyTables } from '../src/local-only.ts';
import { mailModule } from '../src/module.ts';
import type { MailModuleOptions } from '../src/options.ts';
import { upsertFolders, upsertMessages, type MailboxRef } from '../src/repository.ts';
import {
  avatarAddresses,
  avatarMailboxState,
  avatarPhotoIndex,
  avatarUsers,
  avatarPhotoIndex as photoIndex,
  mailboxes,
  messages,
} from '../src/schema.ts';
import { afterMessagesStored } from '../src/senders/ingest.ts';
import { purgeMailbox } from '../src/sync/purge.ts';
import {
  DRIVERS,
  GMAIL_CAPABILITIES,
  GMAIL_FOLDERS,
  addMailbox,
  allChanges,
  colleagueIdentity,
  createMailApp,
  createMailDatabase,
  message,
  type MessageFixture,
} from './helpers.ts';

const DAY = 86_400_000;
const png = (n: number, size = 96, animated = false) => {
  const bytes = new Uint8Array(pngBytes(size, size, { animated }));
  bytes[bytes.length - 17] = n;
  return bytes;
};
const sha = (n: number) => n.toString(16).padStart(64, '0');

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`avatar edge cases on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let app: FastifyInstance;
    let identity: LocalIdentity;
    let gmail: MailboxRef;
    let root: string;
    let blobs: BlobService;
    let options: MailModuleOptions;
    let clock = Date.now() + DAY;
    const photos = new Map<string, ContactPhotoBytes>();
    let pages: Record<string, ContactPhotoPage> = {};
    const adapter = {
      listContactPhotos: vi.fn((cursor: string | null) =>
        Promise.resolve(
          pages[cursor ?? 'full'] ?? { entries: [], nextCursor: null, syncCursor: 'sync' },
        ),
      ),
      getContactPhoto: vi.fn((photo: ContactPhotoRef) =>
        Promise.resolve(photos.get(photo.ref) ?? null),
      ),
      getOwnPhoto: vi.fn(() => Promise.resolve<ContactPhotoRef | null>(null)),
    } satisfies AvatarPhotoAdapter;
    const answers = new Map<string, PublicAvatarLookupResponse>();
    const lookup = {
      lookup: vi.fn((key: PublicAvatarKey): Promise<PublicAvatarLookupResponse> =>
        Promise.resolve(answers.get(key) ?? { status: 'none' }),
      ),
      organizationalDomain: (domain: string) => domain.split('.').slice(-2).join('.'),
      isConsumerMailDomain: () => false,
      publicImageBase: '/v1/public/avatars/i/',
    } satisfies PublicAvatarLookup;
    const owner = (who: LocalIdentity = identity) => ({
      organizationId: trustedScope(who.organizationId),
      userId: who.userId,
    });
    const deps = (): AvatarDeps => ({
      db: handle.db,
      now: () => clock,
      adapters: () => Promise.resolve(adapter),
      blobs,
      lookup,
      limiter: new AvatarFetchLimiter(),
    });
    const run = async (fresh = true) => {
      if (fresh) {
        await handle.db.update(avatarAddresses).set({
          lastSeenAt: sql`greatest(${avatarAddresses.lastSeenAt}, ${new Date(clock - DAY)})`,
        });
      }
      return runAvatarJob(deps(), owner().organizationId);
    };

    beforeAll(async () => {
      root = await mkdtemp(join(tmpdir(), 'cophrase-avatars-edges-'));
      blobs = new BlobService({ store: new FilesystemBlobStore({ root }) });
      handle = await createMailDatabase(driver);
      options = {
        blobs,
        avatars: { public: lookup, adapters: () => Promise.resolve(adapter) },
        now: () => new Date(clock),
      };
      ({ app, identity } = await createMailApp(handle, options));
      gmail = await addMailbox(handle, identity, { address: 'me@example.test' });
      await handle.db
        .update(mailboxes)
        .set({ capabilities: { ...GMAIL_CAPABILITIES, contacts: true } })
        .where(eq(mailboxes.id, gmail.id));
      await handle.db.transaction((tx) => upsertFolders(tx, gmail, GMAIL_FOLDERS));
    });
    afterAll(async () => {
      await app?.close();
      await handle?.close();
      await rm(root, { recursive: true, force: true });
    });
    beforeEach(async () => {
      vi.clearAllMocks();
      adapter.listContactPhotos.mockImplementation((cursor: string | null) =>
        Promise.resolve(
          pages[cursor ?? 'full'] ?? { entries: [], nextCursor: null, syncCursor: 'sync' },
        ),
      );
      adapter.getContactPhoto.mockImplementation((photo: ContactPhotoRef) =>
        Promise.resolve(photos.get(photo.ref) ?? null),
      );
      lookup.lookup.mockImplementation((key: PublicAvatarKey) =>
        Promise.resolve(answers.get(key) ?? { status: 'none' }),
      );
      await handle.db
        .update(avatarMailboxState)
        .set({ backoffUntil: null })
        .where(eq(avatarMailboxState.mailboxId, gmail.id));
      await setPrivacy({ accountPhotos: true, gravatar: true, companyLogos: true });
    });

    async function setPrivacy(avatars: Record<string, boolean>, who: LocalIdentity = identity) {
      await handle.db
        .delete(userSettings)
        .where(
          and(
            eq(userSettings.organizationId, who.organizationId),
            eq(userSettings.userId, who.userId),
            eq(userSettings.key, 'privacy'),
          ),
        );
      await handle.db.insert(userSettings).values({
        organizationId: who.organizationId,
        userId: who.userId,
        key: 'privacy',
        value: { avatars: { upstream: 'service', ...avatars } },
      });
    }

    const from = (email: string, extra: MessageFixture = {}, spoofed = false) =>
      message({
        from: { name: email.split('@')[0], email },
        to: [{ email: 'me@example.test' }],
        internalDate: new Date(clock - 60_000),
        capturedHeaders: [
          {
            name: 'Authentication-Results',
            value: `mx.google.com; dmarc=${spoofed ? 'fail' : 'pass'} header.from=${email.split('@')[1]}`,
          },
        ],
        ...extra,
      });

    async function deliver(batch: ProviderMessage[], box: MailboxRef = gmail) {
      return handle.db.transaction(async (tx) => {
        const result = await upsertMessages(tx, box, batch, { incremental: true });
        await afterMessagesStored(tx, box, {
          messages: batch,
          messageIds: result.messageIds,
          insertedIds: result.insertedIds,
          incremental: true,
        });
        return result.messageIds;
      });
    }

    async function entry(key: string, who: LocalIdentity = identity) {
      const [row] = await handle.db
        .select()
        .from(avatarAddresses)
        .where(
          and(
            eq(avatarAddresses.organizationId, who.organizationId),
            eq(avatarAddresses.userId, who.userId),
            eq(avatarAddresses.key, key),
          ),
        );
      return row;
    }

    const indexRows = (address: string) =>
      handle.db
        .select()
        .from(avatarPhotoIndex)
        .where(
          and(eq(avatarPhotoIndex.mailboxId, gmail.id), eq(avatarPhotoIndex.address, address)),
        );

    /** Makes the index refresh due now. */
    const indexDue = () =>
      handle.db
        .update(avatarMailboxState)
        .set({ nextIndexAt: new Date(clock - 1), backoffUntil: null })
        .where(eq(avatarMailboxState.mailboxId, gmail.id));

    it('keeps index rows per entry: a removed contact leaves the directory photo, an address change drops the old one', async () => {
      await deliver([from('pat@corp.example')]);
      photos.set('dir-pat', { mimeType: 'image/png', bytes: png(1) });
      photos.set('c-pat', { mimeType: 'image/png', bytes: png(2) });
      pages = {
        full: {
          entries: [
            {
              id: 'directory:u1',
              addresses: ['pat@corp.example'],
              photo: { ref: 'dir-pat', version: 'd1' },
              source: 'directory',
            },
            {
              id: 'contact:c1',
              addresses: ['pat@corp.example', 'old@corp.example'],
              photo: { ref: 'c-pat', version: 'c1' },
              source: 'contact',
            },
          ],
          nextCursor: null,
          syncCursor: 's1',
        },
      };
      await run();
      expect((await indexRows('pat@corp.example')).map((row) => row.entryId).sort()).toEqual([
        'contact:c1',
        'directory:u1',
      ]);
      expect(await entry('pat@corp.example')).toMatchObject({ source: 'contact', visible: true });

      // The contact drops one address, then is deleted (a changes listing names it by id).
      pages.s1 = {
        entries: [
          {
            id: 'contact:c1',
            addresses: ['pat@corp.example'],
            photo: { ref: 'c-pat', version: 'c1' },
            source: 'contact',
          },
        ],
        nextCursor: null,
        syncCursor: 's2',
      };
      await indexDue();
      await run();
      expect(await indexRows('old@corp.example')).toHaveLength(0);
      pages.s2 = {
        entries: [{ id: 'contact:c1', addresses: [], photo: null, source: 'contact' }],
        nextCursor: null,
        syncCursor: 's3',
      };
      await indexDue();
      await run();
      expect((await indexRows('pat@corp.example')).map((row) => row.entryId)).toEqual([
        'directory:u1',
      ]);
      expect(await entry('pat@corp.example')).toMatchObject({
        source: 'directory',
        visible: true,
      });
    });

    it('refuses animated provider photos', async () => {
      await deliver([from('anim@corp.example')]);
      photos.set('anim', { mimeType: 'image/png', bytes: png(3, 96, true) });
      pages.s3 = {
        entries: [
          {
            id: 'contact:anim',
            addresses: ['anim@corp.example'],
            photo: { ref: 'anim', version: 'a1' },
            source: 'contact',
          },
        ],
        nextCursor: null,
        syncCursor: 's4',
      };
      await indexDue();
      await run();
      expect(adapter.getContactPhoto).toHaveBeenCalledWith({ ref: 'anim', version: 'a1' });
      expect(await entry('anim@corp.example')).toMatchObject({ visible: false });
    });

    it('backs a throttled provider off within the batch, then resumes a listing at its page', async () => {
      await deliver([from('t1@corp.example'), from('t2@corp.example'), from('t3@corp.example')]);
      for (const n of [1, 2, 3]) photos.set(`t${n}`, { mimeType: 'image/png', bytes: png(10 + n) });
      pages.s4 = {
        entries: [1, 2, 3].map((n) => ({
          id: `contact:t${n}`,
          addresses: [`t${n}@corp.example`],
          photo: { ref: `t${n}`, version: 'v' },
          source: 'contact' as const,
        })),
        nextCursor: 'page-2',
        syncCursor: null,
      };
      pages['page-2'] = { entries: [], nextCursor: null, syncCursor: 's5' };
      // Page 2 is throttled once: the next run asks for page 2 again, not the whole listing.
      adapter.listContactPhotos.mockImplementation((cursor: string | null) =>
        cursor === 'page-2' && adapter.listContactPhotos.mock.calls.length === 2
          ? Promise.reject(new ProviderError('rate_limited', 'slow', 60_000))
          : Promise.resolve(pages[cursor ?? 'full']!),
      );
      let calls = 0;
      adapter.getContactPhoto.mockImplementation(() => {
        calls += 1;
        return Promise.reject(new ProviderError('rate_limited', 'slow', 60_000));
      });
      await indexDue();
      await run();
      expect(adapter.listContactPhotos.mock.calls.map((call) => call[0])).toEqual(['s4', 'page-2']);
      clock += 61_000;
      await run();
      expect(adapter.listContactPhotos.mock.calls.map((call) => call[0])).toEqual([
        's4',
        'page-2',
        'page-2',
      ]);
      // Throttled photo fetches: the rest of the batch waited instead of asking again.
      expect(calls).toBe(1);
      for (const n of [1, 2, 3]) {
        expect(await entry(`t${n}@corp.example`)).toMatchObject({ status: 'pending' });
      }
      adapter.listContactPhotos.mockImplementation((cursor: string | null) =>
        Promise.resolve(
          pages[cursor ?? 'full'] ?? { entries: [], nextCursor: null, syncCursor: 'sync' },
        ),
      );
      adapter.getContactPhoto.mockImplementation((photo: ContactPhotoRef) =>
        Promise.resolve(photos.get(photo.ref) ?? null),
      );
    });

    it('keeps a logo when its remembered message goes, and asks again on new authenticated mail', async () => {
      answers.set('domain:shop.example', {
        status: 'found',
        image: sha(5),
        url: `https://img.example.test/${sha(5)}`,
        kind: 'brand',
        mimeType: 'image/png',
        domainAge: 'established',
      });
      const ids = await deliver([
        from('a@shop.example', { internalDate: new Date(clock - 120_000) }),
        from('b@shop.example', { internalDate: new Date(clock - 60_000) }),
      ]);
      await run();
      const first = (await entry('shop.example'))!;
      expect(first).toMatchObject({ kind: 'brand', visible: true });
      // The newest one is deleted: the older authenticated message keeps the logo.
      await handle.db
        .update(messages)
        .set({ deletedAt: new Date() })
        .where(eq(messages.id, first.authMessageId!));
      await handle.db
        .update(avatarAddresses)
        .set({ nextCheckAt: new Date(clock - 1) })
        .where(eq(avatarAddresses.id, first.id));
      await run();
      const kept = (await entry('shop.example'))!;
      expect(kept).toMatchObject({ kind: 'brand', visible: true });
      expect(kept.authMessageId).not.toBe(first.authMessageId);
      // None left: no logo, and the entry waits for new authenticated mail.
      await handle.db
        .update(messages)
        .set({ deletedAt: new Date() })
        .where(
          sql`${messages.id} in (${sql.join(
            [...ids.values()].map((id) => sql`${id}`),
            sql`, `,
          )})`,
        );
      await handle.db
        .update(avatarAddresses)
        .set({ nextCheckAt: new Date(clock - 1) })
        .where(eq(avatarAddresses.id, first.id));
      await run();
      expect(await entry('shop.example')).toMatchObject({
        status: 'none',
        visible: false,
        authMessageId: null,
      });
      await deliver([from('c@shop.example', { internalDate: new Date(clock) })]);
      const due = (await entry('shop.example'))!;
      expect(due.nextCheckAt.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
      await run();
      expect(await entry('shop.example')).toMatchObject({ kind: 'brand', visible: true });
    });

    it('keeps the miss back-off through errors and pending answers', async () => {
      await deliver([from('miss@nobody.example')]);
      const key = await gravatar('miss@nobody.example');
      const answer = (value: PublicAvatarLookupResponse | Error) =>
        lookup.lookup.mockImplementation((asked: PublicAvatarKey) =>
          asked === key
            ? value instanceof Error
              ? Promise.reject(value)
              : Promise.resolve(value)
            : Promise.resolve(answers.get(asked) ?? { status: 'none' }),
        );
      const step = async () => {
        await run();
        const row = (await entry('miss@nobody.example'))!;
        const delay = row.nextCheckAt.getTime() - clock;
        clock = row.nextCheckAt.getTime();
        return delay;
      };
      answer({ status: 'none' });
      expect(await step()).toBe(7 * DAY);
      answer(new ProviderError('network', 'down'));
      expect(await step()).toBe(10 * 60_000);
      answer({ status: 'pending', retryAfterSeconds: 30 });
      expect(await step()).toBe(30_000);
      answer({ status: 'none' });
      expect(await step()).toBe(14 * DAY);
      lookup.lookup.mockImplementation((asked: PublicAvatarKey) =>
        Promise.resolve(answers.get(asked) ?? { status: 'none' }),
      );
    });

    it('turning a switch on re-resolves only the keys it governs', async () => {
      await setPrivacy({ accountPhotos: true, gravatar: true, companyLogos: false });
      await run();
      // A domain arriving while logos are off is never asked.
      await deliver([from('x@newbrand.example')]);
      await run();
      expect(await entry('newbrand.example')).toMatchObject({ checkedSwitches: [] });
      const far = new Date(clock + 20 * DAY);
      await handle.db
        .update(avatarAddresses)
        .set({ nextCheckAt: far })
        .where(eq(avatarAddresses.userId, identity.userId));
      await setPrivacy({ accountPhotos: true, gravatar: true, companyLogos: true });
      lookup.lookup.mockClear();
      await run();
      const rows = await handle.db
        .select({ key: avatarAddresses.key, next: avatarAddresses.nextCheckAt })
        .from(avatarAddresses)
        .where(eq(avatarAddresses.userId, identity.userId));
      for (const row of rows) {
        // Addresses were not asked again; domains were (and moved past `far` or resolved).
        if (row.key.includes('@')) expect(row.next.getTime()).toBe(far.getTime());
      }
      expect(lookup.lookup.mock.calls.map((call) => call[0])).toContain('domain:newbrand.example');
      expect(lookup.lookup.mock.calls.every((call) => call[0].startsWith('domain:'))).toBe(true);
    });

    it('a privacy write makes the queued avatar job due at once', async () => {
      const id = newId('job');
      await handle.db.insert(jobs).values({
        id,
        kind: AVATAR_JOB_KIND,
        organizationId: identity.organizationId,
        payload: { organizationId: identity.organizationId },
        runAt: new Date(Date.now() + 10 * 60_000),
      });
      await setPrivacy({ accountPhotos: false, gravatar: true, companyLogos: true });
      const [job] = await handle.db.select().from(jobs).where(eq(jobs.id, id));
      expect(job!.runAt.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
      await handle.db.delete(jobs).where(eq(jobs.id, id));
    });

    it('routes read the current switches, before the job has run', async () => {
      const pat = (await entry('pat@corp.example'))!;
      expect(pat.visible).toBe(true);
      const image = `${pat.id}.${pat.imageSha256!.slice(0, 16)}`;
      expect(
        (await app.inject({ method: 'GET', url: `/v1/mail/avatars/image/${image}` })).statusCode,
      ).toBe(200);
      await setPrivacy({ accountPhotos: false, gravatar: true, companyLogos: true });
      expect(
        (await app.inject({ method: 'GET', url: `/v1/mail/avatars/image/${image}` })).statusCode,
      ).toBe(404);
      expect(
        (await app.inject({ method: 'GET', url: `/v1/mail/avatars/pat%40corp.example` }))
          .statusCode,
      ).toBe(404);
    });

    it("never puts a user's entries in a colleague's feed", async () => {
      const colleague = await colleagueIdentity(handle, identity.organizationId);
      const other = await createMailApp(handle, options, colleague);
      try {
        const feed = await allChanges(other.app);
        expect(feed.filter((change) => change.entity === 'avatar')).toEqual([]);
        expect((await allChanges(app)).some((change) => change.entity === 'avatar')).toBe(true);
      } finally {
        await other.app.close();
      }
    });

    it('a chip request racing the job leaves one consistent entry', async () => {
      answers.set(await gravatar('race@corp.example'), {
        status: 'found',
        image: sha(7),
        url: `https://img.example.test/${sha(7)}`,
        kind: 'gravatar',
        mimeType: 'image/png',
      });
      await deliver([from('race@corp.example')]);
      const [chip] = await Promise.all([
        app.inject({ method: 'GET', url: '/v1/mail/avatars/race%40corp.example' }),
        run(),
      ]);
      expect([200, 404]).toContain(chip.statusCode);
      const rows = await handle.db
        .select()
        .from(avatarAddresses)
        .where(
          and(
            eq(avatarAddresses.userId, identity.userId),
            eq(avatarAddresses.key, 'race@corp.example'),
          ),
        );
      expect(rows).toHaveLength(1);
      await run();
      expect(await entry('race@corp.example')).toMatchObject({
        kind: 'public',
        imageSha256: sha(7),
        visible: true,
      });
    });

    it('collects a dropped photo, but not while another user references the same bytes', async () => {
      const colleague = await colleagueIdentity(handle, identity.organizationId);
      const box = await addMailbox(handle, colleague, { address: 'col@example.test' });
      await handle.db
        .update(mailboxes)
        .set({ capabilities: { ...GMAIL_CAPABILITIES, contacts: true } })
        .where(eq(mailboxes.id, box.id));
      await handle.db.transaction((tx) => upsertFolders(tx, box, GMAIL_FOLDERS));
      await setPrivacy({ accountPhotos: true, gravatar: false, companyLogos: false }, colleague);
      photos.set('shared', { mimeType: 'image/png', bytes: png(42) });
      const shared = {
        id: 'contact:shared',
        addresses: ['shared@corp.example'],
        photo: { ref: 'shared', version: 'x' },
        source: 'contact' as const,
      };
      pages = { full: { entries: [shared], nextCursor: null, syncCursor: 'sh1' } };
      await handle.db.delete(avatarMailboxState).where(eq(avatarMailboxState.mailboxId, gmail.id));
      await deliver([from('shared@corp.example')]);
      await deliver([from('shared@corp.example', { to: [{ email: 'col@example.test' }] })], box);
      await run();
      const mine = (await entry('shared@corp.example'))!;
      const theirs = (await entry('shared@corp.example', colleague))!;
      expect(mine.blobId).toBeTruthy();
      expect(theirs.blobId).toBe(mine.blobId);
      const modules = [createPlatformModule({ blobs }), mailModule];
      const collect = () => collectBlobs(handle.db, blobs, modules, { now: clock + 3 * DAY });
      const exists = async () =>
        (await handle.db.select().from(blobsTable).where(eq(blobsTable.id, mine.blobId!))).length;
      // The user's entry goes (the contact is deleted at the provider): still referenced.
      pages.sh1 = {
        entries: [{ id: 'contact:shared', addresses: [], photo: null, source: 'contact' }],
        nextCursor: null,
        syncCursor: 'sh2',
      };
      await indexDue();
      await run();
      expect(await entry('shared@corp.example')).toMatchObject({ blobId: null });
      await collect();
      expect(await exists()).toBe(1);
      // The colleague's goes too: collected.
      await handle.db.delete(avatarAddresses).where(eq(avatarAddresses.id, theirs.id));
      await collect();
      expect(await exists()).toBe(0);
    });

    it('unlinking a mailbox clears its photos at once', async () => {
      const box = await addMailbox(handle, identity, { address: 'second@example.test' });
      const pat = (await entry('pat@corp.example'))!;
      await handle.db
        .update(avatarAddresses)
        .set({ photoMailboxId: box.id })
        .where(eq(avatarAddresses.id, pat.id));
      await handle.db.update(mailboxes).set({ status: 'removing' }).where(eq(mailboxes.id, box.id));
      await purgeMailbox(handle.db, box.id, {
        credentials: { remove: () => Promise.resolve() } as never,
      });
      expect(await entry('pat@corp.example')).toMatchObject({
        visible: false,
        blobId: null,
        status: 'pending',
      });
      const deletes = (await allChanges(app)).filter(
        (change) =>
          change.entity === 'avatar' &&
          change.entityId === 'pat@corp.example' &&
          change.op === 'delete',
      );
      expect(deletes.length).toBeGreaterThan(0);
    });

    it('retires entries not seen for 90 days and caps each map', async () => {
      await deliver([from('recent@corp.example', { internalDate: new Date(clock) })]);
      clock += 91 * DAY;
      await deliver([from('fresh@corp.example', { internalDate: new Date(clock) })]);
      await run(false);
      expect(await entry('recent@corp.example')).toBeUndefined();
      expect(await entry('fresh@corp.example')).toBeDefined();
      const removed = await handle.db.transaction(async (tx) => {
        const changes = new ChangeBuffer(owner().organizationId, AVATARS_ACTOR);
        const count = await retireEntries(tx, changes, owner(), new Date(clock), {
          entriesPerUser: 1,
          retireAfterMs: AVATAR_JOB_LIMITS.retireAfterMs,
        });
        await changes.flush(tx);
        return count;
      });
      expect(removed).toBeGreaterThan(0);
      const left = await handle.db
        .select({ key: avatarAddresses.key })
        .from(avatarAddresses)
        .where(eq(avatarAddresses.userId, identity.userId));
      expect(left.map((row) => row.key)).toEqual(['fresh@corp.example']);
    });

    it('account removal deletes the map; backups leave it out', async () => {
      await mailLifecycle({}).purge!({
        db: handle.db,
        organizationId: owner().organizationId,
        userId: identity.userId,
        signal: new AbortController().signal,
      });
      const left = await handle.db
        .select()
        .from(avatarAddresses)
        .where(eq(avatarAddresses.userId, identity.userId));
      expect(left).toEqual([]);
      expect(
        await handle.db.select().from(avatarUsers).where(eq(avatarUsers.userId, identity.userId)),
      ).toEqual([]);
      const avatarTables = [avatarAddresses, photoIndex, avatarMailboxState, avatarUsers].map(
        (table) => getTableName(table),
      );
      const moved = MAIL_TABLES.map((spec) => getTableName(spec.table as never));
      const backedUp = localOnlyTables.map((table) => table.table);
      for (const name of avatarTables) {
        expect(moved).not.toContain(name);
        expect(backedUp).not.toContain(name);
      }
    });
  });
}

async function gravatar(address: string): Promise<PublicAvatarKey> {
  const { createHash } = await import('node:crypto');
  return `gravatar:${createHash('sha256').update(address.trim().toLowerCase()).digest('hex')}`;
}
