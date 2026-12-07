// SPDX-License-Identifier: AGPL-3.0-only

// Envelope encryption of `public.secrets`: sealing under organization data keys, row and
// organization binding, master key rotation, and re-sealing direct-format secrets under envelope
// encryption when both keys are configured (lazy re-seal on read and the sweep).
import { organizationKeys, secrets, type DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import {
  KeyUnavailableError,
  OrganizationKeys,
  createEnvKeyProvider,
  type KeyProvider,
} from '@cophrase/server';
import { eq } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DIRECT_FORMAT,
  ENVELOPE_FORMAT,
  SecretUnreadableError,
  createEnvelopeCipher,
  createKeyCipher,
  insertSecret,
  newSecretRef,
  openSecret,
  seal,
  type EnvelopeCipher,
  type SecretCipher,
  type SecretRef,
} from '../src/broker/secrets.ts';
import {
  RESEAL_SECRETS_JOB,
  countDirectFormatSecrets,
  resealDirectFormatSecrets,
  resealSecretsJob,
} from '../src/broker/secrets-sweep.ts';
import { DRIVERS } from './helpers.ts';

const MASTER_V1 = randomBytes(32);
const MASTER_V2 = randomBytes(32);
const DIRECT_KEY = randomBytes(32);
/** A rotated direct-format key (version 3). */
const DIRECT_KEY_V3 = randomBytes(32);

const v1 = createEnvKeyProvider([{ version: 1, key: MASTER_V1 }]);
const v2 = createEnvKeyProvider([
  { version: 2, key: MASTER_V2 },
  { version: 1, key: MASTER_V1 },
]);

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`envelope encryption on ${driver.name}`, () => {
    let handle: DatabaseHandle;

    const envelope = (
      provider: KeyProvider = v1,
      direct: SecretCipher | null = createKeyCipher(DIRECT_KEY),
    ): EnvelopeCipher => {
      const cipher = createEnvelopeCipher({
        keys: new OrganizationKeys({ provider }),
        direct: direct ?? undefined,
      });
      cipher.attach(handle.db);
      return cipher;
    };

    const rowOf = async (id: Id<'sec'>) =>
      (await handle.db.select().from(secrets).where(eq(secrets.id, id)))[0]!;

    const store = async (cipher: SecretCipher, value: unknown, org = newId('org')) => {
      const ref = newSecretRef({ organizationId: org, owner: newId('usr'), kind: 'test.kind' });
      await insertSecret(handle.db, await seal(cipher, ref, value));
      return ref;
    };

    beforeAll(async () => {
      handle = await driver.create();
    });
    beforeEach(async () => {
      await handle.db.delete(secrets);
      await handle.db.delete(organizationKeys);
    });
    afterAll(async () => {
      await handle?.close();
    });

    it('seals under the organization data key and opens again', async () => {
      const cipher = envelope();
      const ref = await store(cipher, { v: 1, token: 'refresh-token-value' });
      const row = await rowOf(ref.id);
      expect(row.ciphertext[0]).toBe(ENVELOPE_FORMAT);
      expect(row.keyVersion).toBe(1);
      expect(Buffer.from(row.ciphertext).toString('utf8')).not.toContain('refresh-token-value');
      expect(await openSecret(handle.db, cipher, ref)).toEqual({
        v: 1,
        token: 'refresh-token-value',
      });
      // Another process with the same master key reads it; the key row was created once.
      expect(await openSecret(handle.db, envelope(), ref)).toEqual({
        v: 1,
        token: 'refresh-token-value',
      });
      expect(await handle.db.select().from(organizationKeys)).toHaveLength(1);
      // The ciphertext is not the direct format: the direct-format key cannot read it.
      await expect(
        openSecret(handle.db, createKeyCipher(DIRECT_KEY, { keyVersion: 1 }), ref),
      ).rejects.toBeInstanceOf(SecretUnreadableError);
    });

    it('a secret moved to another row or organization does not open', async () => {
      const cipher = envelope();
      const org = newId('org');
      const a = await store(cipher, { v: 1, token: 'a' }, org);
      const b = await store(cipher, { v: 1, token: 'b' }, org);
      const other = await store(cipher, { v: 1, token: 'other' });
      const rowA = await rowOf(a.id);
      // Same organization, another row.
      await handle.db
        .update(secrets)
        .set({ ciphertext: rowA.ciphertext })
        .where(eq(secrets.id, b.id));
      await expect(openSecret(handle.db, cipher, b)).rejects.toBeInstanceOf(SecretUnreadableError);
      // Another organization (another data key, and the context names the organization).
      await handle.db
        .update(secrets)
        .set({ ciphertext: rowA.ciphertext })
        .where(eq(secrets.id, other.id));
      await expect(openSecret(handle.db, cipher, other)).rejects.toBeInstanceOf(
        SecretUnreadableError,
      );
      // The same row under another organization id.
      const moved: SecretRef = { ...a, organizationId: newId('org') };
      await handle.db
        .update(secrets)
        .set({ organizationId: moved.organizationId })
        .where(eq(secrets.id, a.id));
      await expect(openSecret(handle.db, cipher, moved)).rejects.toBeInstanceOf(
        SecretUnreadableError,
      );
    });

    it('an unknown data key generation, or a destroyed key, makes a secret unreadable', async () => {
      const cipher = envelope();
      const ref = await store(cipher, { v: 1 });
      await handle.db.update(secrets).set({ keyVersion: 2 }).where(eq(secrets.id, ref.id));
      await expect(openSecret(handle.db, cipher, ref)).rejects.toBeInstanceOf(
        SecretUnreadableError,
      );
      await handle.db.update(secrets).set({ keyVersion: 1 }).where(eq(secrets.id, ref.id));
      // The key row gone while a secret row remains (destroy removes both).
      await handle.db
        .delete(organizationKeys)
        .where(eq(organizationKeys.organizationId, ref.organizationId));
      cipher.keys.forget(ref.organizationId);
      await expect(openSecret(handle.db, cipher, ref)).rejects.toBeInstanceOf(
        SecretUnreadableError,
      );
    });

    it('a wrong or missing master key is a key error, not a broken credential', async () => {
      const ref = await store(envelope(), { v: 1, token: 'value' });
      const wrongKey = createEnvKeyProvider([{ version: 1, key: randomBytes(32) }]);
      const missing = createEnvKeyProvider([{ version: 7, key: MASTER_V2 }]);
      for (const provider of [wrongKey, missing]) {
        const error = await openSecret(handle.db, envelope(provider), ref).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(KeyUnavailableError);
        expect(error).not.toBeInstanceOf(SecretUnreadableError);
        const message = (error as Error).message;
        for (const key of [MASTER_V1, MASTER_V2]) {
          expect(message).not.toContain(key.toString('base64'));
          expect(message).not.toContain(key.toString('hex'));
        }
        expect(message).not.toContain('value');
      }
      // Nothing was rewritten.
      expect((await rowOf(ref.id)).ciphertext[0]).toBe(ENVELOPE_FORMAT);
    });

    it('master key rotation re-wraps data keys without touching secret rows', async () => {
      const cipher = envelope(v1);
      const refs = [
        await store(cipher, { v: 1, n: 1 }),
        await store(cipher, { v: 1, n: 2 }),
        await store(cipher, { v: 1, n: 3 }),
      ];
      const before = await handle.db.select().from(secrets).orderBy(secrets.id);
      const rotated = envelope(v2);
      expect(await rotated.keys.rewrap()).toEqual({ rewrapped: 3, failed: 0, remaining: 0 });
      expect(await handle.db.select().from(secrets).orderBy(secrets.id)).toEqual(before);
      const keyRows = await handle.db.select().from(organizationKeys);
      expect(keyRows.map((row) => row.masterKeyVersion)).toEqual([2, 2, 2]);
      // The rotated-out master key is no longer needed.
      const onlyV2 = envelope(createEnvKeyProvider([{ version: 2, key: MASTER_V2 }]));
      for (const [index, ref] of refs.entries()) {
        expect(await openSecret(handle.db, onlyV2, ref)).toEqual({ v: 1, n: index + 1 });
      }
      expect(await handle.db.select().from(secrets).orderBy(secrets.id)).toEqual(before);
    });

    it('re-seals direct-format secrets on read, keeping them readable throughout', async () => {
      const direct = createKeyCipher(DIRECT_KEY);
      const ref = await store(direct, { v: 1, token: 'direct' });
      expect((await rowOf(ref.id)).ciphertext[0]).toBe(DIRECT_FORMAT);
      expect(await countDirectFormatSecrets(handle.db)).toBe(1);
      const cipher = envelope();
      expect(await openSecret(handle.db, cipher, ref)).toEqual({ v: 1, token: 'direct' });
      const row = await rowOf(ref.id);
      expect(row.ciphertext[0]).toBe(ENVELOPE_FORMAT);
      expect(row.keyVersion).toBe(1);
      expect(await countDirectFormatSecrets(handle.db)).toBe(0);
      // Without the direct-format key it still opens now.
      expect(await openSecret(handle.db, envelope(v1, null), ref)).toEqual({
        v: 1,
        token: 'direct',
      });
    });

    it('a direct-format secret without its key is a key error', async () => {
      const ref = await store(createKeyCipher(DIRECT_KEY), { v: 1 });
      await expect(openSecret(handle.db, envelope(v1, null), ref)).rejects.toBeInstanceOf(
        KeyUnavailableError,
      );
      // A wrong direct-format key: the credential itself does not open.
      await expect(
        openSecret(handle.db, envelope(v1, createKeyCipher(randomBytes(32))), ref),
      ).rejects.toBeInstanceOf(SecretUnreadableError);
      expect((await rowOf(ref.id)).ciphertext[0]).toBe(DIRECT_FORMAT);
    });

    it('the lazy re-seal does not overwrite a newer write', async () => {
      const ref = await store(createKeyCipher(DIRECT_KEY), { v: 1, token: 'direct' });
      const cipher = envelope();
      // A writer replaces the secret while a reader is between its read and its re-seal.
      const racing: SecretCipher = {
        ...cipher,
        encrypt: cipher.encrypt.bind(cipher),
        decrypt: async (ciphertext, binding) => {
          const opened = await cipher.decrypt(ciphertext, binding);
          const newer = await seal(cipher, ref, { v: 1, token: 'new' });
          await handle.db
            .update(secrets)
            .set({ ciphertext: newer.ciphertext, keyVersion: newer.keyVersion })
            .where(eq(secrets.id, ref.id));
          return opened;
        },
      };
      expect(await openSecret(handle.db, racing, ref)).toEqual({ v: 1, token: 'direct' });
      expect(await openSecret(handle.db, cipher, ref)).toEqual({ v: 1, token: 'new' });
    });

    it('the sweep re-seals every direct-format row, resumably, and reports none left', async () => {
      const direct = createKeyCipher(DIRECT_KEY);
      const rotatedDirect = createKeyCipher(DIRECT_KEY_V3, {
        keyVersion: 3,
        previous: [{ version: 2, key: DIRECT_KEY }],
      });
      const orgs = [newId('org'), newId('org')];
      const refs: SecretRef[] = [];
      for (let i = 0; i < 7; i += 1) {
        refs.push(await store(i === 6 ? rotatedDirect : direct, { v: 1, i }, orgs[i % 2]));
      }
      // A tampered row stays and is counted.
      const broken = await store(direct, { v: 1, broken: true });
      const brokenRow = await rowOf(broken.id);
      const tampered = Uint8Array.from(brokenRow.ciphertext);
      tampered[tampered.length - 1]! ^= 1;
      await handle.db
        .update(secrets)
        .set({ ciphertext: tampered })
        .where(eq(secrets.id, broken.id));
      // An envelope row is left alone.
      const already = await store(envelope(), { v: 1, already: true }, orgs[0]);
      const alreadyRow = await rowOf(already.id);
      expect(await countDirectFormatSecrets(handle.db)).toBe(8);

      const cipher = createEnvelopeCipher({
        keys: new OrganizationKeys({ provider: v1 }),
        direct: createKeyCipher(DIRECT_KEY_V3, {
          keyVersion: 3,
          previous: [{ version: 2, key: DIRECT_KEY }],
        }),
      });
      cipher.attach(handle.db);
      // Stopped after a few rows (a restart): the next run picks up the rest.
      const controller = new AbortController();
      let opened = 0;
      const stopping: EnvelopeCipher = {
        ...cipher,
        attach: (db) => cipher.attach(db),
        encrypt: (plaintext, binding) => cipher.encrypt(plaintext, binding),
        decrypt: (ciphertext, binding) => {
          opened += 1;
          if (opened === 3) controller.abort();
          return cipher.decrypt(ciphertext, binding);
        },
      };
      await expect(
        resealDirectFormatSecrets(handle.db, stopping, { batchSize: 2, signal: controller.signal }),
      ).rejects.toThrow();
      expect(await countDirectFormatSecrets(handle.db)).toBe(5);

      // The job: logs what remains.
      const logs: { level: string; obj: object; message?: string }[] = [];
      const log = (level: string) => (obj: object, message?: string) =>
        logs.push({ level, obj, ...(message ? { message } : {}) });
      const ctx = {
        db: handle.db,
        signal: new AbortController().signal,
        log: { info: log('info'), warn: log('warn'), error: log('error') },
      } as unknown as Parameters<ReturnType<typeof resealSecretsJob>['handle']>[0];
      await resealSecretsJob(cipher).handle(ctx);
      expect(logs.at(-1)).toMatchObject({
        level: 'warn',
        obj: { resealed: 4, unreadable: 1, blocked: 0, remaining: 1 },
      });
      for (const [index, ref] of refs.entries()) {
        const row = await rowOf(ref.id);
        expect(row.ciphertext[0]).toBe(ENVELOPE_FORMAT);
        expect(await openSecret(handle.db, envelope(v1, null), ref)).toEqual({
          v: 1,
          i: index,
        });
      }
      expect(await rowOf(already.id)).toEqual(alreadyRow);

      // Once the broken row is gone (re-linked), the sweep reports none left.
      await handle.db.delete(secrets).where(eq(secrets.id, broken.id));
      await resealSecretsJob(cipher).handle(ctx);
      expect(logs.at(-1)).toMatchObject({
        level: 'info',
        obj: { resealed: 0, unreadable: 0, remaining: 0 },
        message: 'no secrets left in the direct format: its key can be removed',
      });
      // Without the direct-format key, the job only reports.
      await store(direct, { v: 1 });
      await resealSecretsJob(envelope(v1, null)).handle(ctx);
      expect(logs.at(-1)).toMatchObject({ level: 'warn', obj: { remaining: 1 } });
    });

    it('a direct-format key version the server lacks is a key error', async () => {
      const ref = await store(createKeyCipher(DIRECT_KEY, { keyVersion: 5 }), { v: 1 });
      const error = await openSecret(handle.db, envelope(), ref).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(KeyUnavailableError);
      expect((error as Error).message).not.toContain(DIRECT_KEY.toString('base64'));
      await expect(openSecret(handle.db, createKeyCipher(DIRECT_KEY), ref)).rejects.toBeInstanceOf(
        KeyUnavailableError,
      );
    });

    it('errors other than an unreadable credential pass through unchanged', async () => {
      const ref = await store(envelope(), { v: 1 });
      // A key service call that fails for another reason (network, timeout).
      const unreachable: KeyProvider = {
        ...v1,
        currentVersion: () => v1.currentVersion(),
        wrap: (key, data) => v1.wrap(key, data),
        unwrap: () => Promise.reject(new Error('key service timeout')),
      };
      const detached = envelope(unreachable);
      const error = await openSecret(handle.db, detached, ref).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(SecretUnreadableError);
      expect((error as Error).message).toBe('key service timeout');
    });

    it('a failed lazy re-seal never fails the read, and is skipped inside a transaction', async () => {
      const ref = await store(createKeyCipher(DIRECT_KEY), { v: 1, token: 'direct' });
      const cipher = envelope();
      const failing: SecretCipher = {
        decrypt: (ciphertext, binding) => cipher.decrypt(ciphertext, binding),
        encrypt: () => Promise.reject(new Error('connection reset')),
      };
      const reported: unknown[] = [];
      expect(
        await openSecret(handle.db, failing, ref, { onResealError: (e) => reported.push(e) }),
      ).toEqual({ v: 1, token: 'direct' });
      expect(reported).toHaveLength(1);
      expect((await rowOf(ref.id)).ciphertext[0]).toBe(DIRECT_FORMAT);
      // Inside a transaction: read only, no re-seal attempted.
      expect(
        await handle.db.transaction((tx) =>
          openSecret(tx, cipher, ref, { onResealError: (e) => reported.push(e) }),
        ),
      ).toEqual({ v: 1, token: 'direct' });
      expect(reported).toHaveLength(1);
      expect((await rowOf(ref.id)).ciphertext[0]).toBe(DIRECT_FORMAT);
      // Outside, it happens.
      await openSecret(handle.db, cipher, ref);
      expect((await rowOf(ref.id)).ciphertext[0]).toBe(ENVELOPE_FORMAT);
    });

    it('seals on a transaction it is given, the new data key rolling back with it', async () => {
      const cipher = envelope();
      const org = newId('org');
      const ref = newSecretRef({ organizationId: org, owner: newId('usr'), kind: 'test.kind' });
      await handle.db
        .transaction(async (tx) => {
          await insertSecret(tx, await seal(cipher, ref, { v: 1 }, tx));
          throw new Error('rollback');
        })
        .catch(() => {});
      expect(await cipher.keys.find(org)).toBeUndefined();
      const committed = await handle.db.transaction(async (tx) => {
        await insertSecret(tx, await seal(cipher, ref, { v: 1, ok: true }, tx));
        return ref;
      });
      expect(await openSecret(handle.db, envelope(), committed)).toEqual({ v: 1, ok: true });
    });

    it('the sweep counts rows it cannot re-seal and goes on with the rest', async () => {
      const blockedOrg = newId('org');
      const unknownVersion = await store(createKeyCipher(DIRECT_KEY, { keyVersion: 9 }), {
        v: 1,
      });
      const failing = await store(createKeyCipher(DIRECT_KEY), { v: 1 }, blockedOrg);
      const fine = await store(createKeyCipher(DIRECT_KEY), { v: 1, fine: true });
      const cipher = envelope();
      // One organization's data key cannot be loaded (a database error).
      const flaky: EnvelopeCipher = {
        ...cipher,
        attach: (db) => cipher.attach(db),
        decrypt: (ciphertext, binding) => cipher.decrypt(ciphertext, binding),
        encrypt: (plaintext, binding) =>
          binding.organizationId === blockedOrg
            ? Promise.reject(new Error('connection reset'))
            : cipher.encrypt(plaintext, binding),
      };
      expect(await resealDirectFormatSecrets(handle.db, flaky)).toEqual({
        resealed: 1,
        unreadable: 0,
        blocked: 2,
        remaining: 2,
      });
      expect((await rowOf(fine.id)).ciphertext[0]).toBe(ENVELOPE_FORMAT);
      expect((await rowOf(failing.id)).ciphertext[0]).toBe(DIRECT_FORMAT);
      expect((await rowOf(unknownVersion.id)).ciphertext[0]).toBe(DIRECT_FORMAT);
    });

    it('destroying an organization key deletes its secrets in the same transaction', async () => {
      const cipher = envelope();
      const org = newId('org');
      const mine = await store(cipher, { v: 1 }, org);
      const other = await store(cipher, { v: 1 });
      expect(await cipher.keys.destroy(org)).toBe(true);
      expect(await handle.db.select().from(secrets).where(eq(secrets.id, mine.id))).toEqual([]);
      expect(await openSecret(handle.db, cipher, other)).toEqual({ v: 1 });
      // Rolled back with the caller's transaction: key and secrets both stay.
      const kept = newId('org');
      const keptRef = await store(cipher, { v: 1, kept: true }, kept);
      await handle.db
        .transaction(async (tx) => {
          await cipher.keys.destroy(kept, tx);
          throw new Error('rollback');
        })
        .catch(() => {});
      expect(await openSecret(handle.db, envelope(), keptRef)).toEqual({ v: 1, kept: true });
    });

    it('names the re-seal job', () => {
      expect(RESEAL_SECRETS_JOB).toBe('mail.reseal_secrets');
    });
  });
}
