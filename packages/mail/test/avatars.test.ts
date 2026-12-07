// SPDX-License-Identifier: AGPL-3.0-only

// The avatar pipeline against a migrated database: ingest adds map entries and one job per
// workspace; the job resolves provider photos, Gravatar and logos (fakes for the provider and the
// lookup service, never the network) with the back-off schedule; the feed entity, the per-user
// image route and the composer-chip route; privacy switches; authentication flags on threads
// and messages.
import type {
  Avatar,
  CapabilitiesResponse,
  PublicAvatarKey,
  PublicAvatarLookupResponse,
  SnapshotResponse,
  ThreadDetail,
} from '@cophrase/contracts';
import {
  jobs,
  trustedScope,
  userSettings,
  type DatabaseHandle,
  type LocalIdentity,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type {
  ContactPhotoBytes,
  ContactPhotoPage,
  ContactPhotoRef,
  MailAdapter,
  ProviderMessage,
} from '@cophrase/mail-providers';
import { ProviderError } from '@cophrase/mail-providers';
import { loadServerConfig } from '@cophrase/config';
import {
  BlobService,
  FilesystemBlobStore,
  createPlatformModule,
  createServer,
  localServerIdentity,
} from '@cophrase/server';
import { and, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAvatarJob } from '../src/avatars/job.ts';
import { AvatarFetchLimiter } from '../src/avatars/limiter.ts';
import { parsePersonImageId } from '../src/avatars/map.ts';
import { pngBytes } from '../src/avatars/public/fixtures.ts';
import type { AvatarDeps, AvatarPhotoAdapter } from '../src/avatars/resolve.ts';
import { AVATAR_CSP } from '../src/avatars/routes.ts';
import { AVATAR_REFRESH, nextCheckDelay } from '../src/avatars/schedule.ts';
import { AVATAR_JOB_KIND, type PublicAvatarLookup } from '../src/avatars/source.ts';
import { recordSent } from '../src/contacts/record.ts';
import type { MailModuleOptions } from '../src/options.ts';
import { createMailModule } from '../src/module.ts';
import { upsertFolders, upsertMessages, type MailboxRef } from '../src/repository.ts';
import { avatarAddresses, mailboxes, messages } from '../src/schema.ts';
import type { CredentialProvider } from '../src/credentials.ts';
import { afterMessagesStored } from '../src/senders/ingest.ts';
import { instrument, type TokenBucket } from '../src/sync/index.ts';
import { rowsOf } from '../src/threads.ts';
import {
  DRIVERS,
  GMAIL_CAPABILITIES,
  GMAIL_FOLDERS,
  addMailbox,
  allChanges,
  colleagueIdentity,
  createMailApp,
  createMailDatabase,
  getJson,
  message,
  otherIdentity,
  type MessageFixture,
} from './helpers.ts';

const SELF = 'me@example.test';
const DAY = 86_400_000;
/** A PNG of `size` x `size` pixels whose payload carries `n` (distinct bytes per `n`). */
const png = (n: number, size = 96, animated = false) => {
  const bytes = new Uint8Array(pngBytes(size, size, { animated }));
  // The last byte of the IDAT payload (the IDAT CRC and the IEND chunk follow).
  bytes[bytes.length - 17] = n;
  return bytes;
};
const sha = (n: number) => n.toString(16).padStart(64, '0');

describe('avatar back-off schedule', () => {
  it('follows the back-off table', () => {
    expect(nextCheckDelay({ status: 'found' })).toBe(30 * DAY);
    expect([0, 1, 2, 3, 4].map((failures) => nextCheckDelay({ status: 'none', failures }))).toEqual(
      [7 * DAY, 14 * DAY, 28 * DAY, 56 * DAY, 60 * DAY],
    );
    expect(
      [0, 1, 2, 7, 8, 20].map((failures) => nextCheckDelay({ status: 'error', failures })),
    ).toEqual([10, 20, 40, 1280, 1440, 1440].map((minutes) => minutes * 60_000));
    expect(nextCheckDelay({ status: 'pending', retryAfterMs: 30_000 })).toBe(30_000);
  });
});

describe('avatar fetch limiter', () => {
  it('runs at most 4 at once and 1 per host', async () => {
    const limiter = new AvatarFetchLimiter();
    const perHost = new Map<string, number>();
    let worst = 0;
    const work = (host: string) =>
      limiter.run(host, async () => {
        perHost.set(host, (perHost.get(host) ?? 0) + 1);
        worst = Math.max(worst, perHost.get(host)!);
        await new Promise((resolve) => setTimeout(resolve, 5));
        perHost.set(host, perHost.get(host)! - 1);
      });
    await Promise.all(Array.from({ length: 30 }, (_, i) => work(`host-${i % 6}`)));
    expect(limiter.peak).toBe(4);
    expect(worst).toBe(1);
    expect(limiter.running).toBe(0);
  });
});

describe('instrumented adapters', () => {
  const options = (take: ReturnType<typeof vi.fn>) => ({
    mailboxId: 'mbx_01m76xr4pef6cs83fhz0fpeca2' as Id<'mbx'>,
    bucket: { take } as unknown as TokenBucket,
    credentials: {} as CredentialProvider,
    authKind: 'oauth' as const,
    signal: new AbortController().signal,
  });

  it('pass the photo methods through, a token per call and per listed Graph contact', async () => {
    const take = vi.fn((_tokens: number) => Promise.resolve());
    const page: ContactPhotoPage = {
      entries: [1, 2, 3].map((n) => ({
        id: `contact:${n}`,
        addresses: [`p${n}@example.test`],
        photo: { ref: `contact:${n}`, version: 'e' },
        source: 'contact' as const,
      })),
      nextCursor: null,
      syncCursor: 'delta',
    };
    const wrapped = instrument(
      {
        provider: 'microsoft',
        capabilities: {},
        listContactPhotos: () => Promise.resolve(page),
        getContactPhoto: () => Promise.resolve({ mimeType: 'image/png', bytes: png(1) }),
        getOwnPhoto: () => Promise.resolve({ ref: 'me', version: 'e' }),
      } as unknown as MailAdapter,
      options(take),
    );
    expect(await wrapped.listContactPhotos!(null)).toBe(page);
    expect(take.mock.calls.map((call) => call[0])).toEqual([1, 3]);
    take.mockClear();
    await wrapped.getContactPhoto!({ ref: 'contact:1', version: 'e' });
    await wrapped.getOwnPhoto!();
    expect(take.mock.calls.map((call) => call[0])).toEqual([1, 1]);
    const plain = instrument(
      { provider: 'imap', capabilities: {} } as unknown as MailAdapter,
      options(take),
    );
    for (const method of ['listContactPhotos', 'getContactPhoto', 'getOwnPhoto'] as const) {
      expect(method in plain).toBe(false);
    }
  });
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`avatars on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let app: FastifyInstance;
    let identity: LocalIdentity;
    let gmail: MailboxRef;
    let root: string;
    let blobs: BlobService;
    let options: MailModuleOptions;
    // Ahead of the database's `now()`, which stamps new entries due.
    let clock = Date.now() + DAY;
    const photos = new Map<string, ContactPhotoBytes>();
    let index: ContactPhotoPage = { entries: [], nextCursor: null, syncCursor: 'sync-1' };
    const own: ContactPhotoRef | null = null;
    const adapter = {
      listContactPhotos: vi.fn((_cursor: string | null) => Promise.resolve(index)),
      getContactPhoto: vi.fn((photo: ContactPhotoRef) =>
        Promise.resolve(photos.get(photo.ref) ?? null),
      ),
      getOwnPhoto: vi.fn(() => Promise.resolve(own)),
    } satisfies AvatarPhotoAdapter;
    const answers = new Map<string, PublicAvatarLookupResponse>();
    const lookup = {
      lookup: vi.fn((key: PublicAvatarKey): Promise<PublicAvatarLookupResponse> =>
        Promise.resolve(answers.get(key) ?? { status: 'none' }),
      ),
      organizationalDomain: (domain: string) => domain.split('.').slice(-2).join('.'),
      isConsumerMailDomain: (domain: string) => domain === 'gmail.example',
      publicImageBase: 'https://img.example.test/',
      image: (image: string) =>
        Promise.resolve(
          publicBytes.has(image) ? { mimeType: 'image/png', bytes: publicBytes.get(image)! } : null,
        ),
    } satisfies PublicAvatarLookup;
    const publicBytes = new Map<string, Uint8Array>();
    const owner = () => ({
      organizationId: trustedScope(identity.organizationId),
      userId: identity.userId,
    });
    const deps = (): AvatarDeps => ({
      db: handle.db,
      now: () => clock,
      adapters: () => Promise.resolve(adapter),
      blobs,
      lookup,
      limiter: new AvatarFetchLimiter(),
    });
    /** Runs the job; `fresh` keeps every entry recently seen (the clock jumps months ahead). */
    const run = async (fresh = true) => {
      if (fresh) {
        await handle.db.update(avatarAddresses).set({
          lastSeenAt: sql`greatest(${avatarAddresses.lastSeenAt}, ${new Date(clock - DAY)})`,
        });
      }
      return runAvatarJob(deps(), owner().organizationId, {
        log: { warn: (o) => console.warn(o) },
      });
    };

    beforeAll(async () => {
      root = await mkdtemp(join(tmpdir(), 'cophrase-avatars-'));
      blobs = new BlobService({ store: new FilesystemBlobStore({ root }) });
      handle = await createMailDatabase(driver);
      options = {
        blobs,
        avatars: { public: lookup, adapters: () => Promise.resolve(adapter) },
        now: () => new Date(clock),
      };
      ({ app, identity } = await createMailApp(handle, options));
      gmail = await addMailbox(handle, identity, { address: SELF });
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
      lookup.lookup.mockImplementation((key) =>
        Promise.resolve(answers.get(key) ?? { status: 'none' }),
      );
      await setPrivacy({ accountPhotos: true, gravatar: true, companyLogos: true });
    });

    async function setPrivacy(avatars: Record<string, unknown>, who: LocalIdentity = identity) {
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

    /** Mail from `email`, DMARC-authenticated by Gmail unless `spoofed`. */
    const from = (email: string, extra: MessageFixture = {}, spoofed = false) =>
      message({
        from: { name: email.split('@')[0], email },
        to: [{ email: SELF }],
        internalDate: new Date(clock - 60_000),
        capturedHeaders: [
          {
            name: 'Authentication-Results',
            value: `mx.google.com; dmarc=${spoofed ? 'fail' : 'pass'} header.from=${email.split('@')[1]}`,
          },
        ],
        ...extra,
      });

    async function deliver(batch: ProviderMessage[]) {
      await handle.db.transaction(async (tx) => {
        const result = await upsertMessages(tx, gmail, batch, { incremental: true });
        await afterMessagesStored(tx, gmail, {
          messages: batch,
          messageIds: result.messageIds,
          insertedIds: result.insertedIds,
          incremental: true,
        });
      });
    }

    async function entry(key: string) {
      const [row] = await handle.db
        .select()
        .from(avatarAddresses)
        .where(
          and(
            eq(avatarAddresses.organizationId, identity.organizationId),
            eq(avatarAddresses.userId, identity.userId),
            eq(avatarAddresses.key, key),
          ),
        );
      return row;
    }

    async function snapshot(target: FastifyInstance = app, who: LocalIdentity = identity) {
      const { status, body } = await getJson<SnapshotResponse>(
        target,
        `/v1/snapshot?entity=avatar&scopeType=user&scopeId=${who.userId}`,
      );
      expect(status).toBe(200);
      return new Map(body.rows.map((row) => [row.entityId, row.data as Avatar]));
    }

    const lookedUp = () => lookup.lookup.mock.calls.map((call) => call[0]);

    it('ingest adds entries for senders and authenticated domains, with one job per workspace', async () => {
      await deliver([
        from('ana@corp.example'),
        from('bob@corp.example'),
        from('eve@forged.example', {}, true),
        from('junk@spam.example', { folders: ['SPAM'] }),
      ]);
      await deliver([from('cy@other.example')]);
      expect(await entry('ana@corp.example')).toMatchObject({ status: 'pending' });
      expect(await entry('corp.example')).toMatchObject({ status: 'pending' });
      expect((await entry('corp.example'))?.authMessageId).toMatch(/^msg_/);
      expect(await entry('eve@forged.example')).toBeDefined();
      // An unauthenticated From adds no domain entry; Spam adds nothing.
      expect(await entry('forged.example')).toBeUndefined();
      expect(await entry('junk@spam.example')).toBeUndefined();
      expect(await entry('spam.example')).toBeUndefined();
      const queued = await handle.db
        .select()
        .from(jobs)
        .where(
          and(
            eq(jobs.kind, AVATAR_JOB_KIND),
            sql`${jobs.payload}->>'organizationId' = ${identity.organizationId}`,
          ),
        );
      expect(queued).toHaveLength(1);
      // Nothing was fetched at ingest.
      expect(lookup.lookup).not.toHaveBeenCalled();
      expect(adapter.getContactPhoto).not.toHaveBeenCalled();
    });

    it('resolves contact photos, Gravatar and logos in the background, into the feed', async () => {
      index = {
        entries: [
          {
            id: 'contact:people/c1',
            addresses: ['ana@corp.example'],
            photo: { ref: 'photo-ana', version: 'v1' },
            source: 'contact',
          },
        ],
        nextCursor: null,
        syncCursor: 'sync-1',
      };
      photos.set('photo-ana', { mimeType: 'image/png', bytes: png(1) });
      answers.set(`gravatar:${await gravatarHash('bob@corp.example')}`, found(2, 'gravatar'));
      answers.set('domain:corp.example', { ...found(3, 'brand'), domainAge: 'established' });
      const result = await run();
      expect(result.resolved).toBeGreaterThan(0);

      expect(await entry('ana@corp.example')).toMatchObject({
        status: 'found',
        kind: 'person',
        source: 'contact',
        visible: true,
      });
      expect(await entry('bob@corp.example')).toMatchObject({
        status: 'found',
        kind: 'public',
        imageSha256: sha(2),
      });
      expect(await entry('corp.example')).toMatchObject({ kind: 'brand', imageSha256: sha(3) });
      // No domain lookup for the unauthenticated sender's domain or a consumer domain.
      expect(
        lookedUp()
          .filter((key) => key.startsWith('domain:'))
          .sort(),
      ).toEqual(['domain:corp.example', 'domain:other.example']);

      const map = await snapshot();
      expect(map.get('bob@corp.example')).toMatchObject({ kind: 'public', image: sha(2) });
      expect(map.get('corp.example')).toMatchObject({ kind: 'brand', image: sha(3) });
      const ana = map.get('ana@corp.example')!;
      expect(ana.kind).toBe('person');
      expect(parsePersonImageId(ana.image)).not.toBeNull();
      const feed = (await allChanges(app)).filter((change) => change.entity === 'avatar');
      expect(feed.map((change) => change.entityId)).toEqual(
        expect.arrayContaining(['ana@corp.example', 'bob@corp.example', 'corp.example']),
      );

      const image = await app.inject({ method: 'GET', url: `/v1/mail/avatars/image/${ana.image}` });
      expect(image.statusCode).toBe(200);
      expect(image.headers['content-type']).toBe('image/png');
      expect(image.headers['x-content-type-options']).toBe('nosniff');
      expect(image.headers['content-security-policy']).toBe(AVATAR_CSP);
      expect(image.headers['cache-control']).toContain('immutable');
      expect(new Uint8Array(image.rawPayload)).toEqual(png(1));
    });

    it('keeps resolved avatars across a restart', async () => {
      const before = await snapshot();
      const restarted = await createMailApp(handle, options, identity);
      try {
        const after = await snapshot(restarted.app);
        expect([...after.entries()]).toEqual([...before.entries()]);
        const ana = after.get('ana@corp.example')!;
        const image = await restarted.app.inject({
          method: 'GET',
          url: `/v1/mail/avatars/image/${ana.image}`,
        });
        expect(image.statusCode).toBe(200);
      } finally {
        await restarted.app.close();
      }
    });

    it('serves a private photo only to its own user, in its own workspace', async () => {
      const ana = (await snapshot()).get('ana@corp.example')!;
      const url = `/v1/mail/avatars/image/${ana.image}`;
      const colleague = await colleagueIdentity(handle, identity.organizationId);
      const stranger = await otherIdentity(handle);
      for (const who of [colleague, stranger]) {
        const other = await createMailApp(handle, options, who);
        try {
          expect((await other.app.inject({ method: 'GET', url })).statusCode).toBe(404);
          expect((await snapshot(other.app, who)).size).toBe(0);
        } finally {
          await other.app.close();
        }
      }
      // A stale or forged hash, or a malformed id, is not found either.
      const { id } = parsePersonImageId(ana.image)!;
      for (const bad of [`${id}.${'0'.repeat(16)}`, id, 'x', `${id}.zz`]) {
        const response = await app.inject({ method: 'GET', url: `/v1/mail/avatars/image/${bad}` });
        expect(response.statusCode).toBe(404);
      }
    });

    it('no general blob route serves a private photo to another member', async () => {
      const row = (await entry('ana@corp.example'))!;
      expect(row.blobId).toMatch(/^blb_/);
      const serve = async (who: LocalIdentity) => {
        const serverConfig = loadServerConfig({ NODE_ENV: 'test' });
        const server = await createServer({
          config: serverConfig,
          db: handle.db,
          modules: [createPlatformModule({ blobs }), createMailModule(options)],
          deployment: 'embedded',
          serverIdentity: localServerIdentity('embedded', {}, who),
        });
        try {
          return (await server.inject({ method: 'GET', url: `/v1/blobs/${row.blobId}` }))
            .statusCode;
        } finally {
          await server.close();
        }
      };
      const colleague = await colleagueIdentity(handle, identity.organizationId);
      expect(await serve(colleague)).toBe(404);
      expect(await serve(await otherIdentity(handle))).toBe(404);
    });

    it('replaces a changed picture, and only when its bytes change', async () => {
      const before = await entry('ana@corp.example');
      // Same version: no provider call at all.
      clock += 31 * DAY;
      await run();
      expect(adapter.getContactPhoto).not.toHaveBeenCalled();
      // A new version with the same bytes: fetched, nothing changes for the client.
      index = {
        entries: [
          {
            id: 'contact:people/c1',
            addresses: ['ana@corp.example'],
            photo: { ref: 'photo-ana', version: 'v2' },
            source: 'contact',
          },
        ],
        nextCursor: null,
        syncCursor: 'sync-2',
      };
      clock += 2 * DAY;
      await run();
      const same = await entry('ana@corp.example');
      expect(adapter.getContactPhoto).toHaveBeenCalledTimes(1);
      expect(same).toMatchObject({ providerVersion: 'v2', revision: before!.revision });
      // A new picture: a new image id in the feed; the old one is gone.
      photos.set('photo-ana', { mimeType: 'image/png', bytes: png(9) });
      index = {
        entries: [
          {
            id: 'contact:people/c1',
            addresses: ['ana@corp.example'],
            photo: { ref: 'photo-ana', version: 'v3' },
            source: 'contact',
          },
        ],
        nextCursor: null,
        syncCursor: 'sync-3',
      };
      clock += 2 * DAY;
      await run();
      const changed = await entry('ana@corp.example');
      expect(changed!.revision).toBe(before!.revision + 1);
      expect(changed!.imageSha256).not.toBe(before!.imageSha256);
      const ana = (await snapshot()).get('ana@corp.example')!;
      const image = await app.inject({ method: 'GET', url: `/v1/mail/avatars/image/${ana.image}` });
      expect(new Uint8Array(image.rawPayload)).toEqual(png(9));
      const stale = `${before!.id}.${before!.imageSha256!.slice(0, 16)}`;
      expect(
        (await app.inject({ method: 'GET', url: `/v1/mail/avatars/image/${stale}` })).statusCode,
      ).toBe(404);
    });

    it('backs off misses and errors as in the table, and retries pending lookups', async () => {
      await deliver([from('nobody@miss.example', { internalDate: new Date(clock) })]);
      await setPrivacy({ accountPhotos: true, gravatar: true, companyLogos: false });
      const delays: number[] = [];
      for (let i = 0; i < 5; i++) {
        await run();
        const row = (await entry('nobody@miss.example'))!;
        expect(row.status).toBe('none');
        delays.push(row.nextCheckAt.getTime() - clock);
        clock = row.nextCheckAt.getTime();
      }
      expect(delays).toEqual([7, 14, 28, 56, 60].map((days) => days * DAY));

      const key = `gravatar:${await gravatarHash('flaky@miss.example')}` as const;
      lookup.lookup.mockImplementation((asked: PublicAvatarKey) =>
        asked === key
          ? Promise.reject(new ProviderError('network', 'down'))
          : Promise.resolve(answers.get(asked) ?? { status: 'none' }),
      );
      await deliver([from('flaky@miss.example', { internalDate: new Date(clock) })]);
      const errors: number[] = [];
      for (let i = 0; i < 3; i++) {
        await run();
        const row = (await entry('flaky@miss.example'))!;
        expect(row.status).toBe('error');
        errors.push(row.nextCheckAt.getTime() - clock);
        clock = row.nextCheckAt.getTime();
      }
      expect(errors).toEqual([10, 20, 40].map((minutes) => minutes * 60_000));

      lookup.lookup.mockImplementation((asked: PublicAvatarKey) =>
        Promise.resolve(
          asked === key ? { status: 'pending', retryAfterSeconds: 90 } : { status: 'none' },
        ),
      );
      await run();
      const pending = (await entry('flaky@miss.example'))!;
      expect(pending.status).toBe('pending');
      expect(pending.nextCheckAt.getTime() - clock).toBe(90_000);
    });

    it('brand logos need an authenticated From outside Spam, no consumer domain, and an age', async () => {
      await setPrivacy({ accountPhotos: false, gravatar: false, companyLogos: true });
      answers.set('domain:young.example', { ...found(5, 'brand'), domainAge: 'unknown' });
      answers.set('domain:written.example', { ...found(6, 'brand'), domainAge: 'unknown' });
      await handle.db.transaction((tx) =>
        recordSent(tx, owner(), [{ address: 'sales@written.example', name: null, at: new Date() }]),
      );
      await deliver([
        from('a@gmail.example'),
        from('b@young.example'),
        from('c@written.example'),
        from('d@moved.example'),
      ]);
      // The newest authenticated message from moved.example went to Spam since.
      const moved = await entry('moved.example');
      const spam = await handle.db.execute(sql`
        select l.id from mail.labels l where l.mailbox_id = ${gmail.id} and l.system_id = 'spam'`);
      const spamId = rowsOf<{ id: Id<'lbl'> }>(spam)[0]!.id;
      await handle.db.execute(sql`
        insert into mail.message_labels (message_id, label_id, mailbox_id)
        values (${moved!.authMessageId}, ${spamId}, ${gmail.id})`);
      answers.set('domain:moved.example', { ...found(7, 'brand'), domainAge: 'established' });
      await run();
      expect(lookedUp()).not.toContain('domain:gmail.example');
      expect(lookedUp()).not.toContain('domain:moved.example');
      expect(await entry('gmail.example')).toMatchObject({ status: 'none' });
      expect(await entry('moved.example')).toMatchObject({ status: 'none' });
      // Unknown age: shown only where the user has written to the domain.
      expect(await entry('young.example')).toMatchObject({ status: 'none' });
      expect(await entry('written.example')).toMatchObject({ status: 'found', kind: 'brand' });
      // No Gravatar or provider lookups with those switches off.
      expect(lookedUp().some((key) => key.startsWith('gravatar:'))).toBe(false);
      expect(adapter.getContactPhoto).not.toHaveBeenCalled();
      expect(adapter.listContactPhotos).not.toHaveBeenCalled();

      // Once the user writes to the unknown-age domain, its logo joins the map on the next check.
      expect((await snapshot()).has('young.example')).toBe(false);
      await handle.db.transaction((tx) =>
        recordSent(tx, owner(), [{ address: 'hello@young.example', name: null, at: new Date() }]),
      );
      clock = (await entry('young.example'))!.nextCheckAt.getTime();
      await run();
      expect(await entry('young.example')).toMatchObject({ status: 'found', kind: 'brand' });
      expect((await snapshot()).get('young.example')).toMatchObject({
        kind: 'brand',
        image: sha(5),
      });
    });

    it('switches off stop their lookups and hide their entries; all off makes no request', async () => {
      clock += 61 * DAY;
      await setPrivacy({ accountPhotos: false, gravatar: false, companyLogos: false });
      await run();
      expect(lookup.lookup).not.toHaveBeenCalled();
      expect(adapter.getContactPhoto).not.toHaveBeenCalled();
      expect(adapter.listContactPhotos).not.toHaveBeenCalled();
      expect(adapter.getOwnPhoto).not.toHaveBeenCalled();
      expect((await snapshot()).size).toBe(0);
      const deletes = (await allChanges(app)).filter(
        (change) => change.entity === 'avatar' && change.op === 'delete',
      );
      expect(deletes.map((change) => change.entityId)).toEqual(
        expect.arrayContaining(['ana@corp.example', 'bob@corp.example', 'corp.example']),
      );
      for (const email of ['ana@corp.example', 'new@corp.example']) {
        const response = await app.inject({
          method: 'GET',
          url: `/v1/mail/avatars/${encodeURIComponent(email)}`,
        });
        expect(response.statusCode).toBe(404);
      }
      expect(lookup.lookup).not.toHaveBeenCalled();

      // Turning them on again brings the entries back.
      await setPrivacy({ accountPhotos: true, gravatar: true, companyLogos: true });
      await run();
      const map = await snapshot();
      expect(map.get('ana@corp.example')).toMatchObject({ kind: 'person' });
      expect(map.get('corp.example')).toMatchObject({ kind: 'brand' });

      // Only Gravatar off: its entries go, the others stay.
      vi.clearAllMocks();
      await setPrivacy({ accountPhotos: true, gravatar: false, companyLogos: true });
      await run();
      const partial = await snapshot();
      expect(partial.has('bob@corp.example')).toBe(false);
      expect(partial.get('ana@corp.example')).toMatchObject({ kind: 'person' });
      expect(lookedUp().some((key) => key.startsWith('gravatar:'))).toBe(false);
    });

    it('honours "From this computer" only where the host allows a per-user choice', async () => {
      await setPrivacy({
        accountPhotos: true,
        gravatar: true,
        companyLogos: true,
        upstream: 'local',
      });
      await deliver([from('local-choice@where.example')]);
      await run();
      expect(lookup.lookup).toHaveBeenCalledWith(expect.stringMatching(/^gravatar:/), {
        upstream: 'service',
      });
      lookup.lookup.mockClear();
      await handle.db
        .update(avatarAddresses)
        .set({ nextCheckAt: new Date(clock - DAY) })
        .where(eq(avatarAddresses.key, 'local-choice@where.example'));
      await runAvatarJob({ ...deps(), userUpstream: true }, owner().organizationId, {});
      expect(lookup.lookup).toHaveBeenCalledWith(expect.stringMatching(/^gravatar:/), {
        upstream: 'local',
      });
    });

    it('answers composer chips from the map or a person lookup, never a domain', async () => {
      const known = await app.inject({
        method: 'GET',
        url: `/v1/mail/avatars/${encodeURIComponent('Ana@Corp.example')}`,
      });
      expect(known.statusCode).toBe(200);
      expect(known.headers['content-security-policy']).toBe(AVATAR_CSP);

      answers.set(`gravatar:${await gravatarHash('chip@chips.example')}`, found(8, 'gravatar'));
      const fresh = await app.inject({
        method: 'GET',
        url: `/v1/mail/avatars/${encodeURIComponent('chip@chips.example')}`,
      });
      // Image bytes (the desktop proxy and `<img>` alike), from the lookup service's store.
      expect(fresh.statusCode).toBe(404);
      publicBytes.set(sha(8), png(8));
      const served = await app.inject({
        method: 'GET',
        url: `/v1/mail/avatars/${encodeURIComponent('chip@chips.example')}`,
      });
      expect(served.statusCode).toBe(200);
      expect(served.headers['content-type']).toBe('image/png');
      expect(new Uint8Array(served.rawPayload)).toEqual(png(8));
      expect(lookedUp()).toEqual([`gravatar:${await gravatarHash('chip@chips.example')}`]);
      expect(await entry('chip@chips.example')).toMatchObject({ kind: 'public', visible: true });
      // Later requests answer from the map.
      expect(lookup.lookup).toHaveBeenCalledTimes(1);
    });

    it('reports the avatars capability with the public image base', async () => {
      const { body } = await getJson<CapabilitiesResponse>(app, '/v1/capabilities');
      expect(body.capabilities.avatars).toEqual({
        version: 1,
        publicImageBase: 'https://img.example.test/',
      });
    });

    it('carries authentication flags on threads and messages', async () => {
      const thread = 'auth-thread';
      await deliver([
        from('x@flag.example', { providerThreadId: thread, internalDate: new Date(clock - 2000) }),
      ]);
      const [row] = await handle.db
        .select({ threadId: messages.threadId })
        .from(messages)
        .where(eq(messages.providerThreadId, thread));
      const detail = async () =>
        (await getJson<ThreadDetail>(app, `/v1/mail/threads/${row!.threadId}`)).body;
      expect((await detail()).thread.lastSenderAuthenticated).toBe(true);
      expect((await detail()).messages[0]!.fromAuthenticated).toBe(true);
      await deliver([
        from(
          'y@flag.example',
          { providerThreadId: thread, internalDate: new Date(clock - 1000) },
          true,
        ),
      ]);
      const after = await detail();
      expect(after.thread.lastSenderAuthenticated).toBe(false);
      expect(after.messages.map((m) => m.fromAuthenticated)).toEqual([true, false]);
    });

    it('refreshes the photo index with its sync cursor, listing in full when it expired', async () => {
      clock += AVATAR_REFRESH.indexMs + 1;
      adapter.listContactPhotos.mockImplementationOnce(() =>
        Promise.reject(new ProviderError('cursor_expired', 'expired')),
      );
      await run();
      expect(adapter.listContactPhotos.mock.calls.map((call) => call[0])).toEqual(['sync-3', null]);
      clock += AVATAR_REFRESH.indexMs + 1;
      vi.clearAllMocks();
      adapter.listContactPhotos.mockImplementationOnce(() =>
        Promise.reject(new ProviderError('rate_limited', 'slow down', 60_000)),
      );
      await run();
      vi.clearAllMocks();
      clock += 30_000;
      await run();
      // Still backing off that mailbox.
      expect(adapter.listContactPhotos).not.toHaveBeenCalled();
      // After the back-off the same listing is asked again.
      clock += 60_000;
      await run();
      expect(adapter.listContactPhotos.mock.calls.map((call) => call[0])).toEqual(['sync-3']);
    });

    it('drops deleted contacts by id and refuses photos outside 32 to 512 px', async () => {
      const ana = (await entry('ana@corp.example'))!;
      expect(ana).toMatchObject({ kind: 'person', visible: true });
      // A changes listing names the deleted contact by id only.
      index = {
        entries: [{ id: 'contact:people/c1', addresses: [], photo: null, source: 'contact' }],
        nextCursor: null,
        syncCursor: 'sync-4',
      };
      clock += AVATAR_REFRESH.indexMs + 1;
      await run();
      expect(await entry('ana@corp.example')).toMatchObject({ visible: false, status: 'none' });

      // A tiny picture is not kept.
      index = {
        entries: [
          {
            id: 'contact:people/c1',
            addresses: ['ana@corp.example'],
            photo: { ref: 'photo-tiny', version: 't1' },
            source: 'contact',
          },
        ],
        nextCursor: null,
        syncCursor: 'sync-5',
      };
      photos.set('photo-tiny', { mimeType: 'image/png', bytes: png(4, 16) });
      clock += AVATAR_REFRESH.indexMs + 1;
      await run();
      expect(adapter.getContactPhoto).toHaveBeenCalledWith({ ref: 'photo-tiny', version: 't1' });
      expect(await entry('ana@corp.example')).toMatchObject({ visible: false });
    });
  });
}

async function gravatarHash(address: string): Promise<string> {
  const { createHash } = await import('node:crypto');
  return createHash('sha256').update(address.trim().toLowerCase()).digest('hex');
}

function found(
  n: number,
  kind: 'brand' | 'gravatar',
): Extract<PublicAvatarLookupResponse, { status: 'found' }> {
  return {
    status: 'found',
    image: sha(n),
    url: `https://img.example.test/${sha(n)}`,
    kind,
    mimeType: 'image/png',
  };
}
