// SPDX-License-Identifier: AGPL-3.0-only

// Secrets on the built-in server: ciphertext from Electron safeStorage (OS keychain-backed) in the
// `secrets` table. Encryption happens in the main process through the secrets bridge; this
// process only ever stores and loads ciphertext. Plaintext is never written or logged.
import { secrets, type Database, organizationScope } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { and, eq } from 'drizzle-orm';

export interface SecretCipher {
  encrypt(plaintext: string): Promise<Uint8Array>;
  /** `shouldReEncrypt` when the key was rotated since the ciphertext was made. */
  decrypt(ciphertext: Uint8Array): Promise<{ plaintext: string; shouldReEncrypt: boolean }>;
}

/** `key_version` of safeStorage ciphertext (other key versions do not open here). */
export const SAFE_STORAGE_KEY_VERSION = 1;

export interface SecretStore {
  put(input: { owner: string; kind: string; plaintext: string }): Promise<Id<'sec'>>;
  get(id: Id<'sec'>): Promise<string | undefined>;
  delete(id: Id<'sec'>): Promise<void>;
}

export function createSecretStore(options: {
  db: Database;
  organizationId: Id<'org'>;
  cipher: SecretCipher;
}): SecretStore {
  const { db, organizationId, cipher } = options;
  const own = (id: Id<'sec'>) =>
    and(eq(secrets.id, id), eq(secrets.organizationId, organizationId));
  return {
    async put({ owner, kind, plaintext }) {
      const ciphertext = await cipher.encrypt(plaintext);
      const id = newId('sec');
      await db.insert(secrets).values(
        organizationScope(organizationId).values({
          id,
          owner,
          kind,
          ciphertext,
          keyVersion: SAFE_STORAGE_KEY_VERSION,
        }),
      );
      return id;
    },
    async get(id) {
      const [row] = await db
        .select({ ciphertext: secrets.ciphertext, keyVersion: secrets.keyVersion })
        .from(secrets)
        .where(own(id));
      if (!row) return undefined;
      if (row.keyVersion !== SAFE_STORAGE_KEY_VERSION) {
        throw new Error(`Secret ${id} has unsupported key version ${row.keyVersion}`);
      }
      const { plaintext, shouldReEncrypt } = await cipher.decrypt(row.ciphertext);
      if (shouldReEncrypt) {
        await db
          .update(secrets)
          .set({ ciphertext: await cipher.encrypt(plaintext) })
          .where(own(id));
      }
      return plaintext;
    },
    async delete(id) {
      await db.delete(secrets).where(own(id));
    },
  };
}
